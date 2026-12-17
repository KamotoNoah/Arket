package market

import (
	"testing"
	"time"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
)

func TestFundedTakeEligibility(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1772816400, 123456789)
	rate, err := authority.SignRate(t.Context(), wire.ExchangeRate{Currency: "USD", Rate: "100000", AsOf: now.UTC().Format(time.RFC3339Nano), Source: wire.MarketRateSource})
	if err != nil {
		t.Fatal(err)
	}
	oldRate, err := authority.SignRate(t.Context(), wire.ExchangeRate{Currency: "USD", Rate: "100000", AsOf: now.Add(-RateQuoteLifetime - time.Nanosecond).UTC().Format(time.RFC3339Nano), Source: wire.MarketRateSource})
	if err != nil {
		t.Fatal(err)
	}
	maximum := "200000"
	listed := wire.Trade{Id: "offer", Revision: "2", State: "listed", PrincipalSats: "100000", MaximumSats: &maximum, MakerRole: "buyer"}
	signed := wire.SignedTradeCommand{Command: wire.TradeCommand{ExpectedRevision: listed.Revision}}
	d := TradeDetails{
		Reserve: EscrowReserve, Generation: "original", Operator: deployment.RetiredSignerKeys()[0], Arbiter: authority.PublicKey,
		DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow},
		PublicUntil:   now.Unix() + 100, LatestMatchAt: now.Unix() + 200, PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}},
	}
	review := TakeReview{Candidate: listed, Terms: d, ActiveSigner: d.Operator}
	review.Terms.AcceptedRate = &rate
	review.Terms.TakerConsent = &signed
	until := time.Unix(d.TakeCoverageUntil(now.Unix()), 0)
	if !review.losingTake(listed, d, signed, TradePayload{}, takeFunding{expiry: until.Add(-time.Second)}, now) {
		t.Fatal("the take remains eligible with insufficient coverage")
	}
	if review.CanCommit(listed, d, until, true, now) {
		t.Fatal("a claimed operation cannot also match")
	}
	boundary := review
	boundary.Terms.AcceptedRate = &oldRate
	if !boundary.CanCommit(listed, d, until, false, now.Add(-time.Nanosecond)) {
		t.Fatal("a rate exactly at its lifetime should still qualify")
	}
	for _, tc := range []struct {
		name           string
		change         func(*wire.Trade, *TradeDetails, *TakeReview)
		eligible, lost bool
	}{
		{"original", func(*wire.Trade, *TradeDetails, *TakeReview) {}, true, false},
		{"retired", func(_ *wire.Trade, _ *TradeDetails, r *TakeReview) { r.ActiveSigner = deployment.Signer[2:] }, false, true},
		{"unknown signer", func(_ *wire.Trade, _ *TradeDetails, r *TakeReview) { r.ActiveSigner = authority.PublicKey }, false, false},
		{"other generation", func(_ *wire.Trade, d *TradeDetails, _ *TakeReview) { d.Generation = "different" }, false, false},
		{"earlier revision", func(t *wire.Trade, _ *TradeDetails, _ *TakeReview) { t.Revision = "1" }, false, false},
		{"changed revision", func(t *wire.Trade, _ *TradeDetails, _ *TakeReview) { t.Revision = "3" }, false, true},
		{"closed listing", func(_ *wire.Trade, d *TradeDetails, _ *TakeReview) { d.PublicUntil = now.Unix() }, false, true},
		{"stale rate", func(_ *wire.Trade, _ *TradeDetails, r *TakeReview) { r.Terms.AcceptedRate = &oldRate }, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			current, terms, take := listed, d, review
			tc.change(&current, &terms, &take)
			if got := take.CanCommit(current, terms, until, false, now); got != tc.eligible {
				t.Fatalf("commit = %v, want %v", got, tc.eligible)
			}
			if take.losingTake(current, terms, signed, TradePayload{}, takeFunding{}, now) {
				t.Fatal("loss without a funding observation")
			}
			if got := take.losingTake(current, terms, signed, TradePayload{}, takeFunding{expiry: until}, now); got != tc.lost {
				t.Fatalf("loss = %v, want %v", got, tc.lost)
			}
		})
	}
}
