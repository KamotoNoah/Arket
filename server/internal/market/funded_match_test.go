package market

import (
	"crypto/sha256"
	"encoding/hex"
	"testing"
	"time"

	"arket/server/internal/wire"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

func TestFundedTakeCommit(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	at := time.Unix(1772816400, 123456789)
	rate, err := authority.SignRate(ctx, wire.ExchangeRate{Currency: "USD", Rate: "100000", AsOf: at.Add(-RateQuoteLifetime).UTC().Format(time.RFC3339Nano), Source: wire.MarketRateSource})
	if err != nil {
		t.Fatal(err)
	}
	window, maximum, actor := int(MinWindow), "200000", "taker"
	current := wire.Trade{Id: "offer", Revision: "2", State: "listed", TradeWindow: &window,
		PrincipalSats: "100000", MaximumSats: &maximum, MakerRole: "buyer"}
	listed := TradeDetails{
		Reserve: EscrowReserve, Generation: "generation", Operator: "operator", Arbiter: authority.PublicKey,
		PublicUntil: at.Unix() + 10, LatestMatchAt: at.Unix() + 200, PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}},
		DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow},
		Locks:         []Lock{{Role: "maker_bond"}},
	}
	review := TakeReview{Candidate: current, Terms: listed, ActiveSigner: listed.Operator}
	review.Candidate.Taker, review.Terms.AcceptedRate = &actor, &rate
	review.Terms.Locks = []Lock{{Role: "taker_bond"}}
	coverage := time.Unix(listed.TakeCoverageUntil(at.Unix()), 0)
	take := FundedTake{
		Review: review, Authority: authority, ObservedAt: at.Add(-3 * time.Second),
		MakerExpiry: coverage, TakerExpiry: coverage.Add(time.Hour),
		Consent: wire.SignedTradeCommand{Command: wire.TradeCommand{Action: "match", Actor: actor, TradeId: current.Id, ExpectedRevision: current.Revision}},
	}
	t.Run("a late sale cannot reduce the matched funding window", func(t *testing.T) {
		attempt := take
		attempt.OfflineEligible = true
		if !attempt.CanPairAt(at) {
			t.Fatal("a buyer approval should require only the original deposit")
		}
		attempt.Review.Candidate.MakerRole = "seller"
		attempt.SaleExpiry = coverage
		if !attempt.CanPairAt(at) || attempt.CanPairAt(at.Add(time.Second)) {
			t.Fatal("seller approval did not check coverage at the locked match time")
		}
	})
	for _, tc := range []struct {
		name    string
		change  func(*FundedTake)
		claimed bool
		instant time.Time
	}{
		{"claimed", func(*FundedTake) {}, true, at},
		{"rate expired by one nanosecond", func(*FundedTake) {}, false, at.Add(time.Nanosecond)},
		{"short maker bond", func(f *FundedTake) { f.MakerExpiry = coverage.Add(-time.Second) }, false, at},
		{"short taker bond", func(f *FundedTake) { f.TakerExpiry = coverage.Add(-time.Second) }, false, at},
		{"future observation", func(f *FundedTake) { f.ObservedAt = at.Add(time.Nanosecond) }, false, at},
		{"missing observation", func(f *FundedTake) { f.ObservedAt = time.Time{} }, false, at},
		{"missing signer", func(f *FundedTake) { f.Authority = nil }, false, at},
	} {
		t.Run(tc.name, func(t *testing.T) {
			attempt := take
			tc.change(&attempt)
			trade, failure := attempt.Commit(ctx, current, listed, tc.claimed, 3, tc.instant)
			if failure.Code == "" || trade.State != "listed" || trade.Taker != nil || trade.Details != nil {
				t.Fatal("refused match published a proposal")
			}
		})
	}
	for _, fixture := range []bool{false, true} {
		current.Fixture = fixture
		take.FixtureOnlyClockOffset = -DefaultFundingWindow
		offset := int64(0)
		if fixture {
			offset = take.FixtureOnlyClockOffset
		}
		trade, failure := take.Commit(ctx, current, listed, false, 3, at)
		d, err := ReadDetails(trade)
		if failure.Code != "" || err != nil || trade.State != "matched" || d.MatchedAt != at.Unix()+offset ||
			d.FundingDeadline != d.MatchedAt+DefaultFundingWindow || d.PaymentReadyAt != 0 || d.Deadline != 0 ||
			d.TakerStanding != StandingTier(3) || len(d.Locks) != 2 || d.Locks[0].Role != "maker_bond" || d.Locks[1].Role != "taker_bond" ||
			VerifyMatch(trade.Id, d, authority.PublicKey) != nil || d.TakerConsent == nil || d.TakerConsent.TakeObservation == nil {
			t.Fatalf("invalid locked match (fixture=%t): %s, %v", fixture, failure.Code, err)
		}
		observation := *d.TakerConsent.TakeObservation
		if observation.ObservedAt != take.ObservedAt.Unix()+offset || observation.UsableUntil != take.TakerExpiry.Unix() {
			t.Fatal("match timestamp or maker expiry replaced the original take observation")
		}
		digest := sha256.Sum256(takeObservationBytes(take.Consent.Command, observation))
		key, _ := Key(authority.PublicKey)
		raw, _ := hex.DecodeString(observation.Signature)
		signature, err := schnorr.ParseSignature(raw)
		if err != nil || !signature.Verify(digest[:], key) {
			t.Fatal("observation signature does not authenticate the original take")
		}
	}
}
