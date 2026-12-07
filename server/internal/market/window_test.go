package market

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"testing"

	"arket/server/internal/wire"
)

func TestMethodSpeedClasses(t *testing.T) {
	for method, want := range map[string]SpeedClass{
		"strike": SpeedInstant, "wise": SpeedInstant, "pix": SpeedInstant,
		"faster": SpeedStandard, "interac": SpeedStandard,
		"ach": SpeedStandard, "sepa": SpeedStandard,
		"cash": SpeedSlow, "halcash": SpeedSlow,
	} {
		if got := MethodSpeedClass(method); got != want {
			t.Errorf("speed(%s) = %s, want %s", method, got, want)
		}
	}
	// Unknown methods default to standard: a safe, generous window.
	if got := MethodSpeedClass("unknown-rail"); got != SpeedStandard {
		t.Errorf("unknown method = %s, want standard", got)
	}
}

func TestAdvertisedWindow(t *testing.T) {
	// The reviewed duration is stored verbatim; anything outside the rail's
	// advertised range is rejected, never silently rewritten.
	if w, ok := AdvertisedWindow("strike", MinWindow); !ok || w != MinWindow {
		t.Errorf("strike 4h floor = %d,%v want %d,true", w, ok, MinWindow)
	}
	if _, ok := AdvertisedWindow("strike", 24*3600); !ok {
		t.Error("at-ceiling must be accepted")
	}
	if _, ok := AdvertisedWindow("strike", 25*3600); ok {
		t.Error("over-ceiling must be rejected")
	}
	for _, method := range catalog.Methods {
		if MethodSpeedClass(method.ID) != SpeedInstant {
			continue
		}
		for hours := int64(4); hours <= 24; hours++ {
			if window, ok := AdvertisedWindow(method.ID, hours*3600); !ok || window != hours*3600 {
				t.Errorf("%s at %dh = %d,%v", method.ID, hours, window, ok)
			}
		}
		if _, ok := AdvertisedWindow(method.ID, MinWindow+1); ok {
			t.Errorf("%s must reject fractional hours", method.ID)
		}
	}
	if _, ok := AdvertisedWindow("strike", 0); ok {
		t.Error("unset window must be rejected: current-format offers carry a concrete duration")
	}
	// Four hours is the product floor for every class: instant rails included.
	for method, seconds := range map[string]int64{"strike": 3600, "wise": 3599, "ach": 300, "cash": MinWindow - 1} {
		if _, ok := AdvertisedWindow(method, seconds); ok {
			t.Errorf("%s at %ds must be rejected below the four-hour floor", method, seconds)
		}
	}
	if w, ok := AdvertisedWindow("ach", 86400); !ok || w != 86400 {
		t.Errorf("bank above the floor = %d,%v want %d,true", w, ok, MinWindow+3600)
	}
}

func TestDraftFundingWindowByPaymentMethod(t *testing.T) {
	for _, tc := range []struct {
		methods              []string
		halfHour, eightHours bool
	}{
		{[]string{"ach"}, false, true},
		{[]string{"sepa-instant"}, true, false},
		{[]string{"ach", "sepa-instant"}, true, false},
	} {
		for seconds, want := range map[int64]bool{7200: true, 9000: tc.halfHour, 10800: true, 28800: tc.eightHours, 10801: false} {
			if got := draftFundingWindowAllowed(tc.methods, seconds); got != want {
				t.Errorf("methods %v, window %d: got %t, want %t", tc.methods, seconds, got, want)
			}
		}
	}
}

func TestAdvertisedFundingWindowsPassTradeValidation(t *testing.T) {
	for group, policy := range map[string]wire.FundingWindowPolicy{"instant": MakerFundingWindows.Instant, "other": MakerFundingWindows.Other} {
		if !slices.Contains(policy.Choices, policy.Default) {
			t.Errorf("%s default %d is missing from its choices", group, policy.Default)
		}
		for _, seconds := range policy.Choices {
			if !ValidFundingWindow(int64(seconds)) {
				t.Errorf("%s advertises unsupported duration %d", group, seconds)
			}
		}
	}
}

func TestDirectFundingWindow(t *testing.T) {
	for _, seconds := range []int64{7200, 9000, DefaultFundingWindow, 28800} {
		if !ValidFundingWindow(seconds) {
			t.Errorf("funding window %d should be valid", seconds)
		}
	}
	for _, seconds := range []int64{0, 3600, 3900, 7199, 28799, 28801, 29100} {
		if ValidFundingWindow(seconds) {
			t.Errorf("funding window %d should be refused", seconds)
		}
	}
}

func TestMatchRejectsAnotherDeploymentWithSameAuthority(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	const id = "9f801546-fa54-460f-bfbe-b2db4c85cbe7"
	proof, err := authority.SignMatch(t.Context(), id, TradeDetails{Window: MinWindow, MatchedAt: 1795346749})
	if err != nil {
		t.Fatal(err)
	}
	details := TradeDetails{MatchProof: &proof, Window: proof.Window, MatchedAt: proof.MatchedAt}
	if err = VerifyMatch(id, details, authority.PublicKey); err != nil {
		t.Fatal(err)
	}
	other := "mainnet"
	if Network == other {
		other = "mutinynet"
	}
	for _, scope := range [][2]string{{Coordinator, other}, {"another-market", Network}} {
		foreign := strings.Replace(string(MatchProofBytes(id, details, proof)), Coordinator+"|"+Network, scope[0]+"|"+scope[1], 1)
		proof.Signature, err = authority.signMessage(t.Context(), []byte(foreign))
		if err != nil {
			t.Fatal(err)
		}
		if VerifyMatch(id, details, authority.PublicKey) == nil {
			t.Fatalf("accepted match from %v", scope)
		}
	}
}

func TestDirectFundingDeadlineUsesAuthenticatedMatch(t *testing.T) {
	const id = "9f801546-fa54-460f-bfbe-b2db4c85cbe7"
	const start = 1795346749
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	match, err := authority.SignMatch(context.Background(), id, TradeDetails{Window: MinWindow, MatchedAt: start})
	if err != nil {
		t.Fatal(err)
	}
	d := TradeDetails{Arbiter: authority.PublicKey, MatchedAt: start, Window: MinWindow, MatchProof: &match,
		DirectFunding: &wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}, FundingDeadline: start + DefaultFundingWindow}
	if FundingAdmissionClosed(id, d, d.FundingDeadline-1) || !FundingAdmissionClosed(id, d, d.FundingDeadline) {
		t.Fatal("funding admission did not close on the exact deadline")
	}
	d.FundingDeadline++
	if !FundingAdmissionClosed(id, d, start) {
		t.Fatal("an altered deadline authorized funding")
	}
	d.FundingDeadline = start + DefaultFundingWindow
	d.MatchProof = nil
	if !FundingAdmissionClosed(id, d, start) {
		t.Fatal("missing match proof authorized funding")
	}
}

func TestDirectFundingPublicationCoverageIncludesBothWindows(t *testing.T) {
	const start = 1795346749
	d := TradeDetails{PublicDuration: 3600, Window: MinWindow, DirectFunding: &wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}}
	expires := start + d.PublicDuration + OfferCoverageWindow(d) + DefaultFundingWindow
	if got := PublicationDeadline(d, start, expires); got != start+d.PublicDuration {
		t.Fatalf("full signed coverage rejected: %d", got)
	}
	if got := PublicationDeadline(d, start, expires-1); got != 0 {
		t.Fatalf("short coverage published an offer: %d", got)
	}
}

func TestClassPoliciesRespectTheFloor(t *testing.T) {
	// Class policies are advertised to makers; every one of them must sit at
	// or above the product floor with the default inside its own ceiling.
	for _, policy := range WindowPolicies() {
		if int64(policy.Default) < MinWindow || policy.Ceil < policy.Default {
			t.Errorf("class %s advertises default %d ceiling %d below the four-hour product floor", policy.Class, policy.Default, policy.Ceil)
		}
	}

}

func TestUnpairedMakerTimeoutRequiresTheWinningTakerAndAuthenticatedCutoff(t *testing.T) {
	const id = "9f801546-fa54-460f-bfbe-b2db4c85cbe7"
	const start = 1795346749
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	proof, err := authority.SignMatch(context.Background(), id, TradeDetails{Window: MinWindow, MatchedAt: start})
	if err != nil {
		t.Fatal(err)
	}
	taker := "taker"
	for _, role := range []wire.TradeMakerRole{"buyer", "seller"} {
		trade := wire.Trade{Id: id, State: "matched", Maker: "maker", Taker: &taker, MakerRole: role}
		terms := TradeDetails{
			Arbiter: authority.PublicKey, MatchedAt: start, Window: MinWindow, MatchProof: &proof,
			DirectFunding:   &wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow},
			FundingDeadline: start + DefaultFundingWindow, Taker: &Participant{Actor: taker},
			TakerConsent: &wire.SignedTradeCommand{}, Locks: []Lock{{Role: "maker_bond"}, {Role: "taker_bond"}},
		}
		for _, tc := range []struct {
			name   string
			actor  string
			at     int64
			change func(*TradeDetails)
			want   bool
		}{
			{name: "before cutoff", actor: taker, at: terms.FundingDeadline - 1},
			{name: "at cutoff", actor: taker, at: terms.FundingDeadline, want: true},
			{name: "maker", actor: trade.Maker, at: terms.FundingDeadline},
			{name: "pending pairing", actor: taker, at: terms.FundingDeadline, change: func(d *TradeDetails) { d.Outcome = "pairing" }},
			{name: "paired", actor: taker, at: terms.FundingDeadline, change: func(d *TradeDetails) { d.MakerBondPaired = true }},
			{name: "pending funding", actor: taker, at: terms.FundingDeadline, change: func(d *TradeDetails) { d.Funding = map[string]Funding{trade.Maker: {}} }},
			{name: "invalid match", actor: taker, at: terms.FundingDeadline, change: func(d *TradeDetails) { d.MatchProof = nil }},
		} {
			t.Run(string(role)+"/"+tc.name, func(t *testing.T) {
				d := terms
				if tc.change != nil {
					tc.change(&d)
				}
				if got := CanCloseMakerTimeout(trade, d, tc.actor, tc.at); got != tc.want {
					t.Fatalf("timeout authorization = %t, want %t", got, tc.want)
				}
			})
		}
	}
}

func TestPaymentPolicyFileAndFrozenOffer(t *testing.T) {
	path := filepath.Join(t.TempDir(), "timers.json")
	configure := func(raw string) error {
		t.Helper()
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
		return ConfigurePaymentPolicy(path)
	}
	t.Cleanup(func() { _ = ConfigurePaymentPolicy("") })
	if err := configure(`{"methods":{"wise":"slow"},"classes":{"slow":{"min":48,"default":60,"max":120}}}`); err != nil {
		t.Fatal(err)
	}
	if policy := MethodWindowPolicy("wise"); policy.Class != "slow" || policy.Default != 60*3600 {
		t.Fatal("method override was not advertised", policy)
	}
	terms := TradeDetails{PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedSlow, Seconds: 60 * 3600}}}
	for _, bad := range []string{"null", `{"methods":{"unknown":"regular"}}`, `{"classes":{"instant":{"min":6,"default":4,"max":24}}}`, `{"unused":true}`} {
		if configure(bad) == nil {
			t.Fatalf("accepted invalid policy %s", bad)
		}
	}
	if err := ConfigurePaymentPolicy(""); err != nil {
		t.Fatal(err)
	}
	if terms.PaymentWindow("wise") != 60*3600 || MethodWindowPolicy("wise").Default != 6*3600 {
		t.Fatal("stored offer repriced after policy change")
	}
}
