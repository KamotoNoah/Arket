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
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"log/slog"
	"slices"
	"strings"
	"time"
)

func (a *API) financialConfig() (operator, fee string) {
	operator = deployment.Signer[2:]
	if a.Fixture && a.WalletNetwork != nil {
		operator = a.WalletNetwork.Signer[2:]
	}
	if a.TradeAuthority == nil {
		return operator, ""
	}
	cacheKey := a.TradeAuthority.PublicKey + ":" + operator
	a.feeMu.Lock()
	if a.feeKey == cacheKey {
		fee = a.feeAddress
		a.feeMu.Unlock()
		return operator, fee
	}
	a.feeMu.Unlock()
	fee, _ = market.ReceivingAddress(a.TradeAuthority.PublicKey, operator)
	if fee != "" {
		a.feeMu.Lock()
		a.feeKey = cacheKey
		a.feeAddress = fee
		a.feeMu.Unlock()
	}
	return
}

var errPaymentCoverage = errors.New("The escrow lifetime could not be verified for the full payment window. Wait before sending payment.")

func fundingOutputs(t wire.Trade, d market.TradeDetails, locks []market.Lock) ([]ark.FundingOutput, error) {
	if len(locks) == 0 || len(locks) > market.EscrowLockCount {
		return nil, errors.New("Ark funding observation unavailable")
	}
	d.Locks = locks
	points := make([]types.Outpoint, len(locks))
	seen := map[string]bool{}
	for i, l := range locks {
		if seen[l.Role] || !slices.Contains([]string{"maker_bond", "taker_bond"}, l.Role) {
			return nil, errors.New("duplicate funding role")
		}
		seen[l.Role] = true
		amount := market.LockValue(t, d, l.Role)
		pk, e := market.ContractScript(t, d, l.Role)
		if e != nil || l.Value != amount || l.Script != hex.EncodeToString(pk) {
			return nil, errors.New("funding terms differ")
		}
		points[i] = types.Outpoint{Txid: l.Txid, VOut: l.Vout}
		if slices.Contains(points[:i], points[i]) {
			return nil, errors.New("duplicate funding outpoint")
		}
	}
	outputs := make([]ark.FundingOutput, len(locks))
	for i, lock := range locks {
		outputs[i] = ark.FundingOutput{Outpoint: points[i], Script: lock.Script, Amount: uint64(lock.Value)}
	}
	return outputs, nil
}

func (a *API) observedFunding(ctx context.Context, t wire.Trade, d market.TradeDetails, locks []market.Lock) ([]types.Vtxo, error) {
	if a.Ark == nil {
		return nil, errors.New("Ark funding observation unavailable")
	}
	outputs, err := fundingOutputs(t, d, locks)
	if err != nil {
		return nil, err
	}
	return a.Ark.ExactUnspent(ctx, outputs)
}

func (a *API) checkLocks(ctx context.Context, t wire.Trade, d market.TradeDetails, locks []market.Lock, requiredUntil time.Time, recordPublication bool) (time.Time, error) {
	coins, err := a.observedFunding(ctx, t, d, locks)
	if err != nil {
		return time.Time{}, err
	}
	return fundingExpiry(coins, requiredUntil, recordPublication)
}

func fundingExpiry(coins []types.Vtxo, requiredUntil time.Time, recordPublication bool) (time.Time, error) {
	var earliest time.Time
	for i, v := range coins {
		if !requiredUntil.IsZero() && v.ExpiresAt.Before(requiredUntil) {
			return time.Time{}, errPaymentCoverage
		}
		dated := !v.ExpiresAt.IsZero() && !v.ExpiresAt.Equal(time.Unix(0, 0))
		if v.Swept || !recordPublication && dated && !v.ExpiresAt.After(time.Now().Add(30*time.Second)) {
			return time.Time{}, errors.New("funding is swept or expired")
		}
		if i == 0 || v.ExpiresAt.Before(earliest) {
			earliest = v.ExpiresAt
		}
	}
	return earliest, nil
}

func (a *API) checkDisputeLocks(ctx context.Context, t wire.Trade, d market.TradeDetails) ([]types.Vtxo, bool, error) {
	if len(d.Locks) != market.EscrowLockCount {
		return nil, false, errors.New("two escrow locks required")
	}
	coins, err := a.observedFunding(ctx, t, d, d.Locks)
	if err != nil {
		return nil, false, err
	}
	needsRefresh := d.NeedsSignerRotation()
	until := time.Now().Add(ark.DisputeRefreshWindow)
	for _, v := range coins {
		if !v.Swept && (v.ExpiresAt.IsZero() || v.ExpiresAt.Equal(time.Unix(0, 0))) {
			return nil, false, errors.New("escrow expiry is unknown")
		}
		if v.Swept || !v.ExpiresAt.After(until) {
			needsRefresh = true
		}
	}
	return coins, needsRefresh, nil
}

type applicationResult struct {
	Status                  int
	Body                    json.RawMessage
	Recovery                wire.StoredCoordinatorRecovery
	Timing                  wire.ServiceTiming
	TimingReceipt           string
	Replayed, UnknownTiming bool
}

func internalError(err error) *applicationError {
	slog.Error("coordinator request failed", "error", err)
	return &applicationError{503, "unavailable", "The trade service is unavailable. Try again shortly."}
}

func (a *API) applyTradeCall(ctx context.Context, session authSession, signed wire.SignedTradeCommand) (result applicationResult, failure *applicationError) {
	arbiter, authorized := a.tradeAuthorization(session, signed)
	if !authorized {
		failure = &applicationError{403, "trade_signature", "Financial trade command is invalid for this persona."}
		return
	}
	return a.applyAuthenticatedTrade(ctx, signed, tradeAdmission{arbiter: arbiter})
}

type tradeAdmission struct {
	arbiter          bool
	refreshedSale    bool
	reviewed         map[string]string
	writer           *store.WriterPreparation
	observeOperation string
}

func (a *API) applyAuthenticatedTrade(ctx context.Context, signed wire.SignedTradeCommand, admission tradeAdmission) (result applicationResult, failure *applicationError) {
	start := time.Now()
	c := signed.Command
	if c.Action == "prepared" && admission.writer == nil {
		return applicationResult{}, &applicationError{409, "trade_state", "Payout preparation requires its exact finalization."}
	}
	var recoveryAccount string
	if signed.Recovery != nil {
		recoveryAccount = signed.Recovery.Account
	}
	saved, e := a.Store.SavedTradeCommand(ctx, c)
	if e != nil {
		failure = internalError(e)
		return
	}
	if saved != nil {
		return a.savedTradeResult(ctx, signed, *saved)
	}

	p, payloadErr := market.DecodeTradePayload(c.Payload)
	if payloadErr != nil || p.HoldForPayment != "" && c.Action != "chat" || p.SpentBy != "" && c.Action != "activate_sale" || (p.PairedPenalty != nil || p.JointRenewal != nil) && c.Action != "match" || p.OfflineGrant != nil && c.Action != "funding" && c.Action != "activate_sale" || p.OfflinePairing != nil && c.Action != "funding" && c.Action != "publish" {
		failure = &applicationError{400, "trade_payload", "Invalid exact trade payload."}
		return
	}
	operator, fee := a.financialConfig()
	if a.TradeAuthority == nil || fee == "" {
		failure = &applicationError{409, "trade_disabled", "Financial trading needs a configured arbiter."}
		return
	}
	if p.Person != nil && (strings.EqualFold(p.Person.Key, operator) || strings.EqualFold(p.Person.Key, a.TradeAuthority.PublicKey)) {
		failure = &applicationError{400, "trade_keys", "Independent participant and service keys are required."}
		return
	}
	var t wire.Trade
	var d market.TradeDetails
	var saleSource market.SaleSource
	if c.Action == "draft" {
		var refusal wire.Failure
		t, d, refusal = market.ProposeDraft(c, p, operator, a.TradeAuthority.PublicKey, fee, a.Fixture)
		if refusal.Code != "" {
			return applicationResult{}, &applicationError{400, refusal.Code, refusal.Message}
		}
	} else {
		if c.Action == "match" {
			t, saleSource, e = a.Store.MatchOffer(ctx, c.TradeId)
		} else {
			t, e = a.Store.PublicTrade(ctx, c.TradeId)
		}
		if e != nil {
			failure = &applicationError{404, "trade_missing", "Financial trade was not found."}
			return
		}

		d, e = market.ReadDetails(t)
		_, rangeError := market.SelectAmount(t, t.FiatMinor)
		if e != nil || rangeError != nil || t.PolicyId != market.PolicyID || d.Bitcoin != nil && c.Action != "handoff_bitcoin" && c.Action != "complete" && c.Action != "standing" || d.Operator != operator && !(operator == deployment.Signer[2:] && deployment.RetiredSigner(d.Operator)) || d.Arbiter != a.TradeAuthority.PublicKey {
			failure = &applicationError{409, "trade_terms", "Financial trade configuration is unavailable."}
			return
		}
		// A stale signed ruling is definitively unaccepted; report revision
		// conflict before comparing the now-changed evidence set.
		if (admission.arbiter || c.Action == "pause" || c.Action == "resume" || c.Action == "activate_sale" || c.Action == "match" || c.Action == "cancel_early" || c.Action == "return_cancelled" || c.Action == "renew_escrow" && p.Refresh != nil && p.Refresh.FeeSats == 0) && c.ExpectedRevision != t.Revision {
			failure = &applicationError{409, "revision_changed", "Trade changed. Check the current state before approving another action."}
			return
		}
		if c.Action != "match" && !admission.arbiter && market.Role(t, c.Actor) == "" {
			failure = &applicationError{403, "trade_participant", "This persona is not a trade participant."}
			return
		}
		// Do not start a payout to a retired receiving contract. A buyer can
		// still report an external payment, and prior receipts replay above.
		if market.QuietEscrow(t, d) && d.NeedsSignerRotation() {
			switch c.Action {
			case "release", "cancel", "refund", "replace_payout":
				return applicationResult{}, &applicationError{409, "refresh_pending", signerRenewalNeeded}
			}
		}
	}
	if c.Action == "match" {
		if !d.ValidFundingTerms() {
			return applicationResult{}, &applicationError{409, "trade_terms", "This offer lacks signed funding terms."}
		}
		if signed.Recovery == nil || p.Take == nil ||
			p.Take.AccountBinding != market.TakeAccountBinding(recoveryAccount, t.Id, d.Generation) {
			failure = &applicationError{400, "recovery_invalid", "Direct escrow requires the payer's exact retained recovery record."}
			return
		}
		retained, err := a.Store.HasCoordinatorRecovery(ctx, *signed.Recovery)
		if err != nil {
			failure = internalError(err)
			return
		}
		if !retained {
			failure = &applicationError{409, "recovery_not_saved", "The exact take recovery record was not retained before funding."}
			return
		}
	}
	privateRecovery := signed.Recovery
	if tradeRecoveryRequired(c.Action) {
		if result.Recovery, failure = a.saveRecovery(ctx, recoveryInput{signed.Recovery, c.Actor, c.TradeId, d.Generation, c.CommandId, string(c.Action), market.TradeDigest(c)}); failure != nil {
			return
		}
	}
	// Essential private recovery belongs to the account command store, never to
	// public trade details, participant consent, chat or a peer's archive.
	signed.Recovery = nil
	if c.Action == "draft" {
		d.MakerConsent = signed
	}
	reject := func(message string) { failure = &applicationError{409, "trade_state", "Financial trade: " + message} }
	refuseInputs := func(code, message string) (applicationResult, *applicationError) {
		saved, err := a.Store.RefuseTradeInputs(ctx, c, wire.Failure{Code: code, Message: message})
		if err != nil {
			return applicationResult{}, internalError(err)
		}
		return a.savedTradeResult(ctx, signedWithRecovery(signed, privateRecovery), saved)
	}
	var sdkTime time.Duration
	var commit func(*market.TradeDetails) error
	var fundedTake market.FundedTake
	var requiredUntil, observedExpiry time.Time
	observe := func(locks []market.Lock) bool {
		begin := time.Now()
		expiry, e := a.checkLocks(ctx, t, d, locks, requiredUntil, c.Action == "publish")
		observedExpiry = expiry
		sdkTime += time.Since(begin)
		if e != nil {
			if errors.Is(e, errPaymentCoverage) {
				if c.Action == "ruling" {
					reject("both escrow outputs must cover another 48 hours before a ruling.")
				} else {
					reject(e.Error())
				}
				return false
			}
			if c.Action == "publish" {
				// The wallet may already have observed this deposit. The
				// signed notification can be checked again without funding twice.
				failure = &applicationError{409, "publish_unobserved", "The publication deposit could not be verified on Ark."}
				return false
			}
			reject("exact Ark funding is not currently available.")
			return false
		}
		return true
	}
	var window *market.StandingWindowProof
	if c.Action == "match" || c.Action == "publish" || (c.Action == "funding" && t.State == "draft") {
		var refusal string
		window, refusal = a.privateStanding(c, p.Standing)
		if window != nil {
			window.WriterKey = market.TradeWriterKey(recoveryAccount, c.TradeId, d.Generation)
		}
		if refusal != "" {
			failure = &applicationError{409, "standing_admission", refusal}
			return
		}
	}
	switch c.Action {
	case "standing":
		if a.TradeAuthority == nil || a.Standing == nil {
			failure = &applicationError{409, "trade_disabled", "Standing needs a configured issuer."}
			return
		}
		proof, refusal := a.privateStanding(c, p.Standing)
		if refusal != "" {
			failure = &applicationError{409, "standing_admission", refusal}
			return
		}
		out, e := a.Store.Standing(ctx, c, *proof, result.Recovery.Recovery, a.Standing.BlindSign)
		if e != nil {
			failure = internalError(e)
			return
		}
		result.Status, result.Body = out.Status, out.Body
		return
	case "draft":
		if p.RenewFrom != "" && p.Payout != nil {
			old, err := a.Store.PublicTrade(ctx, t.Id)
			if err != nil {
				reject("the expired offer is unavailable.")
				return
			}
			prev, err := market.ReadDetails(old)
			if err != nil || old.Revision != c.ExpectedRevision || prev.Generation != p.RenewFrom || old.State != "listed" && old.State != "paused" || !market.OfferExpired(prev, a.now()) || old.Maker != c.Actor || prev.Outcome != "" || len(prev.Funding) != 0 || prev.Rollover != nil {
				reject("the expired deposit has already changed.")
				return
			}
			now := a.now()
			expiry, err := a.checkLocks(ctx, old, prev, prev.Locks, time.Time{}, false)
			if err != nil || market.PublicationDeadline(d, now, expiry.Unix()) != now+d.PublicDuration {
				reject("the deposit cannot cover the renewed listing. Withdraw it before renewing.")
				return
			}
			d.Rollover, err = a.TradeAuthority.PrepareRollover(ctx, old, prev, t, d, *p.Payout)
			if err != nil {
				reject("the renewal does not move the full reviewed deposit into the new contract.")
				return
			}
		}
	case "discard", "paid", "decline", "retract", "evidence":
		if err := market.ApplyRecordedCommand(&t, &d, signed, p, time.Now().Unix()); err != nil {
			reject(err.Error())
			return
		}
	case "pause", "resume":
		next, ok := market.OfferAvailability(t, d, c, p.Generation, time.Now().Unix())
		if !ok {
			reject("only the maker may change an unmatched offer's availability at its current revision and generation.")
			return
		}
		if c.Action == "resume" && !observe(d.Locks) {
			return
		}
		t.State = next
	case "activate_sale":
		if d.Operator != operator || a.TradeAuthority.ValidateSaleActivation(t, d, c, time.Now().Unix()) != nil {
			reject("automatic sale approval differs from this offer or its deposit.")
			return
		}
	case "match":
		candidate, terms, take, err := a.TradeAuthority.ValidateTakeReturn(t, signed)
		if err != nil {
			reject("the direct take differs from its exact contribution or return authorization.")
			return
		}
		review := market.TakeReview{Candidate: candidate, Terms: terms, ActiveSigner: operator}
		switch review.Eligibility(t, d, c.ExpectedRevision, time.Now()) {
		case market.TakeEligible:
		case market.TakeRetiredSigner:
			failure = &applicationError{409, "take_expired", "This offer needs a new Ark signer. Check the saved return."}
			return
		case market.TakeDust:
			failure = &applicationError{409, "take_expired", "The current rate leaves a settlement output below 330 sats. Check the saved return."}
			return
		case market.TakeExpired:
			failure = &applicationError{409, "take_expired", "This take can no longer match. Check the saved return."}
			return
		default:
			reject("the original offer terms could not be verified.")
			return
		}
		takeObservedAt := time.Now()
		var takeObservedUntil time.Time
		until := terms.TakeCoverageUntil(takeObservedAt.Unix())
		if until == 0 {
			reject("the original offer terms could not be verified.")
			return
		}
		requiredUntil = time.Unix(until, 0)
		makerTrade, makerDetails := t, d
		if take.Take.Joint != nil {
			bond, e := market.JointBond(candidate, take.Locks[0])
			if e != nil {
				reject("the paired maker contribution differs.")
				return
			}
			makerTrade, makerDetails = candidate, terms
			makerDetails.MakerBondPaired = true
			makerDetails.Locks = []market.Lock{bond}
		}
		maker, err := fundingOutputs(makerTrade, makerDetails, makerDetails.Locks)
		if err != nil {
			reject("exact maker bond differs.")
			return
		}
		taker, err := fundingOutputs(candidate, terms, take.Locks)
		if err != nil {
			reject("exact take funding differs.")
			return
		}
		begin := time.Now()
		if a.Ark == nil {
			failure = &applicationError{409, "take_unobserved", "Take funding observation is unavailable."}
			return
		}
		outputs := append(slices.Clone(maker), taker...)
		var sale []ark.FundingOutput
		if take.Take.Joint == nil && t.MakerRole == "seller" && d.OfflinePairing != nil && !saleSource.Pending && a.Offchain != nil {
			principal, priceErr := market.Decimal(candidate.PrincipalSats)
			coin, coinErr := a.TradeAuthority.ApprovedSaleCoin(t, d, saleSource)
			limit, limitErr := market.Decimal(d.OfflinePairing.LimitSats)
			if priceErr == nil && coinErr == nil && limitErr == nil && principal <= limit && principal <= coin.Value-330 && terms.Taker.Key != d.Maker.PayoutKey && terms.Taker.Key != saleSource.Owner {
				sale = []ark.FundingOutput{{Outpoint: types.Outpoint{Txid: coin.Txid, VOut: coin.Vout}, Script: coin.Script, Amount: uint64(coin.Value)}}
				outputs = append(outputs, sale...)
			}
		}
		observed, err := a.Ark.FundingSnapshot(ctx, outputs)
		sdkTime += time.Since(begin)
		if err == nil {
			var coins []types.Vtxo
			coins, err = ark.ExactFundingGroup(observed, taker)
			if err == nil {
				if slices.ContainsFunc(coins, func(v types.Vtxo) bool { return v.IsRecoverable() }) {
					failure = &applicationError{409, "take_expired", "The swept contribution requires its saved return."}
					return
				}
				takeObservedUntil, err = fundingExpiry(coins, time.Time{}, false)
			}
		}
		if err != nil || takeObservedUntil.Unix() <= 0 {
			a.watchScript(scriptWatch{operation: take.Operation, script: taker[0].Script})
			failure = &applicationError{409, "take_unobserved", "The exact take funding is not yet eligible. Check the saved contribution again."}
			return
		}
		if takeObservedUntil.Before(requiredUntil) {
			failure = &applicationError{409, "take_expired", "The funded take no longer covers the trade. Check the saved return."}
			return
		}
		makerCoins, err := ark.ExactFundingGroup(observed, maker)
		if err != nil {
			reject("exact maker bond is not currently available.")
			return
		}
		makerExpiry, err := fundingExpiry(makerCoins, requiredUntil, false)
		if err != nil {
			reject(err.Error())
			return
		}
		// Reuse the take observation. Spending the sale coin is always
		// allowed before match and merely leaves this sale for the seller.
		var saleExpiry time.Time
		eligible := t.MakerRole == "buyer" && d.OfflinePairing != nil && a.Offchain != nil && terms.Taker.Key != d.Maker.PayoutKey
		if len(sale) > 0 {
			if coins, err := ark.ExactFundingGroup(observed, sale); err == nil {
				saleExpiry, err = fundingExpiry(coins, requiredUntil, false)
				eligible = err == nil
			}
		}
		fundedTake = market.FundedTake{
			OfflineEligible: eligible, SaleSource: saleSource, SaleExpiry: saleExpiry,
			Review: review, Consent: signed, Authority: a.TradeAuthority,
			ObservedAt: takeObservedAt, MakerExpiry: makerExpiry, TakerExpiry: takeObservedUntil,
			FixtureOnlyClockOffset: a.FixtureOnlyClockOffset,
		}
	case "pair_bond":
		if c.ExpectedRevision != t.Revision {
			return refuseInputs("revision_changed", "The trade changed. Check the current terms before securing it.")
		}
		if len(d.Locks) != market.EscrowLockCount || d.Locks[0].Role != "maker_bond" || d.Locks[1].Role != "taker_bond" {
			reject("both deposits must be present before pairing.")
			return
		}
		if market.FundingAdmissionClosed(t.Id, d, time.Now().Unix()) {
			return refuseInputs("funding_expired", "The funding window ended before pairing.")
		}
		if t.State != "matched" || d.Outcome != "" || d.MakerBondPaired || len(d.Funding) > 0 || c.Actor != t.Maker || p.Payout == nil {
			reject("only the matched maker can secure the original publication bond.")
			return
		}
		source := d
		source.Locks = d.Locks[:1]
		source.Outcome = "pairing"
		if p.Generation != d.Generation || !slices.Equal(p.Locks, source.Locks) {
			reject("pairing consent must bind the original deposit and generation.")
			return
		}
		d.Outcome = "pairing"
		d.Released = p.Payout
		if t.MakerRole == "seller" {
			funding, err := a.TradeAuthority.SellerPairing(t, source, p)
			if err != nil || a.Ark == nil {
				reject("the seller must pair the deposit and fund the exact sale together.")
				return
			}
			inputs := funding.Inputs()
			outputs := make([]ark.FundingOutput, len(inputs))
			for i, l := range inputs {
				outputs[i] = ark.FundingOutput{Outpoint: types.Outpoint{Txid: l.Txid, VOut: l.Vout}, Script: l.Script, Amount: uint64(l.Value)}
			}
			coins, err := a.Ark.ExactUnspent(ctx, outputs)
			if err == nil {
				_, err = fundingExpiry(coins, time.Now().Add(time.Duration(d.SelectedPayment().Coverage()+d.Reserve)*time.Second), false)
			}
			if err != nil {
				return refuseInputs("pairing_inputs", "The wallet inputs could not be verified for the full trade window. Check your balance and retry.")
			}
			d.PairingConsent = p.PairingConsent
			commit = commitSignedPayout(func() (market.Submission, error) { return a.TradeAuthority.SignSellerPairing(ctx, funding) })
			break
		}
		if p.SecurePrincipal != "" || p.PairingConsent != nil || market.ValidatePayout(t, source, *p.Payout, a.TradeAuthority.CheckpointScript, d.Maker.Key) != nil {
			reject("pairing must preserve the buyer deposit and matched keys.")
			return
		}
		if !observe(source.Locks) {
			return
		}
		d.PairingConsent = &signed
		approvedTrade := t
		commit = commitSignedPayout(func() (market.Submission, error) {
			return a.TradeAuthority.PairBond(ctx, approvedTrade, source, *p.Payout)
		})
	case "publish", "funding":
		if p.Generation != "" {
			// A bundled reservation omits the nested copy of the submission.
			// It can only be created by the writer carrying that exact archive.
			if p.Generation != d.Generation || len(p.Locks) != 1 || p.Operation != p.Locks[0].Txid ||
				c.Action == "funding" && admission.writer == nil ||
				c.Action == "publish" && d.Funding[c.Actor].Operation != p.Operation {
				reject("the exact saved deposit and trade generation are required.")
				return
			}
		}
		next, proposed, err := market.ProposeContribution(t, d, c, p, time.Now().Unix())
		if errors.Is(err, market.ErrDraftExpired) {
			failure = &applicationError{409, "draft_expired", err.Error()}
			return
		}
		if err != nil {
			reject(err.Error())
			return
		}
		if c.Action == "funding" && p.OfflinePairing != nil {
			if admission.writer == nil || a.TradeAuthority.ValidateOfflineGrant(t, proposed, p) != nil {
				reject("Automatic funding could not be verified. Review the deposit again.")
				return
			}
			admission.writer.OfflineGrant = p.OfflineGrant
		}
		if c.Action != "funding" && !observe(p.Locks) {
			return
		}

		t, d = next, proposed
	case "dispute":
		if !market.DisputeWindowOpen(d, time.Now().Unix()) {
			failure = &applicationError{409, "dispute_too_early", "A dispute can open after the maker funding window ends."}
			return
		}
		if !d.MakerBondPaired {
			reject("secure the matched deposit before starting fiat payment or a funded dispute.")
			return
		}
		if !slices.Contains([]string{"matched", "funded", "payment_sent", "cancelling"}, string(t.State)) || len(d.Locks) != market.EscrowLockCount || d.Dispute != nil || d.Outcome != "" || len(d.Funding) > 0 || p.Generation != d.Generation || p.PreviousState != string(t.State) || !slices.Equal(p.Locks, d.Locks) {
			reject("reconcile pending funding or authorized settlement before opening a dispute.")
			return
		}
		if p.Refresh == nil || market.ValidateDisputeRefresh(t, d, d.Locks, c.Actor, *p.Refresh) != nil {
			reject("include a signed zero-fee renewal for the two locked outputs.")
			return
		}
		if _, err := renewalRotation(t, d, *p.Refresh); err != nil {
			reject(err.Error())
			return
		}
		begin := time.Now()
		coins, lockErr := a.observedFunding(ctx, t, d, d.Locks)
		sdkTime += time.Since(begin)
		if lockErr != nil {
			reject("exact Ark funding is not currently available.")
			return
		}
		var earliest int64
		for i, coin := range coins {
			if expiry := coin.ExpiresAt.Unix(); i == 0 || expiry < earliest {
				earliest = expiry
			}
		}
		if !p.Refresh.Queue.Covers(time.Now().Unix(), earliest) {
			reject("the signed renewal recovery period does not cover the escrow.")
			return
		}
		if d.EscrowExpiresAt == 0 || earliest < d.EscrowExpiresAt {
			market.SetEscrowFollowUp(&d, earliest)
		}
		d.Renewal = nil
		d.Dispute = &signed
		t.State = "disputed"
	case "renew_escrow":
		if p.Refresh == nil {
			reject("missing escrow renewal")
			return
		}
		quiet := market.QuietEscrow(t, d) && p.Dispute == ""
		sponsored := p.Refresh.FeeSats > 0
		validate := market.ValidateDisputeRefresh
		if sponsored {
			validate = market.ValidateSponsoredDisputeRefresh
		}
		unselected := t.State == "disputed" && d.Executor == ""
		// A wallet can return with an undelivered command after a signer
		// change or expiry. Persist a definitive refusal so that it can
		// safely retire those exact bytes and any reserved fee input.
		expired := func(message string) (applicationResult, *applicationError) {
			if sponsored {
				return refuseInputs("renewal_fee_changed", message)
			}
			return refuseInputs("renewal_expired", message)
		}
		rotation, rotationErr := renewalRotation(t, d, *p.Refresh)
		if rotationErr != nil {
			return expired(rotationErr.Error())
		}
		stopped := false
		prior, current := market.CurrentEscrowRenewal(d)
		expiring := current && prior.Refresh.Queue.Expiring(time.Now().Unix())
		if current && prior.Refresh.FeeSats > 0 && !expiring {
			previous, err := a.Store.DisputeRefreshAttempt(ctx, t, d)
			if err != nil {
				return applicationResult{}, internalError(err)
			}
			stopped = previous != nil && previous.Stopped
			if !stopped {
				return refuseInputs("renewal_fee_changed", "The approved Ark fee or wallet input is unavailable. Review the renewal again.")
			}
		}
		disputed := d.Dispute != nil && p.Dispute == d.Dispute.Command.CommandId && (unselected || market.AcceptedRulingRenewal(t, d, c.Actor))
		replacing := stopped || expiring || rotation != nil && (!current || prior.Refresh.NextSigner != p.Refresh.NextSigner)
		if (!quiet && !disputed) || (disputed && !sponsored && !replacing && d.RefreshProof == nil && d.Ruling == nil) ||
			p.Generation != d.Generation ||
			!slices.Equal(p.Locks, d.Locks) ||
			validate(t, d, d.Locks, c.Actor, *p.Refresh) != nil {
			reject("renewal must preserve both escrow outputs.")
			return
		}
		if !sponsored && !replacing && current && (d.Ruling == nil || d.Renewal != nil) {
			reject("continue the existing escrow renewal.")
			return
		}
		coins, needed, err := a.checkDisputeLocks(ctx, t, d)
		advanceFreeApproval := !sponsored && (unselected && d.RefreshProof != nil || quiet && d.ReadinessProof != nil)
		if err != nil || !needed && !advanceFreeApproval {
			reject("renewal is available when the exact escrow needs more Ark lifetime.")
			return
		}
		if !p.Refresh.Queue.Covers(time.Now().Unix(), min(coins[0].ExpiresAt.Unix(), coins[1].ExpiresAt.Unix())) {
			return expired("The signed renewal recovery period does not cover the escrow. Renew the approval.")
		}
		if sponsored {
			if a.checkSponsoredRenewal(ctx, *p.Refresh, coins, rotation) != nil {
				return refuseInputs("renewal_fee_changed", "The approved Ark fee or wallet input is unavailable. Review the renewal again.")
			}
			if result.Recovery, failure = a.saveRecovery(ctx, recoveryInput{privateRecovery, c.Actor, c.TradeId, d.Generation, c.CommandId, string(c.Action), market.TradeDigest(c)}); failure != nil {
				return
			}
		}
		if expiring {
			cleared, err := a.replaceExpiredQueue(ctx, t, d, prior, market.EscrowRenewal{Consent: &signed, TradePayload: p})
			if err != nil || !cleared {
				if sponsored {
					return refuseInputs("renewal_fee_changed", escrowAwaitingArk)
				}
				return applicationResult{}, &applicationError{409, "refresh_pending", escrowAwaitingArk}
			}
		}
		d.Renewal = &signed
		if advanceFreeApproval && d.EscrowExpiresAt > 0 {
			// Let the monitor try the saved approval first. If renewal still
			// has not completed halfway through its window, keep the reminder.
			d.FollowUpAt = max(d.FollowUpAt, d.EscrowExpiresAt-int64(ark.DisputeRefreshWindow/(2*time.Second)))
		}
	case "ruling":
		if !admission.arbiter || t.State != "disputed" || d.Ruling != nil || d.Dispute == nil || len(d.Funding) > 0 || !market.RulingStatementsValid(d, p, time.Now().Unix()) {
			reject("ruling must cover the current dispute statements and frozen transcript disclosures.")
			return
		}
		if d.PriorRuling != nil {
			var prior market.TradePayload
			if json.Unmarshal([]byte(d.PriorRuling.Command.Payload), &prior) != nil || prior.Allocation == nil ||
				p.Allocation == nil || !slices.Equal(*p.Allocation, *prior.Allocation) || p.Approvers != prior.Approvers ||
				!slices.Equal(p.EvidenceIDs, prior.EvidenceIDs) {
				reject("the refreshed ruling must keep the original awards, permitted traders and evidence.")
				return
			}
		}
		proposal := d
		proposal.Outcome = "dispute"
		proposal.Allocation = p.Allocation
		proposal.Approvers = p.Approvers
		proposal.Executor = ""
		proposal.Ruling = &signed
		if market.ValidateRuling(t, proposal, a.TradeAuthority.CheckpointScript) != nil {
			reject("ruling must conserve the signed pool, bind exact percentage awards and fee, and carry the arbiter signatures.")
			return
		}
		requiredUntil = time.Now().Add(ark.DisputeRefreshWindow)
		if !observe(d.Locks) {
			return
		}
		d = proposal
		d.Payout = nil
		d.Released = nil
		d.Preparation = nil
	case "accept_ruling":
		if p.BitcoinSelection && (!a.BitcoinDisputesAcceptance || d.Ruling == nil || d.BitcoinRecoveryRuling != d.Ruling.Command.CommandId) {
			reject("Bitcoin dispute authorization is disabled.")
			return
		}
		if !p.BitcoinSelection && !observe(d.Locks) {
			return
		}
		selectRuling, err := market.SelectRulingBranch(&t, &d, signed, p)
		if err != nil {
			reject(err.Error())
			return
		}
		if selectRuling {
			// The store fences started batches and requires a durable refusal
			// before selection can replace an unused paid approval.
			if _, ok := market.CurrentEscrowRenewal(d); ok {
				d.Renewal = nil
				market.SetEscrowFollowUp(&d, d.EscrowExpiresAt)
			}
			commit = func(next *market.TradeDetails) error {
				proof, err := a.TradeAuthority.SelectRuling(ctx, t, *next, signed)
				if err == nil {
					next.RulingSelection = proof
				}
				return err
			}
		}
	case "replace_payout":
		if !market.CanReplacePayout(t, d, c.Actor) ||
			p.Generation != d.Generation || !slices.Equal(p.Locks, d.Locks) || p.Payout == nil ||
			market.ValidatePayout(t, d, *p.Payout, a.TradeAuthority.CheckpointScript, market.Person(t, d, "buyer").Key) != nil {
			reject("The buyer's payout must spend the current escrow under the original trade terms.")
			return
		}
		if !observe(d.Locks) {
			return
		}
		d.Payout = p.Payout
	case "payout":
		if !market.CanApprovePayout(t, d, c.Actor, p.Payout) {
			reject("the required participant authorization is not available.")
			return
		}
		if p.Refresh == nil || p.Refresh.FeeSats != 0 || p.Generation != d.Generation ||
			!slices.Equal(p.Locks, d.Locks) || market.ValidateDisputeRefresh(t, d, d.Locks, c.Actor, *p.Refresh) != nil {
			reject("Payment readiness requires a zero-fee renewal for both escrow outputs.")
			return
		}
		if _, err := renewalRotation(t, d, *p.Refresh); err != nil {
			reject(err.Error())
			return
		}
		d.ReadinessRenewal = &signed
		readyAt := a.now()
		requiredUntil = time.Unix(readyAt+d.SelectedPayment().Coverage()+d.Reserve, 0)
		if !observe(d.Locks) {
			return
		}
		if !p.Refresh.Queue.Covers(time.Now().Unix(), observedExpiry.Unix()) {
			reject("the signed renewal recovery period does not cover the escrow.")
			return
		}
		if err := a.TradeAuthority.ApproveObservedPayout(ctx, &t, &d, c.Actor, p.Payout, readyAt); err != nil {
			reject(err.Error())
			return
		}
		market.SetEscrowFollowUp(&d, observedExpiry.Unix())
	case "release":
		if t.State != "payment_sent" || market.Role(t, c.Actor) != "seller" {
			reject("only the seller may release after fiat notification.")
			return
		}
		if p.RenewedRelease == "" {
			if p.Payout != nil || d.Payout == nil {
				reject("The buyer's approved payout is required.")
				return
			}
			approval, err := market.ReleaseApproval(*d.Payout)
			if err != nil || approval.Operation != p.Operation || approval.PayoutDigest != p.PayoutDigest {
				reject("The release differs from the approved payout.")
				return
			}
			p.Payout = d.Payout
		} else if p.Payout == nil || p.Operation != "" || p.PayoutDigest != "" {
			reject("The renewed payout must specify one exact transaction.")
			return
		}
		if !observe(d.Locks) {
			return
		}
		approvedTrade, approvedTerms := t, d
		commit = commitSignedPayout(func() (market.Submission, error) {
			if p.RenewedRelease != "" {
				return a.TradeAuthority.ReleaseRenewed(ctx, approvedTrade, approvedTerms, signed)
			}
			return a.TradeAuthority.Release(ctx, approvedTrade, approvedTerms, *p.Payout)
		})
		d.RenewedRelease = p.RenewedRelease != ""
		d.Released, d.Payout = p.Payout, nil
		d.ReleaseConsent = &signed
		t.State = "releasing"
	case "withdraw":
		if (t.State != "listed" && t.State != "paused") || c.Actor != t.Maker || t.Taker != nil || (p.Payout == nil) == (p.Refresh == nil) {
			reject("only an unmatched maker may withdraw a listing.")
			return
		}
		if p.Refresh != nil {
			d.Outcome = "withdrawal"
			if p.Generation != d.Generation || !slices.Equal(p.Locks, d.Locks) ||
				market.ValidateDisputeRefresh(t, d, d.Locks, c.Actor, *p.Refresh) != nil {
				reject("the batch withdrawal must return the exact maker bond to its original wallet.")
				return
			}
			coins, err := a.observedFunding(ctx, t, d, d.Locks)
			if err != nil || len(coins) != 1 || !coins[0].IsRecoverable() {
				reject("the maker bond is not currently recoverable in an Ark batch.")
				return
			}
			d.ReleaseConsent = &signed
			t.State = "withdrawing"
			break
		}
		if !observe(d.Locks) {
			return
		}
		d.Outcome = "withdrawal"
		approvedTrade, approvedTerms := t, d
		commit = commitSignedPayout(func() (market.Submission, error) {
			return a.TradeAuthority.Withdraw(ctx, approvedTrade, approvedTerms, *p.Payout)
		})
		d.Released = p.Payout
		d.ReleaseConsent = &signed
		t.State = "withdrawing"
	case "cancel_early", "return_cancelled":
		if (p.Payout == nil) == (p.Refresh == nil) || p.Refresh != nil && c.Action == "cancel_early" && !p.MakerTimeout || p.Generation != d.Generation || !slices.Equal(p.Locks, d.Locks) || p.MakerTimeout && c.Action != "cancel_early" {
			reject("review this trade's exact contributions before cancelling or returning funds.")
			return
		}
		if c.Action == "cancel_early" {
			if !market.CanCancelEarly(t, d, c.Actor) || p.PreviousState != "matched" ||
				!market.CanCommitFundingClosure(t, d, c.Actor, p, time.Now().Unix()) {
				reject("early cancellation requires your confirmed deposit, no pending funding and a trade whose chat has not opened.")
				return
			}
			openCancellation(&t, &d, signed, p.MakerTimeout)
		} else {
			early := d.EarlyCancellation
			if t.State != "refunding" || d.Outcome != "early_refund" || early == nil {
				reject("this trade has no cancelled contribution to return.")
				return
			}
			leg, exists := early.Returns[c.Actor]
			// Only a confirmed sweep can retire a delegated return. The
			// maker claim stays unchanged, and the owner signs a fresh batch.
			recoverSwept := t.Taker != nil && *t.Taker == c.Actor &&
				leg.Automatic && leg.Swept && leg.Observed == "" && !leg.Batch && p.Refresh != nil
			if (exists || early.Consent.Command.Actor == c.Actor) && !recoverSwept {
				reject("resume the original exact return instead of authorizing another.")
				return
			}
		}
		if p.Refresh != nil {
			plan, err := market.EarlyReturnPlan(t, d, c.Actor)
			if err != nil || market.ValidateDisputeRefresh(t, plan, plan.Locks, c.Actor, *p.Refresh) != nil {
				reject("batch return differs from the exact independent contribution.")
				return
			}
			coins, err := a.observedFunding(ctx, t, plan, plan.Locks)
			if err != nil || !slices.ContainsFunc(coins, func(v types.Vtxo) bool { return v.IsRecoverable() }) {
				reject("the contribution is not recoverable in a batch.")
				return
			}
			d.EarlyCancellation.Returns[c.Actor] = market.EarlyReturn{Consent: signed, Batch: true}
			if p.MakerTimeout {
				commit = a.savePenalty(ctx, t)
			}
			break
		}
		plan, err := a.prepareReturn(t, &d, signed, *p.Payout, false)
		if err != nil {
			reject("early return must preserve the exact authorized inputs and allocation.")
			return
		}
		if !observe(plan.Locks) {
			return
		}
		commit = a.commitEarlyReturn(ctx, t, plan, c.Actor, *p.Payout)
	case "cancel":
		if t.State != "matched" && t.State != "funded" && t.State != "payment_sent" || p.Payout == nil || t.State != "matched" && !market.CanRestorePayment(t, d) || d.Outcome != "" || p.PreviousState != string(t.State) || len(d.Funding) > 0 {
			reject("cooperative cancellation needs a funded trade without a release.")
			return
		}
		if !observe(d.Locks) {
			return
		}
		proposal := d
		proposal.Outcome = "refund"
		var required []string
		if market.Role(t, c.Actor) == "buyer" {
			required = []string{market.Person(t, d, "buyer").Key}
		}
		if market.ValidatePayout(t, proposal, *p.Payout, a.TradeAuthority.CheckpointScript, required...) != nil {
			reject("refund must return the full principal and both bonds to their original wallets.")
			return
		}
		// Keep the exact active approval and signed previous state until the peer
		// accepts. Decline/retract can restore them under the same revision CAS.
		d.Cancellation = &signed
		d.CancellationState = p.PreviousState
		t.State = "cancelling"
	case "refund":
		if t.State != "cancelling" || d.Outcome != "" || d.Cancellation == nil || d.Cancellation.Command.Actor == c.Actor || p.Payout == nil || len(d.Funding) > 0 {
			reject("the other participant must explicitly agree to this cancellation.")
			return
		}
		d.RefundConsent = &signed
		d.Outcome = "refund"
		if market.RefundApproved(t, d, *p.Payout) != nil || market.ValidatePayout(t, d, *p.Payout, a.TradeAuthority.CheckpointScript) != nil {
			reject("refund consent changes the exact proposed principal return.")
			return
		}
		if !observe(d.Locks) {
			return
		}
		// Acceptance is irreversible through the decline/retract path. From here
		// the existing exact refund journal/barriers own execution and recovery.
		if market.ValidatePayout(t, d, *p.Payout, a.TradeAuthority.CheckpointScript, market.Person(t, d, "buyer").Key) != nil {
			reject("the exact buyer refund signature is required before accepting.")
			return
		}
		d.Payout = p.Payout
		d.Released = p.Payout
		d.Preparation = nil
		t.State = "refunding"
		approvedTrade, approvedTerms := t, d
		commit = commitSignedPayout(func() (market.Submission, error) {
			return a.TradeAuthority.Release(ctx, approvedTrade, approvedTerms, *p.Payout)
		})
	case "prepared":
		if err := market.PreparePayout(t, &d, c.Actor, p); err != nil {
			reject(err.Error())
			return
		}

	case "handoff_bitcoin":
		if !a.BitcoinDisputesAcceptance || a.Bitcoin == nil || t.State != "adjudicating" || d.Bitcoin == nil || d.Bitcoin.Handoff != "" || p.BitcoinHandoff == nil || d.Ruling == nil || d.BitcoinRecoveryRuling != d.Ruling.Command.CommandId || market.Role(t, c.Actor) != market.Executor(d) {
			reject("Bitcoin handoff requires the current designated payout approval.")
			return
		}
		if err := p.BitcoinHandoff.Validate(ctx, d.Bitcoin, a.Bitcoin.Transaction); err != nil {
			reject(err.Error())
			return
		}
		d.Bitcoin.Handoff = market.TradeDigest(c)
	case "bitcoin":
		if !a.BitcoinDisputesAcceptance || d.Bitcoin != nil || t.State != "disputed" || d.Released != nil || d.Preparation != nil || d.Payout != nil || !market.ValidKey(recoveryAccount) || market.Role(t, c.Actor) != market.Executor(d) || p.Bitcoin == nil {
			reject("Bitcoin dispute authorization is disabled or differs from its exact fee review.")
			return
		}
		value := *p.Bitcoin
		commit, e = a.TradeAuthority.PrepareBitcoinSettlement(ctx, t, d, &value)
		if e != nil {
			reject(e.Error())
			return
		}
		value.Generation = d.Generation
		value.Digest = market.TradeDigest(c)
		value.Preparation = c.CommandId
		value.Consent = &signed
		value.Observed = nil
		d.Bitcoin = &value
		t.State = "adjudicating"
	case "complete":
		if !market.ValidID(p.Generation) || !market.ValidKey(p.Operation) || c.Payload != completionPayload(p.Generation, p.Operation) {
			failure = &applicationError{400, "invalid_completion", "Completion must identify the exact trade generation and operation."}
			return
		}
		if c.ExpectedRevision != t.Revision || p.Generation != d.Generation {
			// A concurrent completion may have committed after our receipt lookup.
			if saved, err := a.Store.SavedTradeCommand(ctx, c); err != nil {
				return applicationResult{}, internalError(err)
			} else if saved != nil {
				return a.savedTradeResult(ctx, signed, *saved)
			}
			failure = &applicationError{409, "revision_changed", "Trade changed. Check the current trade before completing the saved operation."}
			return
		}
		if admission.observeOperation != "" && (admission.observeOperation != p.Operation || !canCompleteFinalization(t, d, c)) {
			reject("this payout is not ready for completion.")
			return
		}
		if a.Ark == nil && d.Outcome != "pairing" {
			reject("payout is awaiting exact output observation.")
			return
		}
		if d.Outcome == "early_refund" {
			if t.State != "refunding" || d.EarlyCancellation == nil {
				reject("early return is not pending.")
				return
			}
			leg, ok := d.EarlyCancellation.Returns[c.Actor]
			tx, err := market.ParsePSBT(leg.Payout.SignedArkTx)
			if !ok || err != nil || leg.Observed != "" || leg.Preparation == nil || p.Operation != tx.UnsignedTx.TxHash().String() {
				reject("completion refers to another early return.")
				return
			}
			observed, err := a.Ark.CompletedPayout(ctx, p.Operation, tx.UnsignedTx)
			if err != nil || !observed {
				reject("early return awaits exact Ark observation.")
				return
			}
			market.ObserveEarlyReturn(&t, &d, c.Actor, p.Operation)
			break
		}
		if d.Bitcoin != nil {
			reject("The coordinator records completion after the approved payout confirms.")
			return
		}
		if t.State == "matched" && d.Outcome == "pairing" && market.Role(t, c.Actor) != "" && d.Released != nil {
			lock, err := market.PairingLock(t, d)
			if err != nil || lock.Txid != p.Operation {
				reject("completion refers to another bond pairing.")
				return
			}
			var observed, conflict bool
			if a.Ark != nil {
				if admission.observeOperation == "" && a.Offchain != nil && t.Taker != nil && c.Actor == *t.Taker && d.FundingDeadline > 0 {
					observed, conflict, err = a.resumePairing(ctx, t, d, lock, false)
					if err != nil {
						slog.Warn("checking approved bond pairing", "error", err)
					}
				} else {
					observed, err = a.observePairing(ctx, lock)
				}
			}
			if conflict {
				// Only the taker can retire a conflicting sale and request
				// the timeout return against the original contributions.
				d.Outcome, d.Released, d.PairingConsent = "", nil, nil
				break
			}
			if err != nil || !observed {
				failure = &applicationError{409, "pairing_unobserved", "The paired deposit is awaiting exact Ark observation."}
				return
			}
			market.RecordPairing(&d, lock)
			break
		}
		next, payout, err := market.ArkPayoutCompletion(t, d, c, p.Operation)
		if err != nil {
			reject(err.Error())
			return
		}
		begin := time.Now()
		ok, err := a.Ark.CompletedPayout(ctx, p.Operation, payout)
		sdkTime += time.Since(begin)
		if err != nil || !ok {
			reject("payout is awaiting exact output observation.")
			return
		}
		t.State = next
	case "chat":
		// Admission and publication depend on the state under the trade row lock.
		if len(p.Cipher) < 80 || len(p.Cipher) > 12000 || !market.ValidKey(p.Commitment) {
			reject("chat is closed or the encrypted message is invalid.")
			return
		}
	default:
		reject("unknown command.")
		return
	}
	if c.Action != "pause" && c.Action != "resume" && c.Action != "match" {
		market.PutDetails(&t, d)
	}
	var chat *wire.SignedTradeCommand
	if c.Action == "chat" {
		chat = &signed
	}
	var out store.Result
	switch {
	case admission.writer != nil:
		out, e = a.Store.ApplyPreparation(ctx, c, t, window, admission.writer)
	case c.Action == "ruling":
		out, e = a.Store.ApplyReviewedRuling(ctx, c, t, observedExpiry, admission.reviewed)
	case c.Action == "match":
		out, e = a.Store.ApplyFundedTake(ctx, fundedTake, window)
		if e == store.ErrSaleActivated {
			// A first approval or replacement raced the funding snapshot.
			// Observe the new source once, after the transaction rolled back.
			if admission.refreshedSale {
				return applicationResult{}, &applicationError{409, "take_unobserved", "Funding changed again. Check the saved contribution."}
			}
			admission.refreshedSale = true
			return a.applyAuthenticatedTrade(ctx, signedWithRecovery(signed, privateRecovery), admission)
		}
	default:
		out, e = a.Store.ApplyTrade(ctx, c, t, chat, observedExpiry, window, commit)
	}
	if e != nil {
		failure = internalError(e)
		return
	}
	// Allow the maker to finish their own cancellation first. The periodic
	// monitor can settle the taker's independent leg if the maker goes away.
	returnDue := c.Action == "complete" && c.Actor == t.Maker && pendingAutomaticReturn(t, d)
	if out.Status == 200 && (c.Action == "pair_bond" || c.Action == "match" && fundedTake.OfflineEligible || returnDue) && a.Service != nil {
		a.wakeApprovedSpend(t.Id)
	}
	if out.Status == 200 && c.Action == "draft" && d.Rollover != nil {
		advance, cancel := context.WithTimeout(ctx, 5*time.Second)
		_ = a.advanceMakerPenalty(advance, t.Id)
		cancel()
	}
	timing := wire.ServiceTiming{"sdkMs": float64(sdkTime.Microseconds()) / 1000, "coordinatorMs": float64((time.Since(start) - sdkTime).Microseconds()) / 1000}
	result.Timing, result.Status, result.Body = timing, out.Status, out.Body
	return
}

// Commit the arbiter share with the trade transition and its exact receipt.
func commitSignedPayout(sign func() (market.Submission, error)) func(*market.TradeDetails) error {
	return func(next *market.TradeDetails) error {
		value, err := sign()
		if err == nil {
			next.Released = &value
		}
		return err
	}
}

func signedWithRecovery(signed wire.SignedTradeCommand, recovery *wire.CoordinatorRecovery) wire.SignedTradeCommand {
	signed.Recovery = recovery
	return signed
}

// A participant opens a window with an explicit New declaration or a
// verified pass. Subsequent actions prove control of that same window.
func (a *API) privateStanding(c wire.TradeCommand, envelope *market.StandingWindowEnvelope) (*market.StandingWindowProof, string) {
	if envelope == nil {
		return nil, "The private standing authorization is required."
	}
	const invalid = "The private standing authorization is invalid."
	if a.Service == nil {
		return nil, invalid
	}
	proof, err := market.OpenStandingWindowProof(*envelope, a.Service.secret, c.TradeId, c.Actor)
	if err != nil || (c.Action == "standing") != (proof.Purpose == "close") {
		return nil, invalid
	}
	// OpenStandingWindowProof has checked the purpose and credential shape.
	if p := proof.Initial; p != nil && !p.New && (a.Standing == nil || a.Standing.VerifyPass(p.Count, p.Serial, p.Signature) != nil) {
		return nil, "the presented standing pass is invalid"
	}
	return &proof, ""
}

func (a *API) tradeChatCall(ctx context.Context, session authSession, id string, all bool, after string) ([]wire.SignedTradeCommand, *applicationError) {
	t, err := a.Store.Trade(ctx, session.Actors, id, false)
	if err != nil {
		return nil, &applicationError{404, "trade_missing", "Trade not found."}
	}
	if !slices.Contains([]string{"matched", "funded", "payment_sent", "cancelling", "disputed", "adjudicating"}, string(t.State)) {
		return nil, &applicationError{409, "chat_closed", "Trade chat is closed."}
	}
	var out []wire.SignedTradeCommand
	if all && (t.State == "disputed" || t.State == "adjudicating") {
		out, err = a.Store.ChatAll(ctx, id)
	} else if after != "" {
		out, err = a.Store.ChatAfter(ctx, id, after)
	} else {
		out, err = a.Store.Chat(ctx, id)
	}
	if err != nil {
		return nil, internalError(err)
	}
	return out, nil
}

func (a *API) tradeAuthorization(session authSession, signed wire.SignedTradeCommand) (arbiter, authorized bool) {
	c := signed.Command
	arbiter = c.Action == "ruling" && a.TradeAuthority != nil && market.VerifyArbiter(signed, a.TradeAuthority.PublicKey)
	return arbiter, market.ValidateTradeCommand(c) && (arbiter || slices.Contains(session.Actors, c.Actor) && market.Verify(c.Actor, signed.Signature, market.TradeCommandBytes(c)))
}
func (a *API) savedTradeResult(ctx context.Context, signed wire.SignedTradeCommand, saved store.Result) (result applicationResult, failure *applicationError) {
	c := signed.Command
	var renewal market.TradePayload
	sponsoredRenewal := c.Action == "renew_escrow" && json.Unmarshal([]byte(c.Payload), &renewal) == nil && renewal.Refresh != nil && renewal.Refresh.FeeSats > 0
	if saved.Status == 200 && (tradeRecoveryRequired(c.Action) || sponsoredRenewal) {
		var receipt wire.Receipt
		if json.Unmarshal(saved.Body, &receipt) != nil {
			failure = internalError(errors.New("invalid saved trade receipt"))
			return
		}
		d, err := market.ReadDetails(receipt.Trade)
		if err != nil {
			failure = internalError(err)
			return
		}
		if result.Recovery, failure = a.saveRecovery(ctx, recoveryInput{signed.Recovery, c.Actor, c.TradeId, d.Generation, c.CommandId, string(c.Action), market.TradeDigest(c)}); failure != nil {
			return
		}
	}
	result.Status, result.Body = saved.Status, saved.Body
	return
}

func (a *API) commandReceiptCall(ctx context.Context, session authSession, signed wire.SignedTradeCommand) (applicationResult, *applicationError) {
	if _, ok := a.tradeAuthorization(session, signed); !ok {
		return applicationResult{}, &applicationError{403, "trade_signature", "The exact command must be authenticated."}
	}
	saved, err := a.Store.SavedTradeCommand(ctx, signed.Command)
	if err != nil {
		return applicationResult{}, internalError(err)
	}
	if saved == nil {
		return applicationResult{}, &applicationError{404, "receipt_pending", "No accepted receipt is available yet. The saved command is retained."}
	}
	return a.savedTradeResult(ctx, signed, *saved)
}

func (a *API) tradeDetailMatchReceipt(ctx context.Context, session authSession, trade wire.Trade, ids []string) *wire.Receipt {
	// Only the exact live match event selects the consent without a caller's ID list.
	if len(ids) > 4 || trade.Taker == nil || !slices.Contains(session.Actors, *trade.Taker) {
		return nil
	}
	d, err := market.ReadDetails(trade)
	if err != nil || !d.ValidFundingTerms() || d.TakerConsent == nil {
		return nil
	}
	c := d.TakerConsent.Command
	if c.Actor != *trade.Taker || c.TradeId != trade.Id || c.Action != "match" || ids != nil && !slices.Contains(ids, c.CommandId) {
		return nil
	}
	// Match admission already retained the payer's exact recovery record.
	// Read the original SQL result using the digest of the accepted consent.
	saved, err := a.Store.SavedTradeCommand(ctx, c)
	if err != nil || saved == nil || saved.Status != 200 {
		return nil
	}
	var receipt wire.Receipt
	if json.Unmarshal(saved.Body, &receipt) != nil || receipt.CommandId != c.CommandId {
		return nil
	}
	return &receipt
}
