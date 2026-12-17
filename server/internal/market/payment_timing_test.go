package market

import (
	"arket/server/internal/wire"
	"testing"
	"time"
)

func TestMissingPaymentOptionCannotAuthorizeCoverageOrMatch(t *testing.T) {
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	const now int64 = 1772816400
	for _, method := range []string{"wise", "swift"} {
		d := TradeDetails{Generation: "offer", MatchedAt: now, LatestMatchAt: now + 3600, PublicDuration: 3600,
			Reserve: EscrowReserve, PaymentMethod: method,
			DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}}
		if method == "swift" {
			d.SWIFT = &wire.SWIFTProfile{Currency: "EUR", Hours: 120, Route: "test"}
		}
		if PublicationDeadline(d, now, now+30*86400) != 0 {
			t.Errorf("%s: published without signed payment terms", method)
		}
		if d.TakeCoverageUntil(now) != 0 || d.takeCoversMatch(now+30*86400, now) {
			t.Errorf("%s: accepted without the selected payment option", method)
		}
		if _, err := a.SignMatch(t.Context(), "trade", d); err == nil {
			t.Errorf("%s: signed without payment terms", method)
		}
	}
}

func TestSEPAPaymentTiming(t *testing.T) {
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	const start = 1772816400
	d := TradeDetails{Generation: "generation", PaymentMethod: "sepa", PaymentOptions: []PaymentOption{{Method: "sepa", Class: SpeedStandard, Seconds: 48 * 3600}}}
	proof, err := a.SignTiming(t.Context(), "trade", d, start)
	if err != nil || proof.Deadline != start+48*3600 {
		t.Fatalf("unexpected SEPA deadline %d (%v)", proof.Deadline, err)
	}
	for _, duration := range []int64{0, MinWindow, 47 * 3600, 48*3600 + 1, 169 * 3600} {
		d.PaymentOptions[0].Seconds = duration
		if _, err := a.SignTiming(t.Context(), "trade", d, start); err == nil {
			t.Errorf("signed an invalid SEPA duration %d", duration)
		}
	}
}

func TestSWIFTProfileAndReserveAreOfferTerms(t *testing.T) {
	profiles := []wire.SWIFTProfile{{Currency: "EUR", Route: "Fixture EUR corridor", Hours: 120}}
	if err := ConfigurePaymentTiming(120, profiles); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ConfigurePaymentTiming(EscrowReserve/3600, nil) })
	profiles[0].Hours = 1
	if err := ConfigurePaymentTiming(144, profiles); err == nil || ConfiguredEscrowReserve() != 120*3600 || SWIFTProfiles()[0].Hours != 120 {
		t.Fatal("invalid profile changed the configured timing")
	}
	profile := SWIFTProfiles()[0]
	d := TradeDetails{
		PaymentOptions: []PaymentOption{{Method: "sepa-instant", Class: SpeedInstant, Seconds: 24 * 3600}, {Method: "swift", Class: SpeedSlow, Seconds: 120 * 3600}}, Reserve: 120 * 3600,
		PaymentMethod: "swift", SWIFT: &profile,
	}
	if got := OfferCoverageWindow(d); got != 10*24*3600 {
		t.Fatalf("publication coverage %d, want ten days", got)
	}
	if got := d.SelectedPayment().Seconds; got != 120*3600 {
		t.Fatalf("unexpected SWIFT timing %d", got)
	}
	d.PaymentMethod = "sepa-instant"
	if got := d.SelectedPayment().Seconds; got != 24*3600 {
		t.Fatalf("instant offer window %d", got)
	}
}

func TestMatchBindsAcceptedRailAndReserve(t *testing.T) {
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	d := TradeDetails{Reserve: EscrowReserve, MatchedAt: 1772816400, Generation: "generation", PaymentMethod: "swift",
		PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}, {Method: "swift", Class: SpeedSlow, Seconds: 120 * 3600}},
		SWIFT:          &wire.SWIFTProfile{Currency: "EUR", Hours: 120, Route: "test route"}}
	proof, err := a.SignMatch(t.Context(), "trade", d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	if err := VerifyMatch("trade", d, a.PublicKey); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*TradeDetails){
		func(d *TradeDetails) { d.SWIFT = &wire.SWIFTProfile{Currency: "EUR", Hours: 119, Route: "test route"} },
		func(d *TradeDetails) { d.Generation = "other" }, func(d *TradeDetails) { d.PaymentMethod = "sepa" },
		func(d *TradeDetails) { d.Reserve = EscrowReserve + 3600 }, func(d *TradeDetails) { d.SWIFT = &wire.SWIFTProfile{Currency: "EUR", Hours: 120, Route: "other"} },
	} {
		altered := d
		change(&altered)
		if VerifyMatch("trade", altered, a.PublicKey) == nil {
			t.Fatal("accepted altered match terms")
		}
	}
}

func TestMixedOfferLockedTakeUsesSelectedMethod(t *testing.T) {
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	at := time.Unix(1772816400, 0) // Friday, 6 March 2026.
	rate, err := a.SignRate(t.Context(), wire.ExchangeRate{Currency: "EUR", Rate: "100000", AsOf: at.UTC().Format(time.RFC3339Nano), Source: wire.MarketRateSource})
	if err != nil {
		t.Fatal(err)
	}
	terms := TradeDetails{Reserve: EscrowReserve, Arbiter: a.PublicKey, PaymentOptions: []PaymentOption{{Method: "sepa", Class: SpeedStandard, Seconds: 48 * 3600}, {Method: "sepa-instant", Class: SpeedInstant, Seconds: MinWindow}}, PaymentMethod: "sepa",
		DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}}
	terms.Operator, terms.Generation, terms.LatestMatchAt = "fixture", "generation", at.Unix()
	maximum := "200000"
	listed := wire.Trade{State: "listed", Revision: "1", PrincipalSats: "100000", MakerRole: "buyer", MaximumSats: &maximum}
	selected := terms
	selected.PaymentMethod = "sepa-instant"
	selected.TakerConsent = &wire.SignedTradeCommand{Command: wire.TradeCommand{ExpectedRevision: listed.Revision}}
	selected.AcceptedRate = &rate
	review := TakeReview{Candidate: listed, Terms: selected, ActiveSigner: terms.Operator}
	until := time.Unix(at.Unix()+DefaultFundingWindow+MinWindow+EscrowReserve, 0)
	if !review.CanCommit(listed, terms, until, false, at) || review.CanCommit(listed, terms, until.Add(-time.Second), false, at) {
		t.Fatal("instant take did not enforce its own exact coverage boundary")
	}
	terms.PaymentMethod, review.Terms.PaymentMethod = "sepa-instant", "sepa"
	if review.CanCommit(listed, terms, until, false, at) {
		t.Fatal("regular SEPA used instant coverage")
	}
}
