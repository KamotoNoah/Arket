package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	btcwire "github.com/btcsuite/btcd/wire"
)

// takeContribution reconstructs the candidate's scripts from the offer and
// signed review. The candidate is a spend-validation view, never a public match.
func takeContribution(offer wire.Trade, signed wire.SignedTradeCommand) (wire.Trade, TradeDetails, TradePayload, error) {
	candidate, d, p, err := TakeCandidate(offer, signed)
	if err != nil || p.Payout == nil || p.Take == nil || !ValidKey(p.Take.AccountBinding) ||
		p.Take.Rail != "ark" || p.Take.ReturnAddress != p.Person.Address ||
		string(p.Take.Role) != Role(candidate, signed.Command.Actor) || !ValidKey(p.Operation) {
		return candidate, d, p, errors.New("invalid signed take contribution")
	}
	d.Locks = p.Locks
	targets, err := takeContributionTargets(candidate, d)
	if err != nil || len(d.Locks) != len(targets) {
		return offer, d, p, errors.New("take contribution count differs")
	}
	for i, target := range targets {
		lock := d.Locks[i]
		if lock.Role != target.Role || lock.Txid != p.Operation || lock.Vout != uint32(i) ||
			lock.Value != target.Value || lock.Script != target.Script {
			return offer, d, p, errors.New("take contribution outpoint, value or script differs")
		}
	}
	return candidate, d, p, nil
}

// These targets depend on the signed candidate, not on an Ark transaction
// ID. A Bitcoin batch can use the same targets when its outputs are observed.
func takeContributionTargets(candidate wire.Trade, d TradeDetails) ([]Lock, error) {
	value := LockValue(candidate, d, "taker_bond")
	pk, err := ContractScript(candidate, d, "taker_bond")
	if err != nil || value <= 0 {
		return nil, errors.New("take contribution target is unavailable")
	}
	return []Lock{{Role: "taker_bond", Value: value, Script: hex.EncodeToString(pk)}}, nil
}

func TakeCandidate(offer wire.Trade, signed wire.SignedTradeCommand) (wire.Trade, TradeDetails, TradePayload, error) {
	d, err := ReadDetails(offer)
	c := signed.Command
	p, payloadErr := DecodeTradePayload(c.Payload)
	if err != nil || payloadErr != nil || !ValidateTradeCommand(c) || !Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) ||
		c.Action != "match" || c.TradeId != offer.Id || c.Actor == offer.Maker ||
		p.Generation != d.Generation ||
		p.Person == nil || p.Person.Actor != c.Actor || !ValidPerson(*p.Person, d.Operator) ||
		p.Person.Key == d.Maker.Key || p.Person.Key == d.Arbiter || p.Person.Key == d.Operator ||
		p.Rate == nil || p.Rate.Currency != offer.FiatCurrency || VerifyRate(*p.Rate, d.Arbiter, false) != nil ||
		p.Policy != offer.PolicyId || !sameEconomics(p.Economics, offer.Economics) || p.Currency != offer.FiatCurrency ||
		d.DirectFunding == nil || p.DirectFunding == nil || *d.DirectFunding != *p.DirectFunding ||
		!ValidFundingWindow(d.DirectFunding.FundingWindow) ||
		p.Window != d.Window || p.PremiumBps != d.PremiumBps || p.PublicDuration != d.PublicDuration ||
		p.LatestMatchAt != d.LatestMatchAt || p.Reserve != d.Reserve || !slices.Equal(p.PaymentOptions, d.PaymentOptions) || !equalSWIFT(p.SWIFT, d.SWIFT) || !slices.Equal(p.PaymentMethods, d.PaymentMethods) || !slices.Contains(d.PaymentMethods, p.PaymentMethod) {
		return offer, d, p, errors.New("invalid signed take contribution")
	}
	// The taker signs the maker's draft signature when instructions are present.
	// That signature commits to the exact description, trade and generation.
	expectedAcceptance := ""
	if d.ContractDescription != "" {
		expectedAcceptance = d.MakerConsent.Signature
		if expectedAcceptance == "" {
			return offer, d, p, errors.New("maker instructions are missing signed consent")
		}
	}
	if p.AcceptedDescription != expectedAcceptance {
		return offer, d, p, errors.New("the taker must accept the maker instructions")
	}
	d.AcceptedRate, d.PaymentMethod = p.Rate, p.PaymentMethod
	PutDetails(&offer, d)
	candidate, err := SelectAmount(offer, p.Fiat)
	if err != nil || candidate.PrincipalSats != p.Principal {
		return offer, d, p, errors.New("take contribution price differs")
	}
	candidate.Taker, d.Taker = &c.Actor, p.Person
	return candidate, d, p, nil
}

func TakeAccountBinding(account, tradeID, generation string) string {
	body, _ := json.Marshal([]string{"arket.take-account.v1", account, tradeID, generation})
	digest := sha256.Sum256(body)
	return hex.EncodeToString(digest[:])
}

func takeObservationDigest(c wire.TradeCommand, proof wire.TakeObservation) [32]byte {
	// The command digest already commits to the network, coordinator,
	// generation, listing revision, payer account/role and exact outpoints.
	body, _ := json.Marshal([]string{"arket.take-observation.v1", TradeDigest(c),
		strconv.FormatInt(proof.ObservedAt, 10), strconv.FormatInt(proof.UsableUntil, 10)})
	return sha256.Sum256(body)
}

func (a *Authority) signTakeObservation(ctx context.Context, c wire.TradeCommand, observedAt, usableUntil int64) (wire.TakeObservation, error) {
	proof := wire.TakeObservation{ObservedAt: observedAt, UsableUntil: usableUntil}
	digest := takeObservationDigest(c, proof)
	var err error
	proof.Signature, err = a.Identity.SignMessage(ctx, digest[:])
	return proof, err
}

// ValidateTakeReturn accepts only a full return to this candidate's original
// payer, on the payer + arbiter + Ark signer leaf. The signed review carries
// the complete payer-side return before its funding is disclosed.
func (a *Authority) ValidateTakeReturn(offer wire.Trade, signed wire.SignedTradeCommand) (wire.Trade, TradeDetails, TradePayload, error) {
	t, d, p, err := takeContribution(offer, signed)
	if err != nil || d.Arbiter != a.PublicKey {
		return t, d, p, errors.New("take return has no authenticated contribution")
	}
	outputs, err := takeReturnOutputs(t, d)
	if err != nil {
		return t, d, p, err
	}
	executor := Role(t, signed.Command.Actor)
	// The public trade may already hold the winner's paired escrow. Verify
	// this payer's separate return without changing the terms used to match.
	spend := d
	spend.Outcome = "take_return"
	err = validatePayout(t, spend, *p.Payout, a.CheckpointScript, outputs, executor, spend.Taker.Key)
	return t, d, p, err
}

func takeReturnOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	targets, err := takeContributionTargets(t, d)
	if err != nil || d.Taker == nil || len(d.Locks) != 1 || !ValidKey(d.Locks[0].Txid) || d.Locks[0].Vout != 0 ||
		d.Locks[0].Role != targets[0].Role || d.Locks[0].Script != targets[0].Script || d.Locks[0].Value != targets[0].Value {
		return nil, errors.New("take return requires the exact contribution")
	}
	pk, err := AddressScript(d.Taker.Address, d.Operator)
	if err != nil {
		return nil, err
	}
	return []*btcwire.TxOut{btcwire.NewTxOut(d.Locks[0].Value, pk)}, nil
}

// TakeReview pairs the validated candidate and its selected terms with the
// coordinator's active signer. The offer retains its original signer, even
// when a saved contribution must be returned after a rotation.
type TakeReview struct {
	Candidate    wire.Trade
	Terms        TradeDetails
	ActiveSigner string
}

type TakeEligibility uint8

const (
	TakeUncertain TakeEligibility = iota
	TakeEligible
	TakeExpired
	TakeRetiredSigner
	TakeDust
)

// Eligibility is shared by preparation, match and return. Neither a missing
// generation nor an unknown signer transition proves that a take lost.
// Ark observation and the operation's winner/return fence are separate proofs.
func (r TakeReview) Eligibility(current wire.Trade, d TradeDetails, expectedRevision string, at time.Time) TakeEligibility {
	revision, revErr := Decimal(current.Revision)
	expected, expectedErr := Decimal(expectedRevision)
	if revErr != nil || expectedErr != nil || revision < expected ||
		current.Id != r.Candidate.Id || d.Generation == "" || d.Generation != r.Terms.Generation ||
		d.Operator == "" || d.Operator != r.Terms.Operator || d.Arbiter != r.Terms.Arbiter ||
		d.LatestMatchAt != r.Terms.LatestMatchAt ||
		d.DirectFunding == nil || r.Terms.DirectFunding == nil || *d.DirectFunding != *r.Terms.DirectFunding ||
		r.Terms.AcceptedRate == nil {
		return TakeUncertain
	}
	if d.Operator != r.ActiveSigner {
		if !deployment.SignerSuccessor(d.Operator, r.ActiveSigner) {
			return TakeUncertain
		}
		return TakeRetiredSigner
	}
	if revision != expected || current.State != "listed" || current.Taker != nil ||
		OfferExpired(d, at.Unix()) || at.Unix() > d.LatestMatchAt || verifyRateAt(*r.Terms.AcceptedRate, d.Arbiter, true, at) != nil {
		return TakeExpired
	}
	if _, err := SettlementAmounts(r.Candidate); err != nil {
		return TakeDust
	}
	return TakeEligible
}

func (d TradeDetails) TakeCoverageUntil(at int64) int64 {
	return at + d.DirectFunding.FundingWindow + d.CoverageWindow(d.PaymentMethod) + d.ReserveSeconds()
}

func TakeCoversMatch(d TradeDetails, expiry, at int64) bool {
	return d.DirectFunding != nil && expiry >= d.TakeCoverageUntil(at)
}

// A swept output cannot cover a match. A missing observation cannot justify
// either a match or a return, even if the listing has already closed.
type takeFunding struct {
	expiry time.Time
	swept  bool
}

func (r TakeReview) fundedEligibility(current wire.Trade, d TradeDetails, expectedRevision string, funding takeFunding, at time.Time) TakeEligibility {
	if !funding.swept && funding.expiry.IsZero() {
		return TakeUncertain
	}
	decision := r.Eligibility(current, d, expectedRevision, at)
	if decision == TakeEligible && (funding.swept || !TakeCoversMatch(r.Terms, funding.expiry.Unix(), at.Unix())) {
		return TakeExpired
	}
	return decision
}

// CanCommit rechecks eligibility and both observed output lifetimes once
// the listing and the contribution's unique operation are locked.
func (r TakeReview) CanCommit(current wire.Trade, d TradeDetails, observedExpiry time.Time, claimed bool, at time.Time) bool {
	return !claimed && r.Terms.TakerConsent != nil &&
		r.fundedEligibility(current, d, r.Terms.TakerConsent.Command.ExpectedRevision, takeFunding{expiry: observedExpiry}, at) == TakeEligible
}

// FundedTake retains the validated consent and the two lifetimes from one
// Ark snapshot. The take observation attests only to the taker's output.
type FundedTake struct {
	Review                   TakeReview
	Consent                  wire.SignedTradeCommand
	Authority                *Authority
	ObservedAt               time.Time
	MakerExpiry, TakerExpiry time.Time
	FixtureOnlyClockOffset   int64
}

// Commit uses one instant after the listing, operation and standing locks.
// Only the funding clock starts here. Payment readiness requires a payout.
func (f FundedTake) Commit(ctx context.Context, current wire.Trade, listed TradeDetails, claimed bool, standing int, at time.Time) (wire.Trade, wire.Failure) {
	r := f.Review
	next, consent := r.Candidate, f.Consent
	c := consent.Command
	invalid := wire.Failure{Code: "trade_state", Message: "The match is missing its signed funding proof."}
	if f.Authority == nil || f.Authority.PublicKey != listed.Arbiter || c.Action != "match" || c.TradeId != current.Id ||
		next.Taker == nil || *next.Taker != c.Actor || r.Terms.Window < MinWindow || next.TradeWindow == nil || int64(*next.TradeWindow) != r.Terms.Window {
		return current, invalid
	}
	expiry := f.MakerExpiry
	if f.TakerExpiry.Before(expiry) {
		expiry = f.TakerExpiry
	}
	consent.Recovery = nil
	r.Terms.TakerConsent = &consent
	// The proofs carry wall time. A backwards clock step during a wait must
	// not produce a signed observation later than the match.
	if f.ObservedAt.IsZero() || f.ObservedAt.Round(0).After(at) || !r.CanCommit(current, listed, expiry, claimed, at) {
		return current, wire.Failure{Code: "take_expired", Message: "The funded take no longer covers the exact review. Keep its recovery record."}
	}

	d := r.Terms
	observedAt := f.ObservedAt.Unix()
	d.MatchedAt = at.Unix()
	if current.Fixture && f.FixtureOnlyClockOffset != 0 {
		// Local timeout scenarios backdate both proofs. The signed rate and
		// listing still have to qualify at the real admission instant above.
		observedAt += f.FixtureOnlyClockOffset
		d.MatchedAt += f.FixtureOnlyClockOffset
		if OfferExpired(listed, d.MatchedAt) || d.MatchedAt > d.LatestMatchAt || !TakeCoversMatch(d, expiry.Unix(), d.MatchedAt) {
			return current, invalid
		}
	}
	d.FundingDeadline = d.MatchedAt + d.DirectFunding.FundingWindow
	d.Locks = append(slices.Clone(listed.Locks), d.Locks...)
	d.TakerStanding = StandingTier(standing)
	observation, err := f.Authority.signTakeObservation(ctx, c, observedAt, f.TakerExpiry.Unix())
	if err != nil {
		return current, invalid
	}
	consent.TakeObservation = &observation
	proof, err := f.Authority.SignMatch(ctx, current.Id, d)
	d.MatchProof = &proof
	if err != nil || VerifyMatch(current.Id, d, listed.Arbiter) != nil {
		return current, invalid
	}
	next.State = "matched"
	PutDetails(&next, d)
	return next, wire.Failure{}
}

// The caller serializes this decision with match and observes the outputs
// first. A different winner must have an authenticated match.
func (r TakeReview) losingTake(current wire.Trade, d TradeDetails, signed wire.SignedTradeCommand, p TradePayload, funding takeFunding, now time.Time) bool {
	switch r.fundedEligibility(current, d, signed.Command.ExpectedRevision, funding, now) {
	case TakeExpired, TakeRetiredSigner, TakeDust:
	default:
		return false
	}
	if current.Taker != nil {
		var accepted TradePayload
		if d.TakerConsent == nil || d.TakerConsent.Command.Actor != *current.Taker ||
			VerifyMatch(current.Id, d, d.Arbiter) != nil ||
			json.Unmarshal([]byte(d.TakerConsent.Command.Payload), &accepted) != nil ||
			accepted.Take == nil || accepted.Operation == p.Operation {
			return false
		}
	}
	return true
}

func (a *Authority) ValidateSweptTakeReturn(current wire.Trade, signed wire.SignedTradeCommand, activeSigner string, refresh DisputeRefresh, now time.Time) error {
	actual, err := ReadDetails(current)
	if err != nil {
		return err
	}
	candidate, d, p, err := a.ValidateTakeReturn(current, signed)
	review := TakeReview{Candidate: candidate, Terms: d, ActiveSigner: activeSigner}
	if err != nil || !review.losingTake(current, actual, signed, p, takeFunding{swept: true}, now) {
		return errors.New("take cannot be returned")
	}
	d.Outcome = "take_return"
	return ValidateDisputeRefresh(candidate, d, d.Locks, signed.Command.Actor, refresh)
}

func (a *Authority) SignLosingTakeReturn(ctx context.Context, current wire.Trade, signed wire.SignedTradeCommand, activeSigner string, observedExpiry, now time.Time) (Submission, error) {
	actual, err := ReadDetails(current)
	if err != nil {
		return Submission{}, err
	}
	candidate, terms, p, err := a.ValidateTakeReturn(current, signed)
	if err != nil {
		return Submission{}, err
	}
	review := TakeReview{Candidate: candidate, Terms: terms, ActiveSigner: activeSigner}
	if observedExpiry.Before(now.Add(30*time.Second)) || !review.losingTake(current, actual, signed, p, takeFunding{expiry: observedExpiry}, now) {
		return Submission{}, errors.New("only a losing take may use this return authorization")
	}
	return a.signPayout(ctx, *p.Payout)
}
