package market

import (
	"arket/server/internal/wire"
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestContributionAllocations(t *testing.T) {
	max := "200000"
	trade := wire.Trade{PrincipalSats: "100001", MaximumSats: &max}
	rows := Allocation{{"principal", Shares{6000, 3500, 500}}, {"maker_bond", Shares{6000, 3500, 500}}, {"taker_bond", Shares{6000, 3500, 500}}}
	amounts, err := AllocateContributions(trade, rows)
	if err != nil || amounts != ([3]int64{69002, 40250, 5750}) {
		t.Fatalf("row rounding: %v %v", amounts, err)
	}
	for _, invalid := range []Allocation{rows[:2], {rows[0], rows[0], rows[2]}, {{"principal", Shares{6001, 3500, 500}}, rows[1], rows[2]}} {
		if _, err := AllocateContributions(trade, invalid); err == nil {
			t.Fatal("invalid matrix accepted")
		}
	}
	max = "100000"
	trade.PrincipalSats = max
	for i := range rows {
		rows[i].Shares = Shares{30, 9970, 0}
	}
	amounts, err = AllocateContributions(trade, rows)
	if err != nil || amounts[0] != 330 {
		t.Fatalf("partial dust was rejected: %v %v", amounts, err)
	}
	for i := range rows {
		rows[i].Shares = Shares{29, 9971, 0}
	}
	if _, err = AllocateContributions(trade, rows); err == nil {
		t.Fatal("combined dust accepted")
	}
	for i := range rows {
		rows[i].Shares = Shares{0, 0, 10000}
	}
	amounts, err = AllocateContributions(trade, rows)
	if err != nil || amounts != ([3]int64{0, 0, 110000}) {
		t.Fatal("full arbitration award changed")
	}
}

func TestCurrencyRangeFixesRateAtAcceptanceAndRetainsPublicationBond(t *testing.T) {
	authority, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	published, _ := authority.SignRate(context.Background(), wire.ExchangeRate{Currency: "EUR", Rate: "100000", AsOf: time.Now().UTC().Format(time.RFC3339Nano), Source: wire.MarketRateSource})
	accepted, _ := authority.SignRate(context.Background(), wire.ExchangeRate{Currency: "EUR", Rate: "80000", AsOf: published.AsOf, Source: wire.MarketRateSource})
	if err = VerifyRate(accepted, authority.PublicKey, true); err != nil {
		t.Fatal(err)
	}
	changed := accepted
	changed.Rate = "90000"
	if VerifyRate(changed, authority.PublicKey, true) == nil {
		t.Fatal("changed rate acquired valid consent")
	}
	changed = accepted
	changed.Source = "provider"
	changed, err = authority.SignRate(t.Context(), changed)
	if err != nil || VerifyRate(changed, authority.PublicKey, false) == nil {
		t.Fatal("accepted a signed rate with a different source", err)
	}
	minimum, maximum, fiat := "100000", "5000000", "400001"
	d := TradeDetails{MinimumFiat: "10000", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: 21600}}, PublicDuration: 86400, PaymentMethod: "wise", Rate: published, AcceptedRate: &accepted}
	encoded, _ := json.Marshal(d)
	raw := string(encoded)
	offer := wire.Trade{FiatCurrency: "EUR", Details: &raw, MinimumSats: &minimum, MaximumSats: &maximum, MaximumFiatMinor: &fiat}
	selected, err := SelectAmount(offer, "12000")
	if err != nil || selected.FiatMinor != "12000" || selected.PrincipalSats != "150000" || selected.MakerBondSats != "250000" || selected.TakerBondSats != "7500" {
		t.Fatalf("acceptance changed terms: %#v %v", selected, err)
	}
	if _, err = SelectAmount(offer, "400001"); err == nil {
		t.Fatal("selection escaped the beta satoshi limit")
	}
	old := accepted
	old.AsOf = "2020-01-01T09:00:00.100+09:00"
	old, err = authority.SignRate(t.Context(), old)
	if err != nil {
		t.Fatal(err)
	}
	d.AcceptedRate = &old
	PutDetails(&offer, d)
	stored, err := ReadDetails(offer)
	if err != nil || stored.AcceptedRate == nil || *stored.AcceptedRate != old {
		t.Fatal("stored quote changed the signed timestamp", err)
	}
	if VerifyRate(*stored.AcceptedRate, authority.PublicKey, true) == nil || VerifyRate(*stored.AcceptedRate, authority.PublicKey, false) != nil {
		t.Fatal("freshness changed exact retained consent")
	}
}
func TestRangeSelectionRetainsMakerMaximumDeposit(t *testing.T) {
	minimum, maximum, fiat := "100000", "200000", "20000"
	raw, _ := json.Marshal(TradeDetails{MinimumFiat: "10000", Rate: wire.ExchangeRate{Currency: "USD", Rate: "100000"}})
	details := string(raw)
	template := wire.Trade{FiatCurrency: "USD", Details: &details, PolicyId: PolicyID, PrincipalSats: maximum, MinimumSats: &minimum, MaximumSats: &maximum, MaximumFiatMinor: &fiat}
	selected, err := SelectAmount(template, "12346")
	if err != nil || selected.MakerBondSats != "10000" || selected.TakerBondSats != "6173" || selected.FiatMinor != "12346" || selected.MakerFeeSats != "618" || selected.TakerFeeSats != "1235" {
		t.Fatalf("changed range terms: %#v %v", selected, err)
	}
	for _, amount := range []string{"9999", "20001", "1.5"} {
		if _, e := SelectAmount(template, amount); e == nil {
			t.Fatal("out-of-range selection accepted")
		}
	}
}

func TestRepricedSellerMakerSettlementDust(t *testing.T) {
	maximum := "22000"
	trade := wire.Trade{MakerRole: "seller", MaximumSats: &maximum, PrincipalSats: "160000"}
	if amounts, err := SettlementAmounts(trade); err == nil || amounts[1] != 300 {
		t.Fatalf("accepted a 300-sat seller payout: %v %v", amounts, err)
	}
	trade.PrincipalSats = "154000"
	if amounts, err := SettlementAmounts(trade); err != nil || amounts[1] != 330 {
		t.Fatalf("rejected a 330-sat seller payout: %v %v", amounts, err)
	}
	trade.MakerRole = "buyer"
	trade.PrincipalSats = "160000"
	if _, err := SettlementAmounts(trade); err != nil {
		t.Fatalf("a buyer's bond and principal share an output: %v", err)
	}
}

func TestPostedMakerPenalty(t *testing.T) {
	maximum, fiat := "105531", "5000"
	trade := wire.Trade{MaximumSats: &maximum, MaximumFiatMinor: &fiat, PrincipalSats: "106497"}
	for amount, want := range map[string]int64{"5000": 5277, "4999": 4947, "2500": 2638} {
		trade.FiatMinor = amount
		if got := makerPenalty(trade); got != want {
			t.Fatalf("fiat %s: got %d, want %d", amount, got, want)
		}
	}
}
