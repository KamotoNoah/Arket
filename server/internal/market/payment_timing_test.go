package market

import (
	"arket/server/internal/wire"
	"testing"
	"time"
)

func TestSEPAPaymentTiming(t *testing.T) {
	start := int64(1772816400)
	deadline, send, err := ResolvePaymentTiming("sepa", MinWindow, start)
	if err != nil || send != 0 || deadline != start+48*3600 {
		t.Fatalf("deadline %d send %d err %v", deadline, send, err)
	}
}

func TestSWIFTProfileAndReserveAreOfferTerms(t *testing.T) {
	profiles := []SWIFTProfile{{Currency: "EUR", Route: "Fixture EUR corridor", Hours: 120}}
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
		Window: MinWindow, PaymentOptions: []PaymentOption{{Method: "sepa-instant", Class: SpeedInstant, Seconds: 24 * 3600}, {Method: "swift", Class: SpeedSlow, Seconds: 120 * 3600}}, Reserve: 120 * 3600,
		PaymentMethod: "swift", PaymentMethods: []string{"sepa-instant", "swift"}, SWIFT: &profile,
	}
	if got := OfferCoverageWindow(d); got != 10*24*3600 {
		t.Fatalf("publication coverage %d, want ten days", got)
	}
	const at = 1772816400
	closeAt, sendBy, err := ResolvePaymentTiming(d.PaymentMethod, d.PaymentWindow(d.PaymentMethod), at)
	if err != nil || closeAt-at != 120*3600 || sendBy != 0 {
		t.Fatalf("unexpected SWIFT timing %d / %d (%v)", closeAt, sendBy, err)
	}
	d.PaymentMethod = "sepa-instant"
	if got := d.PaymentWindow(d.PaymentMethod); got != 24*3600 {
		t.Fatalf("instant offer window %d", got)
	}
}

func TestMatchBindsAcceptedRailAndReserve(t *testing.T) {
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	d := TradeDetails{Window: MinWindow, MatchedAt: 1772816400, Generation: "generation", PaymentMethod: "swift",
		SWIFT: &SWIFTProfile{Currency: "EUR", Hours: 120, Route: "test route"}}
	proof, err := a.SignMatch(t.Context(), "trade", d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	if err := VerifyMatch("trade", d, a.PublicKey); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*TradeDetails){
		func(d *TradeDetails) { d.Generation = "other" }, func(d *TradeDetails) { d.PaymentMethod = "sepa" },
		func(d *TradeDetails) { d.Reserve = EscrowReserve + 3600 }, func(d *TradeDetails) { d.SWIFT = &SWIFTProfile{Currency: "EUR", Hours: 120, Route: "other"} },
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
	rate, err := a.SignRate(t.Context(), RateQuote{Currency: "EUR", Rate: "100000", AsOf: at.UTC().Format(time.RFC3339Nano), Source: "Yadio"})
	if err != nil {
		t.Fatal(err)
	}
	terms := TradeDetails{Arbiter: a.PublicKey, Window: MinWindow, PaymentOptions: []PaymentOption{{Method: "sepa-instant", Class: SpeedInstant, Seconds: MinWindow}, {Method: "sepa", Class: SpeedStandard, Seconds: 48 * 3600}}, PaymentMethod: "sepa",
		PaymentMethods: []string{"sepa", "sepa-instant"}, DirectFunding: &wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}}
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
