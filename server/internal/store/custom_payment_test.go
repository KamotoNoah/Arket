package store

import (
	"slices"
	"strings"
	"testing"
)

func TestCustomPaymentAlerts(t *testing.T) {
	rule := TelegramRule{Side: "either", Method: "custom"}
	p := TelegramPreferences{Offers: true, Rules: []TelegramRule{rule}}
	if !p.Valid() {
		t.Fatal("Custom is a valid filter")
	}
	p.Rules[0].Method = "custom:Example"
	if p.Valid() {
		t.Fatal("specific user labels are not catalog filters")
	}

	listing := telegramListing()
	if offer, ok := readTelegramOffer(listing, 99); !ok || offer.matches(rule) {
		t.Fatal("Custom matched a standard offer")
	}
	methods := []string{"custom:Example", "wise", "custom:https://example.org"}
	listing.ListingDisplay.Methods = slices.Clone(methods)
	offer, ok := readTelegramOffer(listing, 99)
	if !ok || !offer.matches(rule) || !offer.matches(TelegramRule{Side: "buy", Method: "wise"}) {
		t.Fatal("custom names did not match their category alongside a standard option")
	}
	if !slices.Equal(listing.ListingDisplay.Methods, methods) {
		t.Fatal("alert projection rewrote signed method names")
	}
	if body := offer.message("a1b2c3d4"); !strings.Contains(body, "\nCustom, Wise\n") {
		t.Fatal("alerts should show the generic category exactly once without arbitrary labels", body)
	}
}
