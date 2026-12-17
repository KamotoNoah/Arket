package httpapi

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestMarketSettingsBindDraftAndSurviveReconfiguration(t *testing.T) {
	api, maker, _, old, _, _ := listedOffer(t, "seller")
	d, err := market.ReadDetails(old)
	if err != nil {
		t.Fatal(err)
	}
	original, limits := market.DefaultEconomics(), market.DefaultOfferLimits()
	t.Cleanup(func() {
		if err := market.ConfigureOffers(original, limits); err != nil {
			t.Error(err)
		}
	})
	custom := original
	custom.MinSats, custom.MaxSats = 200_000, 8_000_000
	custom.DepositBps, custom.MakerFeeBps, custom.TakerFeeBps = 800, 25, 75
	custom.SlashBps, custom.SlashPlatformBps = 6000, 2500
	rules := limits
	rules.DraftLifetime = 900
	rules.MaxMethods = 1
	rules.Methods = []string{"ach"}
	rules.MinListing, rules.DefaultListing, rules.MaxListing = 1800, 3600, 7200
	if err := market.ConfigureOffers(custom, rules); err != nil {
		t.Fatal(err)
	}
	cfg := api.walletNetworkCall()
	if cfg.Economics == nil || *cfg.Economics != custom || cfg.OfferLimits.DraftLifetime != 900 {
		t.Fatal("missing wallet terms")
	}
	raw, _ := json.Marshal(cfg)
	if strings.Contains(string(raw), "market_price_apis") || strings.Contains(string(raw), "yadio") {
		t.Fatal("wallet learned feed configuration")
	}

	// A listing below today's minimum remains visible with the
	// exact original fees, including on the lightweight public order book.
	prior, err := api.Store.Listing(t.Context(), old.Id)
	if err != nil || prior.Economics != nil || prior.MakerFeeSats != "500" || prior.MakerBondSats != "5000" {
		t.Fatal("changed older listing", err)
	}
	snapshot, err := api.Store.Snapshot(t.Context(), nil, true, "", false, "")
	if err != nil || len(snapshot.Trades) == 0 {
		t.Fatal("missing public listings", err)
	}

	draft := wire.Trade{Id: "23722b1e-5f5d-421b-b4fe-501589edfe31", Revision: "0"}
	d.Maker.Key = freshMakerKey(t)
	payload := market.TradePayload{
		MakerRole: "seller", Minimum: "6000000", Principal: "6000000", Fiat: "600000", Person: &d.Maker, Generation: d.Generation,
		PaymentOptions: fixturePaymentOptions("ach"), PublicDuration: 3600, LatestMatchAt: time.Now().Unix() + 4500,
	}
	maker.call(t, "command", tradeSigned(maker, draft, "draft", payload), 400, nil)
	tampered := custom
	tampered.SlashBps++
	payload.Economics = &tampered
	maker.call(t, "command", tradeSigned(maker, draft, "draft", payload), 400, nil)
	payload.Economics = &custom
	payload.PaymentOptions = fixturePaymentOptions("wise")
	maker.call(t, "command", tradeSigned(maker, draft, "draft", payload), 400, nil)
	payload.PaymentOptions = fixturePaymentOptions("ach")
	signed := tradeSigned(maker, draft, "draft", payload)
	var receipt wire.Receipt
	first := maker.call(t, "command", signed, 200, &receipt)
	terms, err := market.ReadDetails(receipt.Trade)
	if err != nil || terms.DraftExpiresAt < time.Now().Unix()+890 || terms.DraftExpiresAt > time.Now().Unix()+901 {
		t.Fatal("wrong draft expiration", err)
	}
	if err := market.ConfigureOffers(original, limits); err != nil {
		t.Fatal(err)
	}
	again := maker.call(t, "command", signed, 200, nil)
	if string(again) != string(first) {
		t.Fatal("retry repriced saved command")
	}
	for _, summary := range []bool{false, true} {
		saved, err := api.Store.Trade(t.Context(), []string{maker.actor}, draft.Id, summary)
		if err != nil || saved.Economics == nil || *saved.Economics != custom || saved.MakerBondSats != "480000" || saved.MakerFeeSats != "15000" || saved.TakerFeeSats != "45000" {
			t.Fatalf("lost draft terms on read, summary=%t, err=%v", summary, err)
		}
	}
	inspected, err := api.Store.PublicTrade(t.Context(), draft.Id)
	if err != nil {
		t.Fatal(err)
	}
	view := market.InspectTrade(inspected)
	if view.MakerFeeSats == nil || *view.MakerFeeSats != "15000" {
		t.Fatal("admin view used current fees")
	}
}
