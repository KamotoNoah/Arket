package market

import (
	"slices"
	"strings"
	"testing"
)

func TestCustomPaymentMethods(t *testing.T) {
	if !ValidPaymentMethod("custom") || ValidPaymentMethod("custom:Bank") || ValidPaymentMethods([]string{"custom"}) {
		t.Fatal("the catalog key and the signed option are not interchangeable")
	}
	for _, label := range []string{"銀行", "₿", "7", "!", "São  Paulo", "A: B & C", "e\u0301", strings.Repeat("🪙", 40)} {
		method := "custom:" + label
		if !ValidPaymentMethods([]string{method}) || PaymentMethodName(method) != "Custom · "+label || MethodSpeedClass(method) != SpeedStandard {
			t.Errorf("custom name failed to round-trip: %q", label)
		}
	}
	for _, label := range []string{"", "  ", " A", "A\u00a0", "\u0301", "A|B", "A\nB", "A\u0000B", "A\u2028B", "A\u2029B", "A\u202eB", "A\ufffdB", "A\xffB", strings.Repeat("🪙", 41)} {
		method := "custom:" + label
		if ValidPaymentMethods([]string{method}) || PaymentMethodName(method) != "" {
			t.Errorf("accepted malformed custom option %q", method)
		}
	}
	methods := []string{"custom:A", "wise", "custom:B", "custom:C"}
	if !ValidPaymentMethods(methods) || ValidPaymentMethods(append(methods, "custom:D")) {
		t.Fatal("distinct named methods must count toward the four-method limit")
	}
	for _, pair := range [][]string{{"custom:Pay", "custom:PAY"}, {"custom:İ", "custom:i\u0307"}, {"custom:ΟΣ", "custom:ος"}} {
		if ValidPaymentMethods(pair) {
			t.Errorf("accepted duplicate methods %q", pair)
		}
	}
}

func TestCustomPaymentPolicy(t *testing.T) {
	oldOffers, oldEconomics, oldWindows := offerLimits, activeEconomics, windows
	t.Cleanup(func() { offerLimits, activeEconomics, windows = oldOffers, oldEconomics, oldWindows })
	limits := DefaultOfferLimits()
	limits.Methods = []string{"wise"}
	option := PaymentOption{Method: "custom:Local bank", Class: SpeedStandard, Seconds: 86400}
	payload := TradePayload{Currency: "USD", PublicDuration: limits.DefaultListing, PaymentOptions: []PaymentOption{option}}
	if err := ConfigureOffers(DefaultEconomics(), limits); err != nil || withinOfferLimits(payload, 100) {
		t.Fatal("custom option bypassed the market allowlist", err)
	}
	limits.Methods = []string{option.Method}
	if ConfigureOffers(DefaultEconomics(), limits) == nil {
		t.Fatal("operator list accepted a specific user label")
	}
	limits.Methods = []string{"custom"}
	if err := ConfigureOffers(DefaultEconomics(), limits); err != nil || !withinOfferLimits(payload, 100) {
		t.Fatal("operator could not enable named methods", err)
	}
	if ConfigureOfferWindows(WindowConfig{Methods: map[string]SpeedClass{option.Method: SpeedInstant}}, limits) == nil {
		t.Fatal("operator speed override accepted a specific user label")
	}
	if err := ConfigureOfferWindows(WindowConfig{Methods: map[string]SpeedClass{"custom": SpeedInstant}}, limits); err != nil {
		t.Fatal(err)
	}
	menu := WindowPolicies()
	if len(menu) != 1 || menu[0].Method != "custom" || menu[0].Class != "instant" || draftOptionAllowed(option, "USD", nil) {
		t.Fatal("named option bypassed its catalog speed override")
	}
	option.Class, option.Seconds = SpeedInstant, int64(menu[0].Default)
	if !draftOptionAllowed(option, "USD", nil) {
		t.Fatal("advertised custom payment window rejected")
	}
}

func TestCustomPaymentProofsBindExactName(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	const id = "1b06c637-3c9b-40e0-b629-56c5b2c619de"
	d := TradeDetails{Generation: "generation", Reserve: EscrowReserve, MatchedAt: 1800000000,
		PaymentOptions: []PaymentOption{
			{Method: "custom:Plan A", Class: SpeedStandard, Seconds: 86400},
			{Method: "custom:Plan B", Class: SpeedStandard, Seconds: 86400},
		}, PaymentMethod: "custom:Plan B", PaymentReadyAt: 1800000100}
	if !slices.Equal(PaymentMethods(d.PaymentOptions), []string{"custom:Plan A", "custom:Plan B"}) {
		t.Fatal("public listing lost the signed names or order")
	}
	match, err := authority.SignMatch(t.Context(), id, d)
	if err != nil {
		t.Fatal(err)
	}
	timing, err := authority.SignTiming(t.Context(), id, d, d.PaymentReadyAt)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof, d.TimingProof, d.Deadline = &match, &timing, timing.Deadline
	if VerifyMatch(id, d, authority.PublicKey) != nil || VerifyTiming(id, d, authority.PublicKey) != nil {
		t.Fatal("original custom payment proofs did not verify")
	}
	d.PaymentMethod = d.PaymentOptions[0].Method
	d.TimingProof.Method = d.PaymentMethod
	if VerifyMatch(id, d, authority.PublicKey) == nil || VerifyTiming(id, d, authority.PublicKey) == nil {
		t.Fatal("a different named method with the same clock must not verify")
	}
}
