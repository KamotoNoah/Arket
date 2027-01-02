package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	btcwire "github.com/btcsuite/btcd/wire"
)

// The taker contributes one bond output. A seller includes the principal
// in that same output. The script and value are independent of the outpoint.
func takeContributionTarget(candidate wire.Trade, d TradeDetails) (Lock, error) {
	value := LockValue(candidate, d, "taker_bond")
	pk, err := ContractScript(candidate, d, "taker_bond")
	if err != nil || value <= 0 {
		return Lock{}, errors.New("take contribution target is unavailable")
	}
	return Lock{Role: "taker_bond", Value: value, Script: hex.EncodeToString(pk)}, nil
}

func takeCandidate(offer wire.Trade, signed wire.SignedTradeCommand) (wire.Trade, TradeDetails, TradePayload, error) {
	d, err := ReadDetails(offer)
	c := signed.Command
	p, payloadErr := DecodeTradePayload(c.Payload)
	if err != nil || payloadErr != nil || !ValidateTradeCommand(c) || !Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) ||
		c.Action != "match" || c.TradeId != offer.Id || c.Actor == offer.Maker ||
		p.Generation != d.Generation ||
		p.Person == nil || p.Person.Actor != c.Actor || !ValidPerson(*p.Person, d.Operator) ||
		strings.EqualFold(p.Person.Key, d.Maker.Key) || strings.EqualFold(p.Person.Key, d.Arbiter) || strings.EqualFold(p.Person.Key, d.Operator) ||
		p.Rate == nil || p.Rate.Currency != offer.FiatCurrency || VerifyRate(*p.Rate, d.Arbiter, false) != nil ||
		p.Policy != offer.PolicyId || !sameEconomics(p.Economics, offer.Economics) || p.Currency != offer.FiatCurrency ||
		p.DirectFunding == nil || d.DirectFunding != *p.DirectFunding || !d.ValidFundingTerms() ||
		d.DirectFunding.ReadyOnJoint && (d.DirectFunding.AutoPairBuyer != (offer.MakerRole == "buyer") || !authorizedMakerBond(offer, d)) ||
		p.JointRenewal != nil && (!d.DirectFunding.ReadyOnJoint || p.Take == nil || p.Take.Joint == nil) ||
		p.PremiumBps != d.PremiumBps || p.PublicDuration != d.PublicDuration ||
		p.LatestMatchAt != d.LatestMatchAt || p.Reserve != d.Reserve || !slices.Equal(p.PaymentOptions, d.PaymentOptions) || !equalSWIFT(p.SWIFT, d.SWIFT) {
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
	if d.SelectedPayment().Seconds == 0 {
		return offer, d, p, errors.New("invalid signed take contribution")
	}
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

func takeObservationBytes(c wire.TradeCommand, proof wire.TakeObservation) []byte {
	// The command digest already commits to the network, coordinator,
	// generation, listing revision, payer account/role and exact outpoints.
	body, _ := json.Marshal([]string{"arket.take-observation.v1", TradeDigest(c),
		strconv.FormatInt(proof.ObservedAt, 10), strconv.FormatInt(proof.UsableUntil, 10)})
	return body
}

func (a *Authority) signTakeObservation(ctx context.Context, c wire.TradeCommand, observedAt, usableUntil int64) (wire.TakeObservation, error) {
	proof := wire.TakeObservation{ObservedAt: observedAt, UsableUntil: usableUntil}
	var err error
	proof.Signature, err = a.signMessage(ctx, takeObservationBytes(c, proof))
	return proof, err
}

// ValidateTakeReturn accepts only a full return to this candidate's original
// payer, on the payer + arbiter + Ark signer leaf. The signed review carries
// the complete payer-side return before its funding is disclosed.
func (a *Authority) ValidateTakeReturn(offer wire.Trade, signed wire.SignedTradeCommand) (wire.Trade, TradeDetails, TradePayload, error) {
	t, d, p, err := takeCandidate(offer, signed)
	if err != nil || d.Arbiter != a.PublicKey || p.Payout == nil || p.Take == nil ||
		!ValidKey(p.Take.AccountBinding) || p.Take.Rail != "ark" || p.Take.ReturnAddress != p.Person.Address ||
		string(p.Take.Role) != Role(t, signed.Command.Actor) {
		return t, d, p, errors.New("take return has no authenticated contribution")
	}
	d.Locks = p.Locks
	outputs, err := contributionReturn(t, d, p.Take.Joint != nil)
	if err != nil {
		return t, d, p, err
	}
	if d.Locks[0].Txid != p.Operation {
		return t, d, p, errors.New("take operation differs from contribution")
	}
	executor := string(p.Take.Role)
	// The public trade may already hold the winner's paired escrow. Verify
	// this payer's separate return without changing the terms used to match.
	spend := d
	spend.Outcome = "take_return"
	err = validatePayout(t, spend, *p.Payout, a.CheckpointScript, outputs, executor, spend.Taker.Key)
	if err == nil && p.Take.Joint != nil {
		err = a.validateJointReturns(t, d, signed, p)
	}
	return t, d, p, err
}

func takeReturnOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	return contributionReturn(t, d, false)
}

func contributionReturn(t wire.Trade, d TradeDetails, joint bool) ([]*btcwire.TxOut, error) {
	target, err := takeContributionTarget(t, d)
	if joint {
		target.Vout = 1
	}
	if err != nil || d.Taker == nil || len(d.Locks) != 1 || !ValidKey(d.Locks[0].Txid) || d.Locks[0].Vout != target.Vout ||
		d.Locks[0].Role != target.Role || d.Locks[0].Script != target.Script || d.Locks[0].Value != target.Value {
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
		!d.ValidFundingTerms() || d.DirectFunding != r.Terms.DirectFunding ||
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

func (d *TradeDetails) TakeCoverageUntil(at int64) int64 {
	option := d.SelectedPayment()
	if !d.ValidFundingTerms() || option.Seconds == 0 {
		return 0
	}
	return at + d.DirectFunding.FundingWindow + option.Coverage() + d.Reserve
}

func (d *TradeDetails) takeCoversMatch(expiry, at int64) bool {
	until := d.TakeCoverageUntil(at)
	return until > 0 && expiry >= until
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
	if decision == TakeEligible && (funding.swept || !r.Terms.takeCoversMatch(funding.expiry.Unix(), at.Unix())) {
		return TakeExpired
	}
	return decision
}

// CanCommit rechecks eligibility and both observed output lifetimes once
// the listing and the contribution's unique operation are locked.
func (r TakeReview) CanCommit(current wire.Trade, d TradeDetails, observedExpiry time.Time, claimed bool, at time.Time) bool {
	return !claimed && r.Terms.TakerConsent != nil &&
		r.fundedEligibility(current, d, r.Terms.TakerConsent.Command.ExpectedRevision, takeFunding{expiry: observedExpiry}, at) == TakeEligible &&
		r.Terms.jointQueueCovers(at.Unix(), observedExpiry.Unix())
}

// FundedTake retains the validated consent and the two lifetimes from one
// Ark snapshot. The take observation attests only to the taker's output.
type FundedTake struct {
	JointConsent             *wire.SignedTradeCommand
	OfflineEligible          bool
	SaleSource               SaleSource
	SaleExpiry               time.Time
	Review                   TakeReview
	Consent                  wire.SignedTradeCommand
	Authority                *Authority
	ObservedAt               time.Time
	MakerExpiry, TakerExpiry time.Time
	FixtureOnlyClockOffset   int64
}

// An optional seller input can lose coverage while waiting for the trade
// or standing lock. Only delegation depends on its remaining lifetime.
func (f FundedTake) CanPairAt(at time.Time) bool {
	return f.OfflineEligible && (f.Review.Candidate.MakerRole == "buyer" ||
		f.Review.Terms.takeCoversMatch(f.SaleExpiry.Unix(), at.Unix()))
}

// Commit uses one instant after the listing, operation and standing locks.
// An opted-in joint match starts its authenticated payment clock here too.
func (f FundedTake) Commit(ctx context.Context, current wire.Trade, listed TradeDetails, claimed bool, standing int, at time.Time) (wire.Trade, wire.Failure) {
	r := f.Review
	next, consent := r.Candidate, f.Consent
	c := consent.Command
	invalid := wire.Failure{Code: "trade_state", Message: "The match is missing its signed funding proof."}
	if f.Authority == nil || f.Authority.PublicKey != listed.Arbiter || c.Action != "match" || c.TradeId != current.Id ||
		next.Taker == nil || *next.Taker != c.Actor || !r.Terms.matchesOfferWindow(next.TradeWindow) {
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
		if OfferExpired(listed, d.MatchedAt) || d.MatchedAt > d.LatestMatchAt || !d.takeCoversMatch(expiry.Unix(), d.MatchedAt) {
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
	if f.JointConsent != nil || listed.OfflinePairing != nil && listed.OfflinePairing.Joint {
		p, err := DecodeTradePayload(c.Payload)
		if err != nil || p.Take == nil || (p.Take.Joint != nil) != (f.JointConsent != nil) {
			return current, invalid
		}
		if p.Take.Joint != nil && f.commitJoint(ctx, &next, &d, p, expiry.Unix()) != nil {
			return current, invalid
		}
	}
	PutDetails(&next, d)
	return next, wire.Failure{}
}

// The caller serializes this decision with match and observes the outputs
// first. A different winner must have an authenticated match.
func (r TakeReview) losingTake(current wire.Trade, d TradeDetails, signed wire.SignedTradeCommand, p TradePayload, funding takeFunding, now time.Time) bool {
	if p.Take != nil && p.Take.Joint != nil {
		return false
	}
	switch r.fundedEligibility(current, d, signed.Command.ExpectedRevision, funding, now) {
	case TakeExpired, TakeRetiredSigner, TakeDust:
	default:
		return false
	}
	return current.Taker == nil || differentWinningTake(current, d, p.Operation)
}

func differentWinningTake(current wire.Trade, d TradeDetails, operation string) bool {
	if current.Taker == nil || d.TakerConsent == nil || d.TakerConsent.Command.Actor != *current.Taker ||
		VerifyMatch(current.Id, d, d.Arbiter) != nil {
		return false
	}
	accepted, err := DecodeTradePayload(d.TakerConsent.Command.Payload)
	return err == nil && accepted.Take != nil && accepted.Operation != operation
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

// A retained return must still pay only the taker who lost this exact offer.
// The winning pair can move on without changing the losing taker's original
// transaction id or giving the coordinator a choice of destination.
func (a *Authority) CheckOutbidReturn(winner, candidate wire.Trade, d TradeDetails, p TradePayload, saved Submission) (*btcwire.MsgTx, error) {
	current, err := ReadDetails(winner)
	if err != nil || current.Arbiter != a.PublicKey || current.Generation != d.Generation ||
		!differentWinningTake(winner, current, p.Operation) || d.Taker == nil || *winner.Taker == d.Taker.Actor ||
		!p.ReturnIfOutbid || p.Payout == nil || p.Take == nil || p.Take.Joint != nil {
		return nil, errors.New("missing authorized outbid take")
	}
	d.Outcome = "take_return"
	outputs, err := takeReturnOutputs(candidate, d)
	if err != nil {
		return nil, err
	}
	if err = validatePayout(candidate, d, saved, a.CheckpointScript, outputs, string(p.Take.Role), d.Taker.Key, a.PublicKey); err != nil {
		return nil, err
	}
	expected, err := ParsePSBT(p.Payout.SignedArkTx)
	if err != nil {
		return nil, err
	}
	tx, err := ParsePSBT(saved.SignedArkTx)
	if err != nil || expected.UnsignedTx.TxID() != tx.UnsignedTx.TxID() {
		return nil, errors.New("outbid return differs from the taker's original transaction")
	}
	return tx.UnsignedTx, nil
}
