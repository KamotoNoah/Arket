package market

import (
	"testing"

	"arket/server/internal/wire"
)

func TestCustomEconomicsRoundingAndChange(t *testing.T) {
	e := wire.TradeEconomics{MinSats: 10_000, MaxSats: 1_000_000_000, DepositBps: 2000, MakerFeeBps: 150, TakerFeeBps: 200, SlashBps: 6500, SlashPlatformBps: 3500}
	if err := ValidateEconomics(e); err != nil {
		t.Fatal(err)
	}
	maxSats, maxFiat := "12000", "1200"
	trade := wire.Trade{Economics: &e, MakerRole: "seller", PrincipalSats: "12000", FiatMinor: maxFiat, MaximumSats: &maxSats, MaximumFiatMinor: &maxFiat}
	if got, err := SettlementAmounts(trade); err != nil || got != [3]int64{14160, 2220, 420} {
		t.Fatal(got, err)
	}
	for _, v := range []struct {
		chosen                 string
		peer, platform, change int64
	}{
		{"1200", 1014, 546, 840}, // full fill
		{"1001", 847, 455, 1098}, // 2002 matched, 1302 slashed, rounded in favor of the peer
		{"1", 613, 330, 1457},    // minimum spendable split
	} {
		trade.FiatMinor = v.chosen
		peer, platform, change, err := makerPenaltyAmounts(trade)
		if err != nil || peer != v.peer || platform != v.platform || change != v.change || peer+platform+change != 2400 {
			t.Fatalf("%s: %d/%d/%d %v", v.chosen, peer, platform, change, err)
		}
	}
	trade.PrincipalSats = "10001"
	maker, taker, err := TradeFees(trade)
	if err != nil || maker != 151 || taker != 201 {
		t.Fatal(maker, taker, err)
	}
	// Largest allowed inputs bound all multiplication before rounding.
	maxSats, maxFiat, trade.FiatMinor = "1000000000", "1000000000", "999999999"
	peer, platform, change, err := makerPenaltyAmounts(trade)
	if err != nil || peer+platform+change != 200_000_000 || change != 70_000_000 {
		t.Fatal(peer, platform, change, err)
	}
}

func TestOfferLimitsApplyOnlyToNewOffers(t *testing.T) {
	previous := offerLimits
	t.Cleanup(func() { offerLimits = previous })
	l := DefaultOfferLimits()
	l.MaxFiatMinor, l.MaxMethods = 100, 1
	l.Currencies, l.Methods = []string{"USD"}, []string{"wise"}
	if err := ConfigureOffers(DefaultEconomics(), l); err != nil {
		t.Fatal(err)
	}
	base := TradePayload{Currency: "USD", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}}, PublicDuration: l.MinListing}
	if !withinOfferLimits(base, 100) || withinOfferLimits(base, 101) {
		t.Fatal("fiat cap")
	}
	for _, change := range []func(*TradePayload){
		func(p *TradePayload) { p.Currency = "EUR" }, func(p *TradePayload) {
			p.PaymentOptions = []PaymentOption{{Method: "ach", Class: SpeedStandard, Seconds: 86400}}
		},
		func(p *TradePayload) { p.PremiumBps = l.MaxPremiumBps + 1 }, func(p *TradePayload) { p.PremiumBps = l.MinPremiumBps - 1 },
		func(p *TradePayload) { p.PublicDuration = l.MinListing - 60 }, func(p *TradePayload) { p.PublicDuration = l.MaxListing + 60 },
	} {
		copy := base
		change(&copy)
		if withinOfferLimits(copy, 100) {
			t.Fatal("accepted prohibited offer")
		}
	}
}
