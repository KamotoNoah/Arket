package market

import (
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
		"cash-deposit": SpeedSlow, "cash-mail": SpeedSlow, "halcash": SpeedSlow,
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

func TestRetiredCashMethodKeepsSignedPaymentWindow(t *testing.T) {
	if ValidPaymentMethod("cash") || !ValidPaymentMethods([]string{"cashapp", "cash-deposit", "cash-mail"}) {
		t.Fatal("only in-person cash should be removed from new offers")
	}
	for _, policy := range WindowPolicies() {
		if policy.Method == "cash" {
			t.Fatal("retired payment method still advertised")
		}
	}
	option := PaymentOption{Method: "cash", Class: SpeedSlow, Seconds: 72 * 3600}
	stored := TradeDetails{PaymentOptions: []PaymentOption{option}, PaymentMethod: option.Method}
	if stored.OfferWindow() != option.Seconds || stored.SelectedPayment() != option {
		t.Fatal("removing a payment method changed previously accepted terms")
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
	for method, seconds := range map[string]int64{"strike": 3600, "wise": 3599, "ach": 300, "cash-deposit": MinWindow - 1} {
		if _, ok := AdvertisedWindow(method, seconds); ok {
			t.Errorf("%s at %ds must be rejected below the four-hour floor", method, seconds)
		}
	}
	if w, ok := AdvertisedWindow("ach", 86400); !ok || w != 86400 {
		t.Errorf("bank above the floor = %d,%v want %d,true", w, ok, MinWindow+3600)
	}
}

func fundingOptions(methods ...string) []PaymentOption {
	options := make([]PaymentOption, len(methods))
	for i, method := range methods {
		options[i] = PaymentOption{Method: method, Class: MethodSpeedClass(method)}
	}
	return options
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
			if got := draftFundingWindowAllowed(fundingOptions(tc.methods...), seconds); got != want {
				t.Errorf("methods %v, window %d: got %t, want %t", tc.methods, seconds, got, want)
			}
		}
	}
}

func TestAdvertisedFundingWindowsPassTradeValidation(t *testing.T) {
	published := MakerFundingWindows()
	for group, policy := range map[string]wire.FundingWindowPolicy{"instant": published.Instant, "regular": published.Regular, "slow": published.Slow} {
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

func signedWindow(t *testing.T, authority *Authority, id string, start int64) TradeDetails {
	t.Helper()
	d := TradeDetails{Reserve: EscrowReserve, Arbiter: authority.PublicKey, MatchedAt: start, LatestMatchAt: start + 3600, PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}},
		DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}, FundingDeadline: start + DefaultFundingWindow}
	proof, err := authority.SignMatch(t.Context(), id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	return d
}

func TestMatchRejectsAnotherDeploymentWithSameAuthority(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	const id = "9f801546-fa54-460f-bfbe-b2db4c85cbe7"
	details := signedWindow(t, authority, id, 1795346749)
	if err = VerifyMatch(id, details, authority.PublicKey); err != nil {
		t.Fatal(err)
	}
	other := "mainnet"
	if Network == other {
		other = "mutinynet"
	}
	for _, scope := range [][2]string{{Coordinator, other}, {"another-market", Network}} {
		foreign := strings.Replace(string(MatchProofBytes(id, details, *details.MatchProof)), Coordinator+"|"+Network, scope[0]+"|"+scope[1], 1)
		details.MatchProof.Signature, err = authority.signMessage(t.Context(), []byte(foreign))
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
	d := signedWindow(t, authority, id, start)
	if FundingAdmissionClosed(id, d, d.FundingDeadline-1) || !FundingAdmissionClosed(id, d, d.FundingDeadline) {
		t.Fatal("funding admission did not close on the exact deadline")
	}
	missing := d
	missing.DirectFunding = wire.DirectFundingTerms{}
	if !FundingAdmissionClosed(id, missing, start) {
		t.Fatal("missing funding terms authorized pairing")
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
	d := TradeDetails{Reserve: EscrowReserve, PublicDuration: 3600, LatestMatchAt: start + 3600, PaymentMethod: "wise",
		PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}},
		DirectFunding:  wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}}
	for _, change := range []func(*TradeDetails){
		func(d *TradeDetails) { d.DirectFunding = wire.DirectFundingTerms{} },
		func(d *TradeDetails) { d.DirectFunding.FundingWindow = 5400 },
		func(d *TradeDetails) { d.LatestMatchAt = 0 },
		func(d *TradeDetails) { d.LatestMatchAt = 0xffffffff },
		func(d *TradeDetails) { d.LatestMatchAt = start },
	} {
		incomplete := d
		change(&incomplete)
		if PublicationDeadline(incomplete, start, start+30*86400) != 0 {
			t.Errorf("published with funding terms %+v and latest match %d", incomplete.DirectFunding, incomplete.LatestMatchAt)
		}
	}
	expires := start + d.PublicDuration + OfferCoverageWindow(d) + DefaultFundingWindow
	if got := PublicationDeadline(d, start, expires); got != start+d.PublicDuration {
		t.Fatalf("full signed coverage rejected: %d", got)
	}
	if got := PublicationDeadline(d, start, expires-1); got != 0 {
		t.Fatalf("short coverage published an offer: %d", got)
	}
	d.LatestMatchAt = start + d.PublicDuration + MinWindow + 3600
	expires = d.LatestMatchAt + DefaultFundingWindow + d.Reserve
	if PublicationDeadline(d, start, expires-1) != 0 || PublicationDeadline(d, start, expires) != start+d.PublicDuration {
		t.Fatal("publication must preserve the reserve past the original maker timeout")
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
	matched := signedWindow(t, authority, id, start)
	taker := "taker"
	for _, role := range []wire.TradeMakerRole{"buyer", "seller"} {
		trade := wire.Trade{Id: id, State: "matched", Maker: "maker", Taker: &taker, MakerRole: role}
		terms := matched
		terms.Taker = &Participant{Actor: taker}
		terms.TakerConsent = &wire.SignedTradeCommand{}
		terms.Locks = []Lock{{Role: "maker_bond"}, {Role: "taker_bond"}}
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

func TestPaymentPolicyAndFrozenOffer(t *testing.T) {
	t.Cleanup(func() { _ = ConfigureOfferWindows(WindowConfig{}, DefaultOfferLimits()) })
	config := WindowConfig{
		Methods: map[string]SpeedClass{"wise": SpeedSlow},
		Classes: map[SpeedClass]HourRange{SpeedSlow: {48, 60, 120}},
	}
	if err := ConfigureOfferWindows(config, DefaultOfferLimits()); err != nil {
		t.Fatal(err)
	}
	if policy := MethodWindowPolicy("wise"); policy.Class != "slow" || policy.Default != 60*3600 {
		t.Fatal("method override was not advertised", policy)
	}
	terms := TradeDetails{Reserve: EscrowReserve, PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedSlow, Seconds: 60 * 3600}}}
	if err := ConfigureOfferWindows(WindowConfig{}, DefaultOfferLimits()); err != nil {
		t.Fatal(err)
	}
	if terms.SelectedPayment().Seconds != 60*3600 || MethodWindowPolicy("wise").Default != 6*3600 {
		t.Fatal("stored offer repriced after policy change")
	}
}

func TestCategoryWindowsAppliedAtomically(t *testing.T) {
	t.Cleanup(func() { _ = ConfigureOfferWindows(WindowConfig{}, DefaultOfferLimits()) })
	config := WindowConfig{
		Methods:   map[string]SpeedClass{"wise": SpeedSlow},
		Classes:   map[SpeedClass]HourRange{SpeedSlow: {6, 12, 48}},
		ChatHours: map[SpeedClass]int64{SpeedSlow: 2},
		FundingWindows: map[SpeedClass]wire.FundingWindowPolicy{
			SpeedSlow: {Choices: []int{86400, 12600}, Default: 12600},
		},
	}
	if err := ConfigureOfferWindows(config, DefaultOfferLimits()); err != nil {
		t.Fatal(err)
	}
	config.Methods["wise"] = SpeedInstant
	config.FundingWindows[SpeedSlow].Choices[1] = 3600
	p := MethodWindowPolicy("wise")
	if p.Class != "slow" || p.Default != 12*3600 || p.ChatSeconds == nil || *p.ChatSeconds != 2*3600 {
		t.Fatalf("wrong timing advertised for overridden method: %+v", p)
	}
	opt := PaymentOption{Method: "wise", Class: SpeedSlow, Seconds: 12 * 3600, ChatSeconds: 2 * 3600}
	if !draftOptionAllowed(opt, "USD", nil) {
		t.Fatal("advertised payment and chat terms refused")
	}
	opt.ChatSeconds = 0
	if draftOptionAllowed(opt, "USD", nil) {
		t.Fatal("accepted a draft missing the configured chat window")
	}
	if !slices.Equal(MakerFundingWindows().Slow.Choices, []int{12600, 86400}) ||
		!draftFundingWindowAllowed(fundingOptions("wise", "cash-deposit"), 12600) || draftFundingWindowAllowed(fundingOptions("wise"), 10800) {
		t.Fatalf("stale funding choices: %+v", MakerFundingWindows().Slow)
	}
	for _, methods := range [][]string{{"wise", "ach"}, {"ach", "wise"}} {
		if !draftFundingWindowAllowed(fundingOptions(methods...), 10800) || draftFundingWindowAllowed(fundingOptions(methods...), 12600) {
			t.Fatalf("mixed methods %v did not use the fastest category", methods)
		}
	}
	for _, bad := range []WindowConfig{
		{ChatHours: map[SpeedClass]int64{SpeedInstant: -1}},
		{ChatHours: map[SpeedClass]int64{SpeedStandard: 169}},
		{ChatHours: map[SpeedClass]int64{"unknown": 1}},
		{FundingWindows: map[SpeedClass]wire.FundingWindowPolicy{SpeedSlow: {Choices: []int{7200}, Default: 9000}}},
		{FundingWindows: map[SpeedClass]wire.FundingWindowPolicy{SpeedSlow: {Choices: []int{7200, 7200}, Default: 7200}}},
		{FundingWindows: map[SpeedClass]wire.FundingWindowPolicy{SpeedSlow: {Choices: []int{7200, 88000}, Default: 7200}}},
		{FundingWindows: map[SpeedClass]wire.FundingWindowPolicy{SpeedSlow: {Choices: []int{7201}, Default: 7201}}},
		{FundingWindows: map[SpeedClass]wire.FundingWindowPolicy{"unknown": {Choices: []int{7200}, Default: 7200}}},
	} {
		if ConfigureOfferWindows(bad, DefaultOfferLimits()) == nil || MethodWindowPolicy("wise").Class != "slow" {
			t.Fatalf("invalid policy accepted or active policy changed: %+v", bad)
		}
	}
}

func signedChatWindow(t *testing.T, readyAt int64) (wire.Trade, TradeDetails) {
	t.Helper()
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	window := int(MinWindow)
	trade := wire.Trade{Id: "trade", Maker: "maker", MakerRole: "buyer", State: "funded", TradeWindow: &window}
	d := TradeDetails{Reserve: EscrowReserve, Arbiter: authority.PublicKey, Generation: "generation", PaymentMethod: "wise", MatchedAt: readyAt - 60,
		PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow, ChatSeconds: 3600}},
		LatestMatchAt:  readyAt + 3600, PaymentReadyAt: readyAt, Deadline: readyAt + MinWindow, DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}}
	match, err := authority.SignMatch(t.Context(), trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	timing, err := authority.SignTiming(t.Context(), trade.Id, d, readyAt)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof, d.TimingProof = &match, &timing
	return trade, d
}

func TestHeldChatExpiresAtFundingDeadlineEvenIfPaymentOpened(t *testing.T) {
	const readyAt = 1772816400
	trade, d := signedChatWindow(t, readyAt)
	seller := "seller"
	trade.Taker = &seller
	d.Maker.Actor, d.Taker = trade.Maker, &Participant{Actor: seller}
	d.FundingDeadline = d.MatchedAt + d.DirectFunding.FundingWindow
	d.PaymentOptions[0].ChatSeconds = MaxFundingWindow
	c := wire.TradeCommand{Action: "chat", Actor: seller, Payload: `{"holdForPayment":"generation"}`}
	check := func(at int64, allowed bool) {
		t.Helper()
		if failure := CheckLockedTrade(trade, trade, d, c, true, at); (failure.Code == "") != allowed {
			t.Fatalf("%s at %d: want allowed=%t, got %+v", trade.State, at, allowed, failure)
		}
	}
	check(readyAt, true)
	check(d.FundingDeadline, false)
	trade.State = "matched"
	d.PaymentReadyAt, d.Deadline, d.TimingProof = 0, 0, nil
	d.Outcome = "pairing"
	check(d.FundingDeadline-1, true)
	check(d.FundingDeadline, false)
	d.MatchProof = nil
	check(d.FundingDeadline-1, false)
}

func TestFundedOnlyChatRequiresOpenSellerWindow(t *testing.T) {
	const readyAt = 1772816400
	const instructions = `{"cipher":"encrypted","commitment":"commitment","fundedOnly":true}`
	if p, err := DecodeTradePayload(instructions); err != nil || !p.FundedOnly {
		t.Fatal("the signed chat payload must preserve its delivery restriction")
	}
	trade, d := signedChatWindow(t, readyAt)
	peer := "taker"
	trade.Taker = &peer
	for _, makerRole := range []wire.TradeMakerRole{"buyer", "seller"} {
		trade.MakerRole = makerRole
		seller, buyer := trade.Maker, peer
		if makerRole == "buyer" {
			seller, buyer = buyer, seller
		}
		// The submitted snapshot was funded. Only the locked row decides
		// whether the queued message may still arrive.
		check := func(state wire.TradeState, actor string, at int64, automatic, want bool) {
			t.Helper()
			current := trade
			current.State = state
			c := wire.TradeCommand{Action: "chat", Actor: actor, Payload: "{}"}
			if automatic {
				c.Payload = instructions
			}
			failure := CheckLockedTrade(current, trade, d, c, true, at)
			if (failure.Code == "") != want || !want && failure.Code != "chat_closed" {
				t.Fatalf("maker=%s actor=%s state=%s at=%d automatic=%t want allowed=%t got %+v", makerRole, actor, state, at, automatic, want, failure)
			}
		}
		d.PaymentOptions[0].ChatSeconds = 3600
		check("funded", seller, readyAt-1, true, false)
		check("funded", seller, readyAt, true, true)
		check("funded", buyer, readyAt, true, false)
		check("funded", buyer, readyAt, false, true)
		check("funded", seller, d.ChatDeadline(), true, false)
		d.PaymentOptions[0].ChatSeconds = 6 * 3600
		check("funded", seller, d.Deadline-1, true, true)
		check("funded", seller, d.Deadline, true, false)
		check("funded", seller, d.Deadline, false, true)
		d.CancellationState = "funded"
		for _, state := range []wire.TradeState{"payment_sent", "cancelling"} {
			check(state, seller, readyAt+1, true, false)
			check(state, seller, readyAt+1, false, true)
		}
		d.CancellationState = ""
	}
}

func TestChatUsesSignedOptionAndVerifiedReadiness(t *testing.T) {
	const readyAt = 1772816400
	trade, d := signedChatWindow(t, readyAt)
	checkChat := func(at int64) bool {
		return CheckLockedTrade(trade, trade, d, wire.TradeCommand{Action: "chat", Actor: trade.Maker, Payload: "{}"}, true, at).Code == ""
	}
	if !checkChat(readyAt+3599) || checkChat(readyAt+3600) {
		t.Fatal("chat must close at the independent deadline")
	}
	if f := CheckLockedTrade(trade, trade, d, wire.TradeCommand{Action: "paid"}, false, readyAt+3600); f.Code != "" {
		t.Fatalf("chat closure blocked payment reporting: %+v", f)
	}
	d.PaymentOptions[0].ChatSeconds = 0
	if !checkChat(d.Deadline-1) || checkChat(d.Deadline) {
		t.Fatal("omitted chat window lost its payment deadline")
	}
	d.PaymentOptions[0].ChatSeconds = 6 * 3600
	if !checkChat(d.Deadline) || checkChat(readyAt+6*3600) {
		t.Fatal("longer chat did not remain available")
	}
	required := readyAt + DefaultFundingWindow + 6*3600 + EscrowReserve
	if OfferCoverageWindow(d) != 6*3600+EscrowReserve || !d.takeCoversMatch(required, readyAt) || d.takeCoversMatch(required-1, readyAt) {
		t.Fatal("longer chat consumed the escrow reserve")
	}
	// A longer chat must not postpone the original payment follow-up or
	// disqualify the already authorized escrow renewal.
	d.ReadinessRenewal = &wire.SignedTradeCommand{}
	SetEscrowFollowUp(&d, required)
	if d.FollowUpAt != d.Deadline || !QuietEscrow(trade, d) {
		t.Fatal("longer chat delayed escrow renewal")
	}
	d.PaymentReadyAt++
	if checkChat(readyAt) {
		t.Fatal("unauthenticated readiness allowed chat")
	}
}
