package market

import (
	"arket/server/internal/deployment"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"arket/server/internal/wire"
	btcwire "github.com/btcsuite/btcd/wire"
)

// ClearCancellation restores the prior state after a decline, retraction or
// renewal. The original signed proposal remains in its command receipt.
func ClearCancellation(t *wire.Trade, d *TradeDetails) {
	t.State = wire.TradeState(d.CancellationState)
	d.Cancellation = nil
	d.CancellationState = ""
}

// ApplyRecordedCommand advances commands that require no new provider work.
// The caller authenticates the command first and commits through the store's
// revision and receipt checks. This only changes its proposed trade snapshot.
func ApplyRecordedCommand(t *wire.Trade, d *TradeDetails, signed wire.SignedTradeCommand, p TradePayload, now int64) error {
	c := signed.Command
	switch c.Action {
	case "discard":
		if !CanDiscardDraft(*t, *d, c, p.Generation) {
			return errors.New("only an unfunded draft can be deleted.")
		}
		d.DiscardedAt = now
	case "paid":
		if t.State != "funded" || Role(*t, c.Actor) != "buyer" {
			return errors.New("only the funded buyer may mark fiat sent.")
		}
		digest, err := RenewedReleaseDigest(*t, *d)
		if err != nil || p.RenewedRelease != digest {
			return errors.New("payment report differs from the agreed payout")
		}
		d.PaymentReport = &signed
		t.State = "payment_sent"
	case "decline", "retract":
		if t.State != "cancelling" || d.Cancellation == nil || d.Outcome != "" || d.CancellationState != "matched" && !CanRestorePayment(*t, *d) ||
			!slices.Contains([]string{"matched", "funded", "payment_sent"}, d.CancellationState) ||
			(c.Action == "retract") != (c.Actor == d.Cancellation.Command.Actor) {
			return errors.New("only a pending request can be declined by its peer or retracted by its author.")
		}
		ClearCancellation(t, d)
	case "evidence":
		if now >= d.StatementDeadline {
			return errors.New("the 24-hour statement window has closed.")
		}
		allChat := p.ChatDisclosure == "all" && slices.Equal(p.ChatIDs, d.DisputeTranscript)
		noChat := p.ChatDisclosure == "none" && len(p.ChatIDs) == 0
		if t.State != "disputed" || Role(*t, c.Actor) == "" || d.Ruling != nil || d.PriorRuling != nil || d.Dispute == nil || d.Evidence[c.Actor].Command.CommandId != "" ||
			p.Generation != d.Generation || p.Dispute != d.Dispute.Command.CommandId || (!allChat && !noChat) || !validEvidenceParts(p.Ciphers) {
			return errors.New("one complete statement must share either the frozen chat or no chat.")
		}
		if d.Evidence == nil {
			d.Evidence = make(map[string]wire.SignedTradeCommand)
		}
		d.Evidence[c.Actor] = signed
	default:
		return errors.New("unknown recorded command.")
	}
	return nil
}

var ErrDraftExpired = errors.New("This unfunded draft expired. Create a new offer.")

// ProposeContribution binds the publication bond to the maker's signed draft.
// Listing still requires observation of that output and admission of standing.
func ProposeContribution(t wire.Trade, d TradeDetails, c wire.TradeCommand, p TradePayload, now int64) (wire.Trade, TradeDetails, error) {
	refuse := func(reason string) (wire.Trade, TradeDetails, error) { return t, d, errors.New(reason) }
	if DraftInactive(t, d, now) {
		return t, d, ErrDraftExpired
	}
	if t.State != "draft" || c.Actor != t.Maker || (c.Action != "funding" && c.Action != "publish") ||
		d.Outcome != "" || d.MakerBondPaired || len(d.Locks) != 0 {
		return refuse("funding is not allowed at this stage.")
	}
	if len(p.Locks) != 1 || p.Locks[0].Role != "maker_bond" {
		return refuse("publication requires only the maker deposit.")
	}
	if c.Action == "funding" && p.OfflinePairing != nil {
		if d.OfflinePairing != nil || p.OfflineGrant == nil && t.MakerRole != "seller" || p.OfflinePairing.Operation != "" || d.Rollover != nil || p.Locks[0].Vout != 0 {
			return refuse("automatic pairing needs a fresh offer.")
		}
		d.OfflinePairing = p.OfflinePairing
		if t.MakerRole == "buyer" {
			// The taker needs only this scoped permit to reconstruct the
			// future deposit outpoint and sign its timeout before matching.
			d.BuyerPermit = pairingPermit(p)
			if d.BuyerPermit == "" {
				return refuse("missing automatic deposit approval.")
			}
		} else if p.OfflinePairing.Joint && p.OfflineGrant != nil && len(p.OfflineGrant.SalePublication) == 0 {
			// Publish only the permission over this deposit and its sibling
			// sale output. Later activations and shared sources stay private.
			d.SalePermit = pairingPermit(p)
			if d.SalePermit == "" {
				return refuse("missing automatic sale approval.")
			}
		}
	} else if p.OfflineGrant != nil || (p.OfflinePairing == nil) != (d.OfflinePairing == nil) ||
		p.OfflinePairing != nil && (*p.OfflinePairing != *d.OfflinePairing || len(d.Funding) != 1) {
		return refuse("automatic funding differs from the saved deposit.")
	}
	l := p.Locks[0]
	pk, err := ContractScript(t, d, l.Role)
	if err != nil || l.Script != hex.EncodeToString(pk) || l.Value <= 0 || l.Value != LockValue(t, d, l.Role) || !ValidKey(l.Txid) {
		return refuse("funding reservation differs from its exact original owner and amount.")
	}
	if c.Action == "funding" {
		if p.Operation != l.Txid {
			return refuse("funding reservation needs the exact saved operation.")
		}
		if len(d.Funding) != 0 {
			return refuse("resume the exact reserved contribution before preparing another.")
		}
		d.Funding = map[string]Funding{c.Actor: {Operation: p.Operation, Locks: p.Locks}}
		return t, d, nil
	}
	if len(d.Funding) > 0 {
		pending, ok := d.Funding[c.Actor]
		if !ok || len(d.Funding) != 1 || pending.Operation != l.Txid || !slices.Equal(pending.Locks, p.Locks) {
			return refuse("funding must finish its exact saved reservation.")
		}
	}
	d.Locks, d.Funding = p.Locks, nil
	t.State = "listed"
	return t, d, nil
}

// SelectRulingBranch proposes the exact branch. Only the locked commit may
// attach the selection proof and grant the winning trader dispatch authority.
func SelectRulingBranch(t *wire.Trade, d *TradeDetails, signed wire.SignedTradeCommand, p TradePayload) (bool, error) {
	c := signed.Command
	role := Role(*t, c.Actor)
	previous, err := PriorRulingExecutor(*t, *d)
	if err != nil || previous != "" && previous != role {
		return false, errors.New("only the previously selected trader may approve the renewed payout")
	}
	if t.State != "disputed" && t.State != "adjudicating" || d.Ruling == nil || !PermittedApprover(d.Approvers, role) ||
		p.Executor != role || p.Generation != d.Generation || p.Ruling != d.Ruling.Command.CommandId || p.RulingDigest != RulingDigest(*d.Ruling) {
		return false, errors.New("participant consent must bind the exact ruling and permitted branch.")
	}
	if d.Executor != "" {
		if VerifyRulingSelection(*t, *d) != nil {
			return false, errors.New("ruling selection is not authenticated.")
		}
		return false, nil
	}
	var ruling TradePayload
	if json.Unmarshal([]byte(d.Ruling.Command.Payload), &ruling) != nil {
		return false, errors.New("exact ruling is unavailable.")
	}
	bundle, ok := ruling.Bundles[role]
	if !ok {
		return false, errors.New("permitted ruling bundle is unavailable.")
	}
	d.Executor = role
	d.RulingConsents = map[string]wire.SignedTradeCommand{c.Actor: signed}
	if !p.BitcoinSelection {
		d.Released = &bundle
		t.State = "adjudicating"
	}
	return true, nil
}

// PreparePayout retains the exact final material for one authorized executor.
// A matching preparation may be replayed, but cannot be changed or moved
// between an independent return and the whole-trade payout.
func PreparePayout(t wire.Trade, d *TradeDetails, actor string, p TradePayload) error {
	plan := *d
	if d.Outcome == "early_refund" {
		var err error
		plan, err = EarlyReturnPlan(t, *d, actor)
		if err != nil || d.EarlyCancellation.Returns[actor].Automatic {
			return errors.New("this early return is unavailable.")
		}
	}
	if (t.State != "releasing" && t.State != "refunding" && t.State != "adjudicating") || p.Generation != d.Generation ||
		Role(t, actor) != Executor(plan) || plan.Outcome == "dispute" && (!RulingConsent(t, plan, Executor(plan)) || RulingUsesBitcoin(t, plan)) ||
		ValidatePreparation(plan, p.Preparation) != nil {
		return errors.New("payout preparation differs from the exact authorized operation.")
	}
	tx, err := ParsePSBT(plan.Released.SignedArkTx)
	if err != nil || p.Operation != tx.UnsignedTx.TxHash().String() || plan.Preparation != nil && !SamePreparation(plan.Preparation, p.Preparation) {
		return errors.New("the accepted payout preparation cannot be replaced.")
	}
	if d.Outcome == "early_refund" {
		leg := d.EarlyCancellation.Returns[actor]
		leg.Preparation = p.Preparation
		d.EarlyCancellation.Returns[actor] = leg
	} else {
		d.Preparation = p.Preparation
	}
	return nil
}

func CanApprovePayout(t wire.Trade, d TradeDetails, actor string, payout *Submission) bool {
	return FullySecuredMatch(t, d) && Role(t, actor) == "buyer" && payout != nil
}

// ApproveObservedPayout binds the buyer's payout and the one readiness clock.
// Observation (through the end of the proposed window) precedes this call.
func (a *Authority) ApproveObservedPayout(ctx context.Context, t *wire.Trade, d *TradeDetails, actor string, payout *Submission, readyAt int64) error {
	if !CanApprovePayout(*t, *d, actor, payout) {
		return errors.New("the required participant authorization is not available.")
	}
	if ValidatePayout(*t, *d, *payout, a.CheckpointScript, Person(*t, *d, "buyer").Key) != nil {
		return errors.New("payout authorization differs from the exact observed inputs and destinations.")
	}
	return a.openPayment(ctx, t, d, payout, readyAt)
}

// Both admission paths start exactly one clock. A joint match has an
// authenticated renewal, but the buyer signs the payout separately.
func (a *Authority) openPayment(ctx context.Context, t *wire.Trade, d *TradeDetails, payout *Submission, readyAt int64) error {
	if d.PaymentReadyAt > 0 || d.TimingProof != nil {
		return errors.New("this trade already has its payment window.")
	}
	timing, err := a.SignTiming(ctx, t.Id, *d, readyAt)
	if err != nil {
		return errors.New("the payment window could not be authenticated. Retry this saved operation.")
	}
	d.Payout, d.PaymentReadyAt, d.Deadline, d.TimingProof = payout, readyAt, timing.Deadline, &timing
	t.State = "funded"
	return nil
}

// NIP-44 parts compose below the signed command and transport bounds.
func validEvidenceParts(parts []string) bool {
	if len(parts) == 0 || len(parts) > 64 {
		return false
	}
	total := 0
	for _, part := range parts {
		if len(part) < 80 || len(part) > 65536 {
			return false
		}
		total += len(part)
	}
	return total <= 1572864
}

// FullySecuredMatch describes recorded funding, not independent observation,
// payout authorization or permission to send a chat command.
func FullySecuredMatch(t wire.Trade, d TradeDetails) bool {
	return t.State == "matched" && d.MakerBondPaired && escrowPair(d.Locks) && d.Outcome == "" && len(d.Funding) == 0
}

// ArkPayoutCompletion returns the terminal projection and the exact authorized
// payout. The caller must independently observe it before committing the state.
// Pairing and independent returns do not use this whole-trade transition.
func ArkPayoutCompletion(t wire.Trade, d TradeDetails, c wire.TradeCommand, operation string) (wire.TradeState, *btcwire.MsgTx, error) {
	withdrawal := t.State == "withdrawing" && d.Outcome == "withdrawal" && c.Actor == t.Maker
	solo := d.Outcome == "dispute" && d.MakerBondPaired && t.State == "adjudicating" && Role(t, c.Actor) == Executor(d) && RulingConsent(t, d, Executor(d)) && !RulingUsesBitcoin(t, d)
	if !withdrawal && (t.State != "releasing" && t.State != "refunding" && !solo || d.Preparation == nil) || d.Released == nil {
		return "", nil, errors.New("payout is not ready for completion.")
	}
	tx, err := ParsePSBT(d.Released.SignedArkTx)
	if err != nil || operation != tx.UnsignedTx.TxHash().String() {
		return "", nil, errors.New("completion refers to another payout.")
	}
	switch {
	case withdrawal:
		return "withdrawn", tx.UnsignedTx, nil
	case d.Outcome == "dispute":
		return "resolved", tx.UnsignedTx, nil
	case d.Outcome == "refund":
		return "refunded", tx.UnsignedTx, nil
	default:
		return "completed", tx.UnsignedTx, nil
	}
}

// A seller can still cancel alone and recover the principal while matched,
// even after both locks are confirmed. Only payment readiness ends that right.
// A pending cancellation preserves the preceding state's chat permissions.
func CanWriteTradeChat(t wire.Trade, d TradeDetails, actor string) bool {
	state := t.State
	if state == "cancelling" {
		state = wire.TradeState(d.CancellationState)
	}
	role := Role(t, actor)
	if state == "funded" || state == "payment_sent" {
		return role == "buyer" || role == "seller"
	}
	return state == "matched" && d.Taker != nil && role == "buyer"
}

// A seller may store ciphertext for this match without permission to publish
// it. Never turn a normal send or automatic payment instructions into a hold.
func canHoldTradeChat(t wire.Trade, d TradeDetails, actor string, now int64) bool {
	return t.State == "matched" && Role(t, actor) == "seller" && t.Taker != nil && d.Taker != nil &&
		*t.Taker == d.Taker.Actor && d.Maker.Actor == t.Maker && d.PaymentReadyAt == 0 &&
		(d.Outcome == "" || d.Outcome == "pairing") && d.EarlyCancellation == nil &&
		d.Cancellation == nil && d.Dispute == nil && !FundingAdmissionClosed(t.Id, d, now)
}

func checkChat(t wire.Trade, d TradeDetails, c wire.TradeCommand, now int64) wire.Failure {
	closed := wire.Failure{Code: "chat_closed", Message: "Trade chat is closed."}
	p, err := DecodeTradePayload(c.Payload)
	if err != nil {
		return closed
	}
	if p.HoldForPayment != "" {
		if p.HoldForPayment != d.Generation || p.FundedOnly {
			return closed
		}
		if canHoldTradeChat(t, d, c.Actor, now) {
			return wire.Failure{}
		}
		// An in-flight hold racing payment must have the same expiry as a
		// stored hold. A late retry is never a new, unrestricted send.
		if now >= d.FundingDeadline {
			return closed
		}
	}
	if !CanWriteTradeChat(t, d, c.Actor) {
		return closed
	}
	if t.State != "matched" && (t.State != "cancelling" || d.CancellationState != "matched" || d.PaymentReadyAt != 0) &&
		(now >= d.ChatDeadline() || VerifyTiming(t.Id, d, d.Arbiter) != nil) {
		return wire.Failure{Code: "chat_closed", Message: "The chat deadline passed. You can still report, confirm or get help with payment."}
	}
	if (p.FundedOnly || p.HoldForPayment != "") && (t.State != "funded" || Role(t, c.Actor) != "seller" ||
		now < d.PaymentReadyAt || now >= d.Deadline) {
		return wire.Failure{Code: "chat_closed", Message: "Payment instructions can only be sent by the seller while payment is open."}
	}
	return wire.Failure{}
}

// A dispute can open at the original match funding deadline, including when
// the escrow became ready early. Only the coordinator clock admits a claim.
func DisputeWindowOpen(d TradeDetails, now int64) bool {
	return d.FundingDeadline > 0 && now >= d.FundingDeadline
}

// CheckLockedTrade rechecks policy against the actual row and clock after
// receipt replay. Both the signed command and the proposal built from earlier
// observations must refer to the locked revision.
func CheckLockedTrade(current, next wire.Trade, currentDetails TradeDetails, c wire.TradeCommand, chat bool, lockedAt int64) wire.Failure {
	if !chat && c.Action != "draft" && (current.Revision != c.ExpectedRevision || current.Revision != next.Revision) {
		return wire.Failure{Code: "revision_changed", Message: "Trade changed. Refresh before continuing the saved financial operation."}
	}
	if currentDetails.Rollover != nil && c.Action != "draft" {
		return wire.Failure{Code: "renewal_pending", Message: "The deposit renewal is awaiting Ark confirmation."}
	}

	if c.Action == "evidence" && lockedAt >= currentDetails.StatementDeadline {
		return wire.Failure{Code: "statement_closed", Message: "The 24-hour statement window has closed."}
	}
	if c.Action == "ruling" {
		if StatementsPending(currentDetails, lockedAt) {
			return wire.Failure{Code: "statements_pending", Message: "Wait for both statements or the end of the 24-hour window."}
		}
		p, err := DecodeTradePayload(c.Payload)
		if err != nil || !RulingStatementsValid(currentDetails, p, lockedAt) {
			return wire.Failure{Code: "trade_state", Message: "Review the current dispute statements before ruling."}
		}
	}

	// At the deadline the seller's signed timeout wins over a late approval,
	// including one verified just before waiting for the trade lock.
	if current.State == "matched" && currentDetails.pairedBuyer(current) && !chat {
		if lockedAt >= currentDetails.FundingDeadline {
			p, err := DecodeTradePayload(c.Payload)
			if c.Action != "cancel_early" || err != nil || !p.MakerTimeout {
				return wire.Failure{Code: "funding_expired", Message: "The buyer approval window ended. Check the deposit return."}
			}
		} else if c.Action == "cancel" {
			// Propose/retract would invalidate the signed timeout revision.
			return wire.Failure{Code: "trade_state", Message: "Use early cancellation before payment opens."}
		}
	}
	if c.Action == "dispute" && !DisputeWindowOpen(currentDetails, lockedAt) {
		return wire.Failure{Code: "dispute_too_early", Message: "A dispute can open after the maker funding window ends."}
	} else if (c.Action == "funding" || c.Action == "publish") && DraftInactive(current, currentDetails, lockedAt) {
		return wire.Failure{Code: "draft_expired", Message: ErrDraftExpired.Error()}
	} else if c.Action == "discard" && !CanDiscardDraft(current, currentDetails, c, commandGeneration(c)) {
		return wire.Failure{Code: "trade_state", Message: "Funding is reserved. Keep this draft and resume its exact operation."}
	} else if c.Action == "resume" && OfferExpired(currentDetails, lockedAt) {
		return wire.Failure{Code: "offer_expired", Message: "The public timer ended. This offer can no longer be accepted or resumed."}
	} else if (c.Action == "funding" || c.Action == "publish") && current.State != "draft" {
		return wire.Failure{Code: "trade_state", Message: "Only a draft offer can reserve its publication deposit."}
	} else if c.Action == "pair_bond" && FundingAdmissionClosed(current.Id, currentDetails, lockedAt) {
		return wire.Failure{Code: "funding_expired", Message: "The funding window ended. Continue any existing exact operation."}
	} else if (c.Action == "pause" || c.Action == "resume") && !validAvailability(current, next, currentDetails, c, lockedAt) {
		return wire.Failure{Code: "trade_state", Message: "This offer's availability changed. Check its current state before another action."}
	} else if c.Action == "cancel_early" && !CanCancelEarly(current, currentDetails, c.Actor) {
		return wire.Failure{Code: "trade_state", Message: "The trade advanced. Early cancellation is no longer available."}
	} else if currentDetails.Bitcoin != nil && !chat && !validBitcoinHandoff(current, next, currentDetails, c) && !validBitcoinProgress(current, next, currentDetails, c) && !(c.Action == "complete" && next.State == "resolved" && bitcoinCompletion(currentDetails, next)) {
		return wire.Failure{Code: "bitcoin_authorized", Message: "Continue the exact saved Bitcoin outcome. Existing signatures cannot be revoked."}
	} else if chat {
		return checkChat(current, currentDetails, c, lockedAt)
	} else if (c.Action == "paid" || c.Action == "release") && (!currentDetails.matchesOfferWindow(current.TradeWindow) ||
		VerifyMatch(current.Id, currentDetails, currentDetails.Arbiter) != nil ||
		VerifyTiming(current.Id, currentDetails, currentDetails.Arbiter) != nil) {
		// The exact signed terms and the one authenticated readiness proof
		// are rechecked at the commit boundary, after the exact-retry replay
		// and under the row lock. A funded trade whose proof is missing or
		// invalid is invalid state, never an exemption — but the agreed
		// time having passed is NOT a rejection: expiry proves neither
		// payment nor nonpayment, so reporting a payment already sent and
		// releasing after verifying receipt stay available under every
		// other state, signature and conflict check.
		return wire.Failure{Code: "timing_invalid", Message: "This trade's payment window is not authenticated. Keep its records and check the signed terms."}
	}
	return wire.Failure{}
}

// CanCommitFundingClosure checks the exact closure branch at the locked clock.
func CanCommitFundingClosure(current wire.Trade, d TradeDetails, actor string, p TradePayload, at int64) bool {
	return !p.MakerTimeout || CanCloseMakerTimeout(current, d, actor, at)
}

// CommitLockedTrade applies the locked-row state and details mutations after
// revision, receipt, standing and Bitcoin SQL locks are established. Matches
// require the separate FundedTake decision, never a generic payout signer.
func CommitLockedTrade(
	current wire.Trade,
	currentDetails TradeDetails,
	c wire.TradeCommand,
	next *wire.Trade,
	observedExpiry time.Time,
	frozenChat []wire.SignedTradeCommand,
	lockedAt int64,
	sign ...func(*TradeDetails) error,
) (wire.Failure, error) {
	if c.Action == "payout" {
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		if (!next.Fixture && d.Deadline <= lockedAt) || observedExpiry.Unix() < max(d.Deadline, d.ChatDeadline())+d.Reserve {
			return wire.Failure{Code: "trade_window", Message: "The locked funds do not cover the full payment window."}, nil
		}
	}
	if c.Action == "publish" {
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		d.PublicUntil = PublicationDeadline(d, lockedAt, observedExpiry.Unix())
		if d.PublicUntil == 0 {
			next.State = "paused"
		}
		PutDetails(next, d)
	}
	if c.Action == "dispute" {
		ids := make([]string, len(frozenChat))
		for i, message := range frozenChat {
			ids[i] = message.Command.CommandId
		}
		digest, err := DisputeTranscriptDigest(frozenChat)
		if err != nil {
			return wire.Failure{}, err
		}
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		// Stamp only the first opening under the same lock that freezes chat.
		// Escrow renewal, review and exact receipt retries never restart it.
		if currentDetails.Dispute != nil {
			return wire.Failure{Code: "trade_state", Message: "This dispute is already open."}, nil
		}
		d.StatementDeadline = lockedAt + 24*60*60
		d.DisputeTranscript = ids
		d.DisputeTranscriptDigest = digest
		PutDetails(next, d)
	}
	if currentDetails.RefreshProof != nil {
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		if c.Action == "evidence" && d.RefreshProof == nil {
			d.Locks = currentDetails.Locks
			d.RefreshProof = currentDetails.RefreshProof
			d.DisputeRotations = currentDetails.DisputeRotations
			PutDetails(next, d)
		} else if c.Action == "ruling" && !slices.Equal(d.Locks, currentDetails.Locks) {
			return wire.Failure{Code: "revision_changed", Message: "Trade changed. Refresh before continuing the saved financial operation."}, nil
		}
	}
	if c.Action == "match" {
		return wire.Failure{Code: "trade_state", Message: "The match is missing its signed funding proof."}, nil
	}
	if len(sign) > 0 && sign[0] != nil {
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		if err := sign[0](&d); err != nil {
			return wire.Failure{Code: "trade_state", Message: "The exact payout authorization could not be signed. Its saved consent is retained."}, nil
		}
		PutDetails(next, d)
	}
	return wire.Failure{}, nil
}

func commandGeneration(c wire.TradeCommand) string {
	var payload struct {
		Generation string `json:"generation"`
	}
	if json.Unmarshal([]byte(c.Payload), &payload) != nil {
		return ""
	}
	return payload.Generation
}

func validAvailability(current, next wire.Trade, details TradeDetails, c wire.TradeCommand, at int64) bool {
	state, ok := OfferAvailability(current, details, c, commandGeneration(c), at)
	return ok && next.State == state && current.Maker == next.Maker && next.Taker == nil &&
		current.PrincipalSats == next.PrincipalSats && current.FiatMinor == next.FiatMinor &&
		current.Details != nil && next.Details != nil && *current.Details == *next.Details
}

// Share the writer dispatch's input locks and immutable exclusion table. The
// fence and the SDK arbiter shares commit together with the command receipt.
func bitcoinCompletion(current TradeDetails, next wire.Trade) bool {
	d, err := ReadDetails(next)
	if err != nil || d.Bitcoin == nil || current.Bitcoin == nil || len(d.Bitcoin.Observed) != 2 {
		return false
	}
	original, proposed := *current.Bitcoin, *d.Bitcoin
	original.Observed = nil
	proposed.Observed = nil
	a, _ := json.Marshal(original)
	b, _ := json.Marshal(proposed)
	return string(a) == string(b)
}

// ProposeDraft validates the maker's exact terms without changing the row,
// consuming standing, or moving funds. SQL stamps the draft lifetime.
func ProposeDraft(c wire.TradeCommand, p TradePayload, operator, arbiter, fee string, fixture bool) (t wire.Trade, d TradeDetails, refusal wire.Failure) {

	if strings.ContainsAny(p.ContractDescription, "\x00\r") ||
		strings.Trim(p.ContractDescription, " \t\n") != p.ContractDescription ||
		utf8.RuneCountInString(p.ContractDescription) > 1000 {
		return t, d, wire.Failure{Code: "trade_terms", Message: "Enter a contract description of up to 1,000 characters."}
	}
	sats, e := Decimal(p.Principal)
	fiat, fe := Decimal(p.Fiat)
	minimum, me := Decimal(p.Minimum)
	minFiat, mfe := Decimal(p.MinimumFiat)
	minSats, maxSats := "", ""
	if p.Rate != nil {
		minSats, _ = SatsForFiat(p.MinimumFiat, *p.Rate, p.PremiumBps)
		maxSats, _ = SatsForFiat(p.Fiat, *p.Rate, p.PremiumBps)
	}
	_, validCurrency := CurrencyDecimals(p.Currency)
	if !sameEconomics(p.Economics, AdvertisedEconomics()) {
		return t, d, wire.Failure{Code: "trade_terms", Message: "The trade limits or fees changed. Reopen the offer and review its terms."}
	}
	if p.Rate == nil || VerifyRate(*p.Rate, arbiter, true) != nil || p.Rate.Currency != p.Currency ||
		mfe != nil || minFiat < 1 || minFiat > fiat || minSats != p.Minimum || maxSats != p.Principal ||
		!validCurrency || !withinOfferLimits(p, fiat) ||
		(p.RenewFrom == "" && c.ExpectedRevision != "0" || p.RenewFrom != "" && (!ValidID(p.RenewFrom) || p.Generation == p.RenewFrom || c.ExpectedRevision == "0")) ||
		p.Policy != PolicyID || e != nil || fe != nil || me != nil || minimum < activeEconomics.MinSats || minimum > sats || sats > activeEconomics.MaxSats ||
		!slices.Contains([]string{"buyer", "seller"}, p.MakerRole) || !ValidID(p.Generation) || p.Person == nil || p.Person.Actor != c.Actor || !ValidPerson(*p.Person, operator) {
		return t, d, wire.Failure{Code: "trade_terms", Message: "Financial trade terms do not meet the market limits."}
	}
	t = wire.Trade{Id: c.TradeId, Revision: "1", State: "draft", MakerRole: wire.TradeMakerRole(p.MakerRole), Maker: c.Actor, PrincipalSats: p.Principal, FiatMinor: p.Fiat, FiatCurrency: p.Currency, PolicyId: PolicyID, Fixture: fixture}
	t.Economics = AdvertisedEconomics()
	t.MinimumSats = &p.Minimum
	t.MaximumSats = &p.Principal
	t.MaximumFiatMinor = &p.Fiat
	for _, opt := range p.PaymentOptions {
		if !draftOptionAllowed(opt, p.Currency, p.SWIFT) {
			return t, d, wire.Failure{Code: "trade_window", Message: "Payment option differs from the advertised policy."}
		}
	}
	window := int(p.PaymentOptions[0].Seconds)
	t.TradeWindow = &window
	mf, tf, _ := Fees(sats)
	t.MakerFeeSats = strconv.FormatInt(mf, 10)
	t.TakerFeeSats = strconv.FormatInt(tf, 10)
	t.MakerBondSats = strconv.FormatInt(Bond(t, "maker_bond"), 10)
	t.TakerBondSats = t.MakerBondSats
	d = TradeDetails{ContractDescription: p.ContractDescription, MinimumFiat: p.MinimumFiat, Rate: *p.Rate, PaymentMethod: p.PaymentOptions[0].Method, Generation: p.Generation, Maker: *p.Person, Operator: operator, Arbiter: arbiter, FeeAddress: fee, Delay: deployment.ExitDelay, Locks: []Lock{}}
	if p.SWIFT != nil && !slices.ContainsFunc(p.PaymentOptions, func(opt PaymentOption) bool { return opt.Method == "swift" }) {
		return t, d, wire.Failure{Code: "trade_window", Message: "A SWIFT profile requires the SWIFT method."}
	}
	if p.Reserve != ConfiguredEscrowReserve() {
		return t, d, wire.Failure{Code: "trade_window", Message: "Refresh the offer and review its updated coverage."}
	}
	d.Reserve = p.Reserve
	d.PaymentOptions = p.PaymentOptions
	d.SWIFT = p.SWIFT
	now := time.Now().Unix()
	if p.LatestMatchAt <= now || p.LatestMatchAt > now+p.PublicDuration+offerLimits.DraftLifetime+120 {
		return t, d, wire.Failure{Code: "trade_terms", Message: "Review the listing deadline and publish again."}
	}
	d.LatestMatchAt = p.LatestMatchAt
	d.PublicDuration = p.PublicDuration
	if p.DirectFunding == nil || !draftFundingWindowAllowed(p.PaymentOptions, p.DirectFunding.FundingWindow) {
		return t, d, wire.Failure{Code: "funding_window", Message: "Choose a funding window supported by all selected payment methods."}
	}
	if !validPairingTerms(p) {
		return t, d, wire.Failure{Code: "pairing_terms", Message: "Review the automatic funding limit for this offer."}
	}
	d.DirectFunding = *p.DirectFunding
	d.PremiumBps = p.PremiumBps

	return t, d, wire.Failure{}
}

// The seller's authority applies to a single fiat amount and cannot grow
// with a later exchange rate. A larger sale needs a fresh wallet approval.
func validPairingTerms(p TradePayload) bool {
	f := p.DirectFunding
	if f.AutoPairBuyer {
		return p.MakerRole == "buyer" && f.AutoPairSellerMaxSats == ""
	}
	if f.ReadyOnJoint {
		return p.MakerRole == "seller" && f.AutoPairSellerMaxSats == "" && p.RenewFrom == "" &&
			p.MinimumFiat == p.Fiat && p.Minimum == p.Principal
	}
	return f.AutoPairSellerMaxSats == "" ||
		p.MakerRole == "seller" && p.RenewFrom == "" && p.MinimumFiat == p.Fiat && p.Minimum == p.Principal && f.AutoPairSellerMaxSats == p.Principal
}
