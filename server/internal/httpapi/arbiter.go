package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/deployment"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"log/slog"
	"slices"
	"time"
)

type disputeRefresher interface {
	RefreshDispute(ctx context.Context, cosigner *btcec.PrivateKey, proof, message string, forfeits []string, coins []types.Vtxo, checkpoints ark.RefreshCheckpoints) (string, string, error)
}

type sponsoredRenewalPricing interface {
	CheckSponsoredRenewalFee(context.Context, *psbt.Packet, []types.Vtxo, int64, *ark.SignerRotation) error
}

func renewalRotation(t wire.Trade, d market.TradeDetails, refresh market.DisputeRefresh) (*ark.SignerRotation, error) {
	if refresh.NextSigner == "" {
		if d.NeedsSignerRotation() {
			return nil, errors.New("escrow needs a new signer authorization")
		}
		return nil, nil
	}
	if refresh.NextSigner != deployment.Signer[2:] {
		return nil, errors.New("renewal signer is not active")
	}
	outputs, err := market.RenewalLocks(t, d, refresh.NextSigner)
	if err != nil {
		return nil, err
	}
	return &ark.SignerRotation{From: d.EscrowSigner(), Script: outputs[0].Script}, nil
}

func (a *API) checkSponsoredRenewal(ctx context.Context, refresh market.DisputeRefresh, coins []types.Vtxo, rotation *ark.SignerRotation) error {
	pricing, ok := a.Offchain.(sponsoredRenewalPricing)
	if !ok {
		return errors.New("sponsored renewal pricing unavailable")
	}
	proof, err := market.ParsePSBT(refresh.Proof)
	if err != nil {
		return err
	}
	sponsor, err := a.observeRenewalSponsor(ctx, refresh)
	if err != nil {
		return err
	}
	return pricing.CheckSponsoredRenewalFee(ctx, proof, append(coins, sponsor), refresh.FeeSats, rotation)
}

func (a *API) observeRenewalSponsor(ctx context.Context, refresh market.DisputeRefresh) (types.Vtxo, error) {
	proof, err := market.ParsePSBT(refresh.Proof)
	const sponsorInput = market.EscrowLockCount + 1 // Registration proof precedes the escrow inputs.
	if err != nil || len(proof.Inputs) != sponsorInput+1 || proof.Inputs[sponsorInput].WitnessUtxo == nil {
		return types.Vtxo{}, errors.New("missing exact renewal sponsor")
	}
	point := proof.UnsignedTx.TxIn[sponsorInput].PreviousOutPoint
	input := proof.Inputs[sponsorInput].WitnessUtxo
	outputs := []ark.FundingOutput{{
		Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index},
		Amount:   uint64(input.Value), Script: hex.EncodeToString(input.PkScript),
	}}
	observed, err := a.Ark.FundingSnapshot(ctx, outputs)
	if err != nil {
		return types.Vtxo{}, err
	}
	coins, err := ark.ExactFundingGroup(observed, outputs)
	if err != nil || coins[0].IsRecoverable() {
		return types.Vtxo{}, store.ErrRenewalSponsorUnavailable
	}
	return coins[0], nil
}

// The same pinned key signs review requests and exact rulings. No account-wide
// chat access is granted: only participant-selected, arbiter-encrypted evidence
// is returned. Ruling signatures never substitute for participant signatures.

func (a *API) arbiterCall(ctx context.Context, signed wire.SignedTradeCommand) (result applicationResult, failure *applicationError) {
	if signed.Command.Action == "ruling" {
		return a.applyTradeCall(ctx, authSession{}, signed)
	}
	if a.TradeAuthority == nil || !market.VerifyArbiter(signed, a.TradeAuthority.PublicKey) {
		failure = &applicationError{403, "arbiter_signature", "A signature from this trade arbiter is required."}
		return
	}
	var p struct {
		At int64 `json:"at"`
	}
	if signed.Command.Action != "review" || json.Unmarshal([]byte(signed.Command.Payload), &p) != nil || p.At < time.Now().Unix()-120 || p.At > time.Now().Unix()+30 {
		failure = &applicationError{403, "arbiter_review", "A fresh authenticated review request is required."}
		return
	}
	return a.reviewCase(ctx, signed.Command.TradeId, "review")
}

// Before a ruling we must check the escrow even without a renewal approval.
// Once ruled, an approval for replaced locks is only part of the case history.
func needsDisputeFundingReview(t wire.Trade, d market.TradeDetails) bool {
	if d.Dispute == nil {
		return false
	}
	if t.State == "disputed" && d.Ruling == nil {
		return true
	}
	if d.Renewal == nil {
		return false
	}
	approval, current := market.CurrentEscrowRenewal(d)
	return current && (t.State == "disputed" || market.AcceptedRulingRenewal(t, d, approval.Consent.Command.Actor))
}

func (a *API) reviewCase(ctx context.Context, id, operation string) (result applicationResult, failure *applicationError) {
	t, e := a.Store.PublicTrade(ctx, id)
	if e != nil {
		failure = &applicationError{404, "trade_missing", "Disputed trade not found."}
		return
	}
	d, e := market.ReadDetails(t)
	if e != nil || d.Dispute == nil || d.Arbiter != a.TradeAuthority.PublicKey {
		failure = &applicationError{409, "trade_dispute", "No dispute is available for this arbiter."}
		return
	}
	var renewalStatus string
	// Inviting a trader must never initiate a batch. The store checks the
	// signed approval and its receipt under the trade lock for that operation.
	if operation != "open-bitcoin" && needsDisputeFundingReview(t, d) {
		t, renewalStatus, e = a.reviewEscrowFunding(ctx, t, d)
		if e != nil {
			failure = internalError(e)
			return
		}
		d, e = market.ReadDetails(t)
		if e != nil {
			failure = internalError(e)
			return
		}
	}
	chat := make([]wire.SignedTradeCommand, 0)
	for _, evidence := range d.Evidence {
		var payload market.TradePayload
		if json.Unmarshal([]byte(evidence.Command.Payload), &payload) != nil {
			failure = &applicationError{409, "evidence_invalid", "The saved statement is invalid."}
			return
		}
		if payload.ChatDisclosure != "all" {
			continue
		}
		chat, e = a.Store.ChatAll(ctx, t.Id)
		if e != nil {
			failure = internalError(e)
			return
		}
		ids := make([]string, len(chat))
		for i, message := range chat {
			ids[i] = message.Command.CommandId
		}
		digest, err := market.DisputeTranscriptDigest(chat)
		if err != nil || !slices.Equal(ids, d.DisputeTranscript) || digest != d.DisputeTranscriptDigest {
			failure = &applicationError{409, "chat_incomplete", "The complete frozen conversation is unavailable."}
			return
		}
		break
	}
	// Recovery exchange is unrelated to the one-shot dispute submissions.
	market.PutDetails(&t, d)
	result.Body, _ = json.Marshal(struct {
		Trade            wire.Trade                `json:"trade"`
		CheckpointScript string                    `json:"checkpointScript"`
		Chat             []wire.SignedTradeCommand `json:"chat"`
		RenewalStatus    string                    `json:"renewalStatus,omitempty"`
	}{t, a.TradeAuthority.CheckpointScript, chat, renewalStatus})
	result.Status = 200
	return
}

func (a *API) beginDisputeRenewal(tradeID string) bool {
	a.renewalMu.Lock()
	defer a.renewalMu.Unlock()
	if a.renewalStopped || a.runningRenewals[tradeID] {
		return false
	}
	if a.runningRenewals == nil {
		a.runningRenewals = make(map[string]bool)
	}
	a.runningRenewals[tradeID] = true
	a.activeRenewals.Add(1)
	return true
}

func (a *API) endDisputeRenewal(tradeID string) {
	a.renewalMu.Lock()
	defer a.renewalMu.Unlock()
	delete(a.runningRenewals, tradeID)
	a.activeRenewals.Done()
}

func (a *API) StopDisputeRenewals() {
	a.renewalMu.Lock()
	a.renewalStopped = true
	a.renewalMu.Unlock()
}

// WaitDisputeRenewals runs after admission has closed.
func (a *API) WaitDisputeRenewals() {
	a.activeRenewals.Wait()
}

func (a *API) reviewEscrowFunding(ctx context.Context, t wire.Trade, d market.TradeDetails) (wire.Trade, string, error) {
	return a.reviewEscrowBatch(ctx, t, d, nil)
}

const escrowAwaitingArk = "Escrow renewal is awaiting confirmation from Ark."
const sponsoredRenewalStopped = "The approved Ark fee or wallet input is unavailable. Review the renewal again."
const signerRenewalNeeded = "Open a participant wallet to authorize the new Ark signer."

func (a *API) reviewEscrowBatch(ctx context.Context, t wire.Trade, d market.TradeDetails, takeRefresh *market.DisputeRefresh) (wire.Trade, string, error) {
	const observing = escrowAwaitingArk
	if a.Ark == nil {
		return t, "Escrow funding could not be checked.", nil
	}
	withdrawal := t.State == "withdrawing" && d.Outcome == "withdrawal" && d.Released == nil
	returnBatch := withdrawal || d.Outcome == "early_refund" || takeRefresh != nil
	attempt, err := a.Store.DisputeRefreshAttempt(ctx, t, d)
	if err != nil {
		return t, "", err
	}
	if attempt != nil && attempt.Stopped {
		if d.NeedsSignerRotation() && attempt.Signed.NextSigner != deployment.Signer[2:] {
			return t, signerRenewalNeeded, nil
		}
		if attempt.Signed.FeeSats > 0 {
			return t, sponsoredRenewalStopped, nil
		}
		// A cleared free attempt reserves no inputs. A fresh fee check
		// must pass before reusing that same zero-fee approval.
		attempt = nil
	}
	recoverable := !returnBatch && attempt != nil && attempt.CanRecover(time.Now().Unix())
	resumable := attempt != nil && attempt.IntentID != "" && attempt.Commitment == "" && attempt.Leaf == ""
	if attempt == nil || resumable || recoverable {
		var coins []types.Vtxo
		var authorization market.TradePayload
		var actor string
		if returnBatch {
			if takeRefresh != nil {
				authorization.Refresh = takeRefresh
			} else if d.ReleaseConsent == nil || json.Unmarshal([]byte(d.ReleaseConsent.Command.Payload), &authorization) != nil ||
				authorization.Refresh == nil {
				return t, "", errors.New("missing batch withdrawal consent")
			}
			actor = d.ReleaseConsent.Command.Actor
			coins, err = a.observedFunding(ctx, t, d, d.Locks)
			// Admission already reserved this batch. A revised expiry can change
			// which inputs need forfeits, while the exact return stays authorized.
			if err != nil {
				return t, "The original contribution is awaiting Ark recovery.", nil
			}
		} else {
			var needed bool
			coins, needed, err = a.checkDisputeLocks(ctx, t, d)
			if err != nil {
				return t, "Escrow funding could not be verified. The case remains open.", nil
			}
			// Free approvals in an open dispute can be collected well before expiry.
			// An accepted payout retired for renewal must still finish that renewal.
			approval, ok := market.CurrentEscrowRenewal(d)
			if attempt == nil && !needed && !(d.Renewal != nil && ok && (t.State == "adjudicating" || approval.Refresh.FeeSats > 0)) {
				return t, "", nil
			}
			if !ok {
				return t, "A new renewal authorization is needed before this ruling can proceed.", nil
			}
			authorization, actor = approval.TradePayload, approval.Consent.Command.Actor
		}
		refresher, ok := a.Offchain.(disputeRefresher)
		if !ok {
			return t, "The escrow needs renewal before a ruling. The Ark connection is unavailable. Review the case again after it reconnects.", nil
		}
		var rotation *ark.SignerRotation
		if !returnBatch {
			rotation, err = renewalRotation(t, d, *authorization.Refresh)
			if err != nil {
				if d.NeedsSignerRotation() && authorization.Refresh.NextSigner != deployment.Signer[2:] {
					if attempt != nil {
						stopped, err := a.retireInterruptedRenewal(ctx, t, d, *attempt, signerRenewalNeeded, nil)
						if !stopped {
							return t, observing, err
						}
					} else if authorization.Refresh.FeeSats > 0 {
						stopped, err := a.Store.StopSponsoredRefresh(ctx, t, d, *authorization.Refresh, signerRenewalNeeded)
						if !stopped {
							return t, observing, err
						}
					}
				}
				return t, signerRenewalNeeded, nil
			}
		}
		var signed market.DisputeRefresh
		var key *btcec.PrivateKey
		var savedIntentID string
		if attempt == nil {
			signed, key, err = a.TradeAuthority.SignDisputeRefresh(ctx, t, d, d.Locks, actor, *authorization.Refresh)
		} else {
			signed, savedIntentID = attempt.Signed, attempt.IntentID
			key, err = a.TradeAuthority.DisputeBatchSigner(ctx, t, d, d.Locks, actor, signed)
		}
		if err != nil {
			return t, "The saved escrow renewal authorization could not be verified.", nil
		}
		stopAttempt := func(reason string) (wire.Trade, string, error) {
			var stopped bool
			var err error
			if attempt == nil {
				stopped, err = a.Store.StopSponsoredRefresh(ctx, t, d, signed, reason)
			} else {
				stopped, err = a.retireInterruptedRenewal(ctx, t, d, *attempt, reason, nil)
			}
			if !stopped {
				return t, observing, err
			}
			return t, reason, nil
		}
		if signed.FeeSats > 0 {
			sponsor, err := a.observeRenewalSponsor(ctx, signed)
			if err != nil {
				key.Zero()
				if errors.Is(err, store.ErrRenewalSponsorUnavailable) {
					return stopAttempt(sponsoredRenewalStopped)
				}
				return t, "The approved renewal fee input could not be verified.", nil
			}
			coins = append(coins, sponsor)
		}
		var recovery *renewalRecovery
		if recoverable {
			recovery, err = a.planRenewalRecovery(ctx, t, d, *attempt, resumable, nil)
			if err != nil {
				key.Zero()
				return t, "The original Ark renewal is reserved while its queue entry is verified.", nil
			}
			if recovery != nil {
				savedIntentID = ""
			}
		}
		if !returnBatch && savedIntentID == "" && signed.Queue.Expiring(time.Now().Unix()) {
			key.Zero()
			return t, "Open a participant wallet to renew the escrow approval.", nil
		}
		flight := t.Id
		if takeRefresh != nil {
			flight = "take:" + d.Locks[0].Txid
		}
		if !a.beginDisputeRenewal(flight) {
			key.Zero()
			return t, observing, nil
		}
		// A public batch can outlast a review request. The command row owns
		// the attempt while subsequent reviews continue to serve the evidence.
		claimed := make(chan struct{})
		done := make(chan error, 1)
		go func(t wire.Trade, d market.TradeDetails) {
			defer a.endDisputeRenewal(flight)
			defer key.Zero()
			batch, cancel := context.WithTimeout(context.WithoutCancel(ctx), store.RefreshTimeout)
			defer cancel()
			var registration store.RefreshAttempt
			if savedIntentID != "" {
				registration = *attempt
				close(claimed)
			}
			_, _, err := refresher.RefreshDispute(batch, key, signed.Proof, signed.Message, signed.Forfeits, coins, ark.RefreshCheckpoints{
				IntentID: savedIntentID, Rotation: rotation,
				FeeSats: signed.FeeSats,
				BeforeRegistration: func(ctx context.Context) error {
					if signed.FeeSats > 0 {
						if _, err := a.observeRenewalSponsor(ctx, signed); err != nil {
							return err
						}
					}
					if recovery != nil {
						started, err := a.Store.RestartDisputeRefresh(ctx, t, d, recovery.prior)
						if err != nil {
							return err
						}
						registration = started
						close(claimed)
						if err := recovery.clear(ctx); err != nil {
							return err
						}
						// The lookup and cancellation may have taken several
						// seconds. Recheck both inputs and any fee coin.
						if _, _, err := a.checkDisputeLocks(ctx, t, d); err != nil {
							return err
						}
						if signed.FeeSats > 0 {
							_, err = a.observeRenewalSponsor(ctx, signed)
						}
						return err
					}
					started, err := a.Store.StartDisputeRefresh(ctx, t, d, signed)
					if err != nil {
						return err
					}
					registration = started
					close(claimed)
					return nil
				},
				Registered: func(ctx context.Context, id string) error {
					if err := a.Store.SaveDisputeRefreshRegistration(ctx, t, d, registration, id); err != nil {
						return err
					}
					registration.IntentID = id
					return nil
				},
				BeforeSigning: func(ctx context.Context, commitment, leaf string) error {
					bound, err := a.Store.BindDisputeRefreshBatch(ctx, t, d, registration, commitment, leaf)
					if err == nil {
						registration = bound
					}
					return err
				},
				BeforeSignatures: func(ctx context.Context) error {
					return a.Store.ReleaseRefreshSignatures(ctx, t, d, registration)
				},
			})
			done <- err
		}(t, d)
		select {
		case err = <-done:
		case <-claimed:
			// Finish a fast batch inline. A longer batch can be observed on the next review.
			select {
			case err = <-done:
			case <-time.After(time.Second):
				return t, observing, nil
			case <-ctx.Done():
				return t, observing, nil
			}
		case <-ctx.Done():
			return t, observing, nil
		}
		if signed.FeeSats > 0 && errors.Is(err, store.ErrRenewalSponsorUnavailable) {
			return stopAttempt(sponsoredRenewalStopped)
		}
		var fee *ark.RefreshFeeRequired
		if errors.As(err, &fee) {
			if signed.FeeSats > 0 {
				return stopAttempt(fmt.Sprintf("The Ark fee changed before registration. Review the new fee of %d sats.", fee.Sats))
			}
			reason := fmt.Sprintf("The estimated Ark renewal fee is %d sats. Review again when the fee is zero.", fee.Sats)
			if recovery != nil {
				return stopAttempt(reason)
			}
			return t, reason, nil
		}
		attempt, err = a.Store.DisputeRefreshAttempt(ctx, t, d)
		if err != nil {
			return t, "", err
		}
		if attempt == nil {
			return t, "Escrow renewal did not start. Review the case again.", nil
		}
	}
	if attempt.IntentID == "" {
		proof, err := market.ParsePSBT(attempt.Signed.Proof)
		if err != nil {
			return t, "", err
		}
		return t, fmt.Sprintf("The Ark registration receipt is missing. The escrow remains reserved for recovery of the original attempt. Ark intent proof transaction ID %s.", proof.UnsignedTx.TxHash()), nil
	}
	if attempt.Commitment == "" || attempt.Leaf == "" || !attempt.SignaturesReleased {
		return t, observing, nil
	}
	proof, err := market.ParsePSBT(attempt.Signed.Proof)
	if err != nil {
		return t, "", err
	}
	retired, err := a.Ark.BatchInputsRetired(ctx, attempt.Commitment, proof)
	if err != nil || !retired {
		return t, observing, nil
	}
	locks := slices.Clone(d.Locks)
	if !returnBatch {
		locks, err = market.RenewalLocks(t, d, attempt.Signed.NextSigner)
		if err != nil {
			return t, "", err
		}
	}
	for i := range locks {
		locks[i].Txid = attempt.Leaf
		locks[i].Vout = uint32(i)
	}
	var observed []types.Vtxo
	if returnBatch {
		outputs, err := market.PayoutOutputs(t, d)
		if err != nil {
			return t, "", err
		}
		expected := ark.FundingOutput{
			Outpoint: types.Outpoint{Txid: attempt.Leaf, VOut: 0},
			Script:   hex.EncodeToString(outputs[0].PkScript), Amount: uint64(outputs[0].Value),
		}
		snapshot, err := a.Ark.FundingSnapshot(ctx, []ark.FundingOutput{expected})
		coin, ok := snapshot[expected.Outpoint]
		if err != nil || !ok || coin.Script != expected.Script || coin.Amount != expected.Amount || len(coin.Assets) != 0 {
			return t, observing, nil
		}
		observed = []types.Vtxo{coin}
	} else {
		observed, err = a.observedFunding(ctx, t, d, locks)
		if err != nil {
			return t, observing, nil
		}
	}
	for _, v := range observed {
		if !slices.Contains(v.CommitmentTxids, attempt.Commitment) {
			return t, observing, nil
		}
	}
	if attempt.Signed.FeeSats > 0 {
		if len(proof.UnsignedTx.TxOut) != market.EscrowLockCount+1 {
			return t, "", errors.New("missing exact sponsor change")
		}
		change := proof.UnsignedTx.TxOut[market.EscrowLockCount]
		expected := ark.FundingOutput{
			Outpoint: types.Outpoint{Txid: attempt.Leaf, VOut: market.EscrowLockCount},
			Script:   hex.EncodeToString(change.PkScript), Amount: uint64(change.Value),
		}
		snapshot, err := a.Ark.FundingSnapshot(ctx, []ark.FundingOutput{expected})
		coin, ok := snapshot[expected.Outpoint]
		if err != nil || !ok || coin.Script != expected.Script || coin.Amount != expected.Amount ||
			len(coin.Assets) != 0 || !slices.Contains(coin.CommitmentTxids, attempt.Commitment) {
			return t, observing, nil
		}
	}
	if takeRefresh != nil {
		return t, "", nil
	}
	var refreshed *market.DisputeRefreshProof
	if !returnBatch {
		refreshed, err = a.TradeAuthority.SignDisputeRefreshProof(ctx, t, d, attempt.Commitment, locks, a.now())
		if err != nil {
			return t, "", err
		}
	}
	var expiry int64
	for i, coin := range observed {
		if i == 0 || coin.ExpiresAt.Unix() < expiry {
			expiry = coin.ExpiresAt.Unix()
		}
	}
	current, err := a.Store.FinishEscrowBatch(ctx, t.Id, d, attempt.Commitment, attempt.Leaf, locks, refreshed, expiry)
	if err != nil {
		return t, "", err
	}
	if returnBatch {
		return current, "", nil
	}
	for _, v := range observed {
		if v.Swept || !v.ExpiresAt.After(time.Now().Add(ark.DisputeRefreshWindow)) {
			return current, "The renewed funds need more lifetime before a ruling.", nil
		}
	}
	return current, "", nil
}

// Only a previously signed batch may progress while the trader is offline.
// The same receipt fences registration from a monitor and a wallet racing it.
func (a *API) advanceSavedReturn(ctx context.Context, t wire.Trade, d market.TradeDetails, actors []string) (wire.Trade, error) {
	if a.TradeAuthority == nil || d.Arbiter != a.TradeAuthority.PublicKey {
		return t, nil
	}
	if t.State == "withdrawing" && d.Outcome == "withdrawal" && d.ReleaseConsent != nil && d.Released == nil &&
		d.ExpiryReturn == nil && d.ReleaseConsent.Command.Actor == t.Maker && slices.Contains(actors, t.Maker) {
		current, _, err := a.reviewEscrowFunding(ctx, t, d)
		return current, err
	}
	if t.State == "refunding" && d.Outcome == "early_refund" && d.EarlyCancellation != nil {
		for actor, leg := range d.EarlyCancellation.Returns {
			if !leg.Batch || leg.Observed != "" || leg.Consent.Command.Actor != actor || !slices.Contains(actors, actor) {
				continue
			}
			plan, err := market.EarlyReturnPlan(t, d, actor)
			if err != nil {
				return t, err
			}
			current, _, err := a.reviewEscrowFunding(ctx, t, plan)
			return current, err
		}
	}
	return t, nil
}

// MonitorEscrow advances saved escrow authorizations even when no wallet or
// arbiter screen is polling. The cursor rotates past unavailable batches.
func (a *API) MonitorEscrow(ctx context.Context) {
	var after, penaltyAfter string
	a.Store.MonitorEscrow(ctx, func(ctx context.Context) {
		if a.TradeAuthority == nil || a.Ark == nil || a.Offchain == nil {
			return
		}
		penalties, err := a.Store.DueMakerPenalties(ctx, penaltyAfter, a.now())
		if err != nil {
			slog.Warn("Could not list maker penalties", "error", err)
		}
		for _, id := range penalties {
			penaltyAfter = id
			run, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := a.advanceMakerPenalty(run, id)
			cancel()
			if err != nil {
				slog.Warn("Maker penalty pending", "trade", id, "error", err)
			}
		}
		if err == nil && len(penalties) < store.EscrowMonitorPageSize {
			penaltyAfter = ""
		}
		after = a.advanceDueEscrows(ctx, after)
	})
}

func (a *API) advanceDueEscrows(ctx context.Context, after string) string {
	ids, err := a.Store.DueEscrows(ctx, after, a.now()+int64(ark.DisputeRefreshWindow/time.Second))
	if err != nil {
		slog.Warn("Could not list pending escrows", "error", err)
		return after
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return after
		}
		after = id
		run, cancel := context.WithTimeout(ctx, 5*time.Second)
		t, err := a.Store.PublicTrade(run, id)
		if err == nil {
			var d market.TradeDetails
			d, err = market.ReadDetails(t)
			if err == nil && (t.State == "withdrawing" || t.State == "refunding") {
				actors := []string{t.Maker}
				if t.Taker != nil {
					actors = append(actors, *t.Taker)
				}
				_, err = a.advanceSavedReturn(run, t, d, actors)
			} else if err == nil && d.Arbiter == a.TradeAuthority.PublicKey &&
				(market.QuietEscrow(t, d) || needsDisputeFundingReview(t, d)) {
				var status string
				_, status, err = a.reviewEscrowFunding(run, t, d)
				if err == nil && status != "" {
					slog.Info("Escrow renewal needs follow-up", "trade", id, "expires_at", d.EscrowExpiresAt, "status", status)
				}
			}
		}
		cancel()
		if err != nil && ctx.Err() == nil {
			slog.Warn("Could not advance escrow", "trade", id, "error", err)
		}
	}
	if len(ids) < store.EscrowMonitorPageSize {
		after = ""
	}
	return after
}
