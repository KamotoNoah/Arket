package market

import (
	"arket/server/internal/deployment"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"arket/server/internal/wire"
)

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
		t.State = "payment_sent"
	case "decline", "retract":
		if t.State != "cancelling" || d.Cancellation == nil || d.Outcome != "" || d.CancellationState != "matched" && d.Payout == nil ||
			!slices.Contains([]string{"matched", "funded", "payment_sent"}, d.CancellationState) ||
			(c.Action == "retract") != (c.Actor == d.Cancellation.Command.Actor) {
			return errors.New("only a pending request can be declined by its peer or retracted by its author.")
		}
		t.State = wire.TradeState(d.CancellationState)
		d.Cancellation = nil
		d.CancellationState = ""
	case "evidence":
		allChat := p.ChatDisclosure == "all" && slices.Equal(p.ChatIDs, d.DisputeTranscript)
		noChat := p.ChatDisclosure == "none" && len(p.ChatIDs) == 0
		if t.State != "disputed" || d.Ruling != nil || d.PriorRuling != nil || d.Dispute == nil || d.Evidence[c.Actor].Command.CommandId != "" ||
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

// ProposeContribution binds the exact contribution to the signed command and
// current trade. A publish or lock proposal is not commit-ready until the
// adapter observes those outputs and, for publication, admits standing.
func ProposeContribution(t wire.Trade, d TradeDetails, c wire.TradeCommand, p TradePayload, now int64) (wire.Trade, TradeDetails, error) {
	refuse := func(reason string) (wire.Trade, TradeDetails, error) { return t, d, errors.New(reason) }
	if DraftInactive(t, d, now) {
		return refuse("this unfunded draft expired. Create a new offer.")
	}
	if PostMatchPairing(d) && t.State == "matched" && !d.MakerBondPaired {
		return refuse("secure the maker's offer deposit before locking the remaining contribution.")
	}
	if d.Outcome != "" {
		return refuse("finish the exact in-progress settlement before funding.")
	}
	publicationFunding := c.Action == "funding" && t.State == "draft" && c.Actor == t.Maker
	switch c.Action {
	case "publish":
		if t.State != "draft" || c.Actor != t.Maker {
			return refuse("funding is not allowed at this stage.")
		}
	case "funding", "lock":
		if !publicationFunding && t.State != "matched" && !(c.Action == "funding" && t.State == "cancelling" && d.CancellationState == "matched") {
			return refuse("funding is not allowed at this stage.")
		}
	default:
		return refuse("funding is not allowed at this stage.")
	}
	want := []string{"maker_bond"}
	if c.Action != "publish" && !publicationFunding {
		if t.Taker != nil && c.Actor == *t.Taker {
			want = []string{"taker_bond"}
			if Role(t, c.Actor) == "seller" {
				want = append(want, "principal")
			}
		} else if Role(t, c.Actor) == "seller" {
			want = []string{"principal"}
		} else {
			return refuse("buyer-maker has no principal contribution.")
		}
	}
	if len(p.Locks) != len(want) {
		return refuse("contribution allocation differs.")
	}
	for i, l := range p.Locks {
		if l.Role != want[i] || slices.ContainsFunc(d.Locks, func(old Lock) bool { return old.Role == l.Role }) || i > 0 && l.Txid != p.Locks[0].Txid {
			return refuse("contribution must use the exact combined funding transaction.")
		}
		pk, err := ContractScript(t, d, l.Role)
		amount := Bond(t, l.Role)
		if l.Role == "principal" {
			amount, _ = Decimal(t.PrincipalSats)
		}
		if err != nil || l.Script != hex.EncodeToString(pk) || l.Value != amount || !ValidKey(l.Txid) {
			return refuse("funding reservation differs from its exact original owner and amount.")
		}
	}
	if c.Action == "funding" {
		if !ValidKey(p.Operation) || p.Locks[0].Txid != p.Operation {
			return refuse("funding reservation needs the exact saved operation.")
		}
		if _, exists := d.Funding[c.Actor]; exists {
			return refuse("resume the exact reserved contribution before preparing another.")
		}
		d.Funding = maps.Clone(d.Funding)
		if d.Funding == nil {
			d.Funding = map[string]Funding{}
		}
		d.Funding[c.Actor] = Funding{Operation: p.Operation, Locks: p.Locks}
		// A reserved contribution can displace an unaccepted proposal only.
		if t.State == "cancelling" {
			t.State, d.Cancellation, d.CancellationState = "matched", nil, ""
		}
		return t, d, nil
	}
	if c.Action == "lock" || len(d.Funding) > 0 {
		pending, ok := d.Funding[c.Actor]
		if !ok || pending.Operation != p.Locks[0].Txid || !slices.Equal(pending.Locks, p.Locks) {
			return refuse("funding must finish its exact saved reservation.")
		}
		if c.Action == "lock" && pending.AdmittedAt != 0 && (d.FundingDeadline == 0 || pending.AdmittedAt >= d.FundingDeadline) {
			return refuse("this contribution has no timely funding reservation.")
		}
	}
	d.Locks = append(slices.Clone(d.Locks), p.Locks...)
	d.Funding = maps.Clone(d.Funding)
	delete(d.Funding, c.Actor)
	if c.Action == "publish" {
		t.State = "listed"
	}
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
		if err != nil {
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
	return t.State == "matched" && d.Outcome == "" && d.MakerBondPaired && Role(t, actor) == "buyer" && payout != nil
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
	if d.PaymentReadyAt > 0 || d.TimingProof != nil {
		return errors.New("this trade already has its payment window.")
	}
	timing, err := a.SignTiming(ctx, t.Id, d.Generation, d.PaymentWindow(d.PaymentMethod), readyAt, d.PaymentMethod)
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
	return t.State == "matched" && d.MakerBondPaired && len(d.Locks) == 3 && d.Outcome == "" && len(d.Funding) == 0
}

// ArkPayoutCompletion derives the terminal projection of the exact authorized
// payout. The caller must independently observe the operation before using it.
// Pairing and independent returns do not use this whole-trade transition.
func ArkPayoutCompletion(t wire.Trade, d TradeDetails, c wire.TradeCommand, operation string) (wire.TradeState, error) {
	withdrawal := t.State == "withdrawing" && d.Outcome == "withdrawal" && c.Actor == t.Maker
	solo := d.Outcome == "dispute" && d.MakerBondPaired && t.State == "adjudicating" && Role(t, c.Actor) == Executor(d) && RulingConsent(t, d, Executor(d)) && !RulingUsesBitcoin(t, d)
	if !withdrawal && (t.State != "releasing" && t.State != "refunding" && !solo || d.Preparation == nil) || d.Released == nil {
		return "", errors.New("payout is not ready for completion.")
	}
	tx, err := ParsePSBT(d.Released.SignedArkTx)
	if err != nil || operation != tx.UnsignedTx.TxHash().String() {
		return "", errors.New("completion refers to another payout.")
	}
	switch {
	case withdrawal:
		return "withdrawn", nil
	case d.Outcome == "dispute":
		return "resolved", nil
	case d.Outcome == "refund":
		return "refunded", nil
	default:
		return "completed", nil
	}
}

func CanChatBeforePayment(t wire.Trade, d TradeDetails, actor string) bool {
	if t.State != "matched" || d.Taker == nil {
		return false
	}
	role := Role(t, actor)
	return role == "buyer" || role == "seller" && slices.ContainsFunc(d.Locks, func(l Lock) bool { return l.Role == "principal" })
}

// A dispute can open at the original match funding deadline, including when
// the escrow became ready early. Only the coordinator clock admits a claim.
func DisputeWindowOpen(d TradeDetails, now int64) bool {
	return d.FundingDeadline > 0 && now >= d.FundingDeadline
}

// CheckLockedTrade rechecks policy against the actual row and clock after
// receipt replay and revision checks. No observation or network I/O runs here.
func CheckLockedTrade(current, next wire.Trade, currentDetails TradeDetails, c wire.TradeCommand, chat bool, lockedAt int64) wire.Failure {
	if currentDetails.Rollover != nil && c.Action != "draft" {
		return wire.Failure{Code: "renewal_pending", Message: "The deposit renewal is awaiting Ark confirmation."}
	}

	if c.Action == "dispute" && !DisputeWindowOpen(currentDetails, lockedAt) {
		return wire.Failure{Code: "dispute_too_early", Message: "A dispute can open after the maker funding window ends."}
	} else if (c.Action == "funding" || c.Action == "publish") && DraftInactive(current, currentDetails, lockedAt) {
		return wire.Failure{Code: "draft_expired", Message: "This unfunded draft expired. Create a new offer."}
	} else if c.Action == "discard" && !CanDiscardDraft(current, currentDetails, c, commandGeneration(c)) {
		return wire.Failure{Code: "trade_state", Message: "Funding is reserved. Keep this draft and resume its exact operation."}
	} else if (c.Action == "match" || c.Action == "resume") && OfferExpired(currentDetails, lockedAt) {
		return wire.Failure{Code: "offer_expired", Message: "The public timer ended. This offer can no longer be accepted or resumed."}
	} else if (c.Action == "funding" && current.State != "draft" || c.Action == "pair_bond" && PostMatchPairing(currentDetails)) && FundingAdmissionClosed(current.Id, currentDetails, lockedAt) {
		return wire.Failure{Code: "funding_expired", Message: "The funding window ended. Continue any existing exact operation."}
	} else if (c.Action == "pause" || c.Action == "resume") && !validAvailability(current, next, currentDetails, c, lockedAt) {
		return wire.Failure{Code: "trade_state", Message: "This offer's availability changed. Check its current state before another action."}
	} else if c.Action == "cancel_early" && !CanCancelEarly(current, currentDetails, c.Actor) {
		return wire.Failure{Code: "trade_state", Message: "The trade advanced. Early cancellation is no longer available."}
	} else if RetiredTradeHeld(current) {
		return wire.Failure{Code: "bitcoin_release_selected", Message: "The original external attempt remains reserved. No replacement is authorized."}
	} else if currentDetails.Bitcoin != nil && !chat && !validBitcoinHandoff(current, next, currentDetails, c) && !validBitcoinProgress(current, next, currentDetails, c) && !(c.Action == "complete" && next.State == "resolved" && bitcoinCompletion(currentDetails, next)) {
		return wire.Failure{Code: "bitcoin_authorized", Message: "Continue the exact saved Bitcoin outcome. Existing signatures cannot be revoked."}
	} else if chat && !CanChatBeforePayment(current, currentDetails, c.Actor) && current.State != "funded" && current.State != "payment_sent" && current.State != "cancelling" {
		return wire.Failure{Code: "chat_closed", Message: "Trade chat is closed."}
	} else if chat && current.State != "matched" && (current.State != "cancelling" || currentDetails.CancellationState != "matched" || currentDetails.PaymentReadyAt != 0) &&
		(lockedAt >= currentDetails.Deadline || VerifyTiming(current.Id, currentDetails, currentDetails.Arbiter) != nil) {
		return wire.Failure{Code: "chat_closed", Message: "The chat deadline passed. You can still report, confirm or get help with payment."}
	} else if (c.Action == "paid" || c.Action == "release") && (current.TradeWindow == nil ||
		currentDetails.Window < MinWindow || int64(*current.TradeWindow) != currentDetails.Window ||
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
	return (!p.SellerDefault || CanCloseSellerDefault(current, d, actor, at)) && (!p.MakerTimeout || CanCloseMakerTimeout(current, d, actor, at))
}

// CanCommitDirectTake rechecks the direct-take terms and observed output
// expiry at the locked commit clock after the SQL winner/return fence.
func CanCommitDirectTake(currentDetails, nextDetails TradeDetails, observedExpiry time.Time, returning bool, now int64) bool {
	return !returning && nextDetails.DirectFunding != nil && currentDetails.DirectFunding != nil &&
		*nextDetails.DirectFunding == *currentDetails.DirectFunding &&
		nextDetails.TakerConsent != nil && nextDetails.AcceptedRate != nil &&
		TakeCoversMatch(nextDetails, observedExpiry.Unix(), now) &&
		VerifyRate(*nextDetails.AcceptedRate, currentDetails.Arbiter, true) == nil
}

func TakeCoversMatch(d TradeDetails, expiry, at int64) bool {
	return d.DirectFunding != nil && expiry >= at+d.DirectFunding.FundingWindow+PaymentWindowCap(d.PaymentMethod, d.PaymentWindow(d.PaymentMethod))+d.ReserveSeconds()
}

// CommitLockedTrade applies the locked-row state and details mutations after
// revision, receipt, standing and take/bitcoin SQL locks are established.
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
	if c.Action == "funding" && current.State != "draft" && currentDetails.DirectFunding != nil {
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		reservation, ok := d.Funding[c.Actor]
		if !ok {
			return wire.Failure{}, errors.New("funding transition lacks its exact reservation")
		}
		if reservation.AdmittedAt == 0 {
			reservation.AdmittedAt = lockedAt
		}
		d.Funding[c.Actor] = reservation
		PutDetails(next, d)
	}
	if c.Action == "payout" {
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		if (!next.Fixture && d.Deadline <= lockedAt) || observedExpiry.Unix() < d.Deadline+d.ReserveSeconds() {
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
			PutDetails(next, d)
		} else if c.Action == "ruling" && !slices.Equal(d.Locks, currentDetails.Locks) {
			return wire.Failure{Code: "revision_changed", Message: "Trade changed. Refresh before continuing the saved financial operation."}, nil
		}
	}
	hasSigner := len(sign) > 0 && sign[0] != nil
	if c.Action == "match" && !hasSigner {
		return wire.Failure{Code: "trade_state", Message: "The match is missing its signed funding proof."}, nil
	}
	if hasSigner {
		d, err := ReadDetails(*next)
		if err != nil {
			return wire.Failure{}, err
		}
		if err := sign[0](&d); err != nil {
			return wire.Failure{Code: "trade_state", Message: "The exact payout authorization could not be signed. Its saved consent is retained."}, nil
		}
		if c.Action == "match" && (VerifyMatch(current.Id, d, currentDetails.Arbiter) != nil ||
			d.TakerConsent == nil || d.TakerConsent.TakeObservation == nil) {
			return wire.Failure{Code: "trade_state", Message: "The match is missing its signed funding proof."}, nil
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
	if p.Rate == nil || VerifyRate(*p.Rate, arbiter, true) != nil || p.Rate.Currency != p.Currency || mfe != nil || minFiat < 1 || minFiat > fiat || minSats != p.Minimum || maxSats != p.Principal || !validCurrency || (!ValidPaymentMethods(p.PaymentMethods) || p.PaymentMethod != p.PaymentMethods[0] || p.PublicDuration < 3*3600 || p.PublicDuration > 86400 || p.PublicDuration%60 != 0) || (p.RenewFrom == "" && c.ExpectedRevision != "0" || p.RenewFrom != "" && (!ValidID(p.RenewFrom) || p.Generation == p.RenewFrom || c.ExpectedRevision == "0")) || p.Policy != PolicyID || e != nil || fe != nil || me != nil || minimum < MinPrincipal || minimum > sats || sats > 5000000 || fiat < 1 || fiat > 1000000000 || !slices.Contains([]string{"buyer", "seller"}, p.MakerRole) || !ValidID(p.Generation) || p.Person == nil || p.Person.Actor != c.Actor || !ValidPerson(*p.Person, operator) {
		return t, d, wire.Failure{Code: "trade_terms", Message: "Financial trade terms do not meet the market limits."}
	}
	t = wire.Trade{Id: c.TradeId, Revision: "1", State: "draft", MakerRole: wire.TradeMakerRole(p.MakerRole), Maker: c.Actor, PrincipalSats: p.Principal, FiatMinor: p.Fiat, FiatCurrency: p.Currency, PolicyId: PolicyID, Fixture: fixture}
	t.MinimumSats = &p.Minimum
	t.MaximumSats = &p.Principal
	t.MaximumFiatMinor = &p.Fiat
	if len(p.PaymentOptions) != len(p.PaymentMethods) || p.PaymentOptions[0].Seconds != p.Window {
		return t, d, wire.Failure{Code: "trade_window", Message: "Review each payment method and its window."}
	}
	for i, opt := range p.PaymentOptions {
		valid := opt.Method == p.PaymentMethods[i] && opt.Class == MethodSpeedClass(opt.Method)
		_, allowed := AdvertisedWindow(opt.Method, opt.Seconds)
		if opt.Method == "swift" {
			allowed = p.SWIFT != nil && p.Currency == p.SWIFT.Currency && slices.Contains(swiftProfiles, *p.SWIFT) && opt.Seconds == int64(p.SWIFT.Hours)*3600
		}
		if !valid || !allowed || ((opt.Method == "sepa" || opt.Method == "sepa-instant") && p.Currency != "EUR") {
			return t, d, wire.Failure{Code: "trade_window", Message: "Payment option differs from the advertised policy."}
		}
	}
	window := int(p.Window)
	t.TradeWindow = &window
	mf, tf, _ := Fees(sats)
	t.MakerFeeSats = strconv.FormatInt(mf, 10)
	t.TakerFeeSats = strconv.FormatInt(tf, 10)
	t.MakerBondSats = strconv.FormatInt(Deposit(sats), 10)
	t.TakerBondSats = t.MakerBondSats
	d = TradeDetails{ContractDescription: p.ContractDescription, MinimumFiat: p.MinimumFiat, Window: int64(window), Rate: *p.Rate, PaymentMethod: p.PaymentMethod, Generation: p.Generation, Maker: *p.Person, Operator: operator, Arbiter: arbiter, FeeAddress: fee, Delay: deployment.ExitDelay, Locks: []Lock{}}
	if p.SWIFT != nil && !slices.Contains(p.PaymentMethods, "swift") {
		return t, d, wire.Failure{Code: "trade_window", Message: "A SWIFT profile requires the SWIFT method."}
	}
	if p.Reserve != ConfiguredEscrowReserve() && !(p.Reserve == 0 && ConfiguredEscrowReserve() == EscrowReserve) {
		return t, d, wire.Failure{Code: "trade_window", Message: "Refresh the offer and review its updated coverage."}
	}
	d.Reserve = p.Reserve
	d.PaymentOptions = p.PaymentOptions
	d.SWIFT = p.SWIFT
	d.PaymentMethods = p.PaymentMethods
	now := time.Now().Unix()
	if p.LatestMatchAt <= now || p.LatestMatchAt > now+p.PublicDuration+1920 {
		return t, d, wire.Failure{Code: "trade_terms", Message: "Review the listing deadline and publish again."}
	}
	d.LatestMatchAt = p.LatestMatchAt
	d.PublicDuration = p.PublicDuration
	if p.DirectFunding == nil || !draftFundingWindowAllowed(p.PaymentMethods, p.DirectFunding.FundingWindow) {
		return t, d, wire.Failure{Code: "funding_window", Message: "Choose a funding window supported by all selected payment methods."}
	}
	if p.DirectFunding.AutoPairBuyer && (t.MakerRole != "buyer") {
		return t, d, wire.Failure{Code: "pairing_terms", Message: "Automatic pairing applies only to a buyer's post-match offer deposit."}
	}
	d.DirectFunding = p.DirectFunding
	d.PremiumBps = p.PremiumBps

	return t, d, wire.Failure{}
}
