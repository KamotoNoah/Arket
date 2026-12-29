package store

import (
	"os"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestTelegramOfferFanout(t *testing.T) {
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := t.Context()
	db, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Pool.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(db.InitializeSchema(ctx))
	tx, err := db.Pool.Begin(ctx)
	must(err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.telegram_subscriptions(account,version,preferences,chat_id)
		SELECT 'tg-fanout-'||lpad(n::text,3,'0'),'1',
		'{"offers":true,"rules":[{"side":"buy"},{"side":"either"}]}'::jsonb, 50000+n
		FROM generate_series(1,101) n`)
	must(err)
	listing := telegramListing()
	listing.Id, listing.Revision = "00000001-0000-4000-8000-000000000001", "1"
	*listing.ListingDisplay.PublicUntil = time.Now().Unix() + 3600
	e := telegramEvent{Seq: 1, TradeID: listing.Id, Revision: listing.Revision, Listing: &listing}
	after := ""
	for i, want := range []int{100, 101} {
		remaining := 100
		after, err = e.dispatch(ctx, tx, after, &remaining)
		must(err)
		if i == 0 && after != "tg-fanout-100" || i == 1 && after != "" {
			t.Fatalf("page %d stopped at account %q", i+1, after)
		}
		var count int
		must(tx.QueryRow(ctx, `SELECT count(*) FROM arket_v1.telegram_outbox WHERE account LIKE 'tg-fanout-%'`).Scan(&count))
		if count != want {
			t.Fatalf("page %d queued %d alerts, want %d", i+1, count, want)
		}
	}
}

func TestTelegramPreferences(t *testing.T) {
	rule := TelegramRule{Side: "either"}
	setup := func(r TelegramRule) TelegramPreferences {
		return TelegramPreferences{Offers: true, Rules: []TelegramRule{r}}
	}
	minimum, maximum, zero := -9999, 99900, 0
	if !(TelegramPreferences{}).Valid() || !(TelegramPreferences{Trades: true}).Valid() || !setup(rule).Valid() ||
		!setup(TelegramRule{Side: "sell", Currency: "JPY", Method: "wise", MinMinor: "1", MaxMinor: "1000000000", MinBps: &minimum, MaxBps: &maximum}).Valid() {
		t.Fatal("valid alert settings rejected")
	}
	if (TelegramPreferences{Offers: true}).Valid() {
		t.Fatal("enabling offers with no rules should require an explicit rule")
	}
	p := setup(rule)
	for len(p.Rules) < 8 {
		p.Rules = append(p.Rules, rule)
	}
	if !p.Valid() {
		t.Fatal("eight rules must fit")
	}
	p.Rules = append(p.Rules, rule)
	if p.Valid() {
		t.Fatal("accepted more than eight rules")
	}
	tooLow, tooHigh := minimum-1, maximum+1
	for _, invalid := range []TelegramRule{
		{}, {Side: "buyer"}, {Side: "sell", Currency: "XYZ"}, {Side: "buy", Method: "unknown"},
		{Side: "buy", Method: "cash"},
		{Side: "buy", MinMinor: "1"}, {Side: "either", MaxMinor: "100"},
		{Side: "buy", Currency: "USD", MinMinor: "200", MaxMinor: "199"},
		{Side: "buy", Currency: "USD", MaxMinor: "1000000001"},
		{Side: "buy", Currency: "USD", MinMinor: "0"},
		{Side: "buy", Currency: "USD", MinMinor: "01"},
		{Side: "buy", Currency: "USD", MinMinor: "1.0"},
		{Side: "buy", MinBps: &tooLow}, {Side: "buy", MaxBps: &tooHigh},
		{Side: "sell", MinBps: &zero, MaxBps: &minimum},
	} {
		if setup(invalid).Valid() {
			t.Errorf("accepted invalid rule %+v", invalid)
		}
	}
}

func telegramListing() wire.Trade {
	expiry, bps := int64(100), -125
	low, high := "1000", "5000"
	return wire.Trade{State: "listed", FiatCurrency: "EUR", FiatMinor: high, MakerRole: "seller",
		MaximumFiatMinor: &high, ListingDisplay: &wire.ListingDisplay{
			MinimumFiat: &low, PublicUntil: &expiry, PremiumBps: &bps, Methods: []string{"wise", "sepa"},
		}}
}

func TestTelegramOfferMatching(t *testing.T) {
	listed := telegramListing()
	listed.ListingDisplay = nil
	market.PutDetails(&listed, market.TradeDetails{
		MinimumFiat: "1000", PublicUntil: 100, PremiumBps: -125,
		PaymentOptions: []market.PaymentOption{
			{Method: "wise", Class: market.SpeedInstant, Seconds: 21600},
			{Method: "sepa", Class: market.SpeedStandard, Seconds: 172800},
		},
	})
	trade, err := listingSummary(listed)
	if err != nil || trade.Details != nil {
		t.Fatal("invalid public listing", err)
	}
	o, ok := readTelegramOffer(trade, 99)
	if !ok {
		t.Fatal("rejected a current offer")
	}
	at, below, above, zero := -125, -126, -124, 0
	for _, tc := range []struct {
		rule TelegramRule
		want bool
	}{
		{TelegramRule{Side: "either"}, true},
		{TelegramRule{Side: "buy", Currency: "EUR", Method: "sepa", MinMinor: "5000", MinBps: &at, MaxBps: &at}, true},
		{TelegramRule{Side: "buy", Currency: "EUR", MaxMinor: "1000", MaxBps: &zero}, true},
		{TelegramRule{Side: "buy", Method: "wise", Currency: "EUR", MinMinor: "1111", MaxMinor: "1111"}, true},
		{TelegramRule{Side: "buy", Currency: "EUR", MinMinor: "5001"}, false},
		{TelegramRule{Side: "buy", Currency: "EUR", MaxMinor: "999"}, false},
		{TelegramRule{Side: "buy", Currency: "USD"}, false},
		{TelegramRule{Side: "buy", Method: "cashapp"}, false},
		{TelegramRule{Side: "sell"}, false},
		{TelegramRule{Side: "either", MaxBps: &below}, false},
		{TelegramRule{Side: "either", MinBps: &above}, false},
	} {
		if o.matches(tc.rule) != tc.want {
			t.Errorf("got wrong match for %+v", tc.rule)
		}
	}
	if market.PaymentMethodName("unknown") != "" {
		t.Fatal("unexpected catalog label for an unknown method")
	}
	message := o.message("a1b2c3d4")
	for _, part := range []string{"Buy BTC", "10.00–50.00 EUR", "Wise, SEPA transfer", "-1.25%", "a1b2c3d4"} {
		if !strings.Contains(message, part) {
			t.Errorf("missing %q in %q", part, message)
		}
	}
	trade.MakerRole, trade.FiatCurrency = "buyer", "JPY"
	trade.MaximumFiatMinor, trade.ListingDisplay.MinimumFiat, trade.ListingDisplay.PremiumBps = nil, nil, nil
	trade.ListingDisplay.PublicUntil = nil
	o, ok = readTelegramOffer(trade, 99)
	if !ok || !o.matches(TelegramRule{Side: "sell", MaxBps: &zero}) || !strings.Contains(o.message("a1b2c3d4"), "5000 JPY · Market price") {
		t.Fatal("incorrect fixed amount, taker side or zero premium")
	}
}

func TestTelegramAmazonFilterPreservesRegion(t *testing.T) {
	trade := telegramListing()
	trade.ListingDisplay.Methods = []string{"amazon-giftcard-de"}
	o, ok := readTelegramOffer(trade, 99)
	if !ok || !strings.Contains(o.message("a1b2c3d4"), "Amazon DE Gift Card") {
		t.Fatal("missing gift card region in the offer alert")
	}
	for method, want := range map[string]bool{
		"amazon-giftcard": true, "amazon-giftcard-de": true, "amazon-giftcard-uk": false, "ebay-giftcard": false,
	} {
		if o.matches(TelegramRule{Side: "either", Method: method}) != want {
			t.Errorf("wrong match for %s", method)
		}
	}
}

func TestTelegramSkipBadListings(t *testing.T) {
	for _, alter := range []func(*wire.Trade){
		func(v *wire.Trade) { v.State = "paused" },
		func(v *wire.Trade) { v.ListingDisplay = nil },
		func(v *wire.Trade) { *v.ListingDisplay.PublicUntil = 99 },
		func(v *wire.Trade) { v.ListingDisplay.Methods = []string{"unknown"} },
		func(v *wire.Trade) { *v.ListingDisplay.MinimumFiat = "5100" },
		func(v *wire.Trade) { v.FiatCurrency = "See malicious link" },
		func(v *wire.Trade) { *v.ListingDisplay.PremiumBps = -10000 },
	} {
		v := telegramListing()
		alter(&v)
		if _, ok := readTelegramOffer(v, 99); ok {
			t.Error("accepted an expired or malformed listing")
		}
	}
}

func TestTelegramStatusMessages(t *testing.T) {
	for _, tc := range []struct{ action, state, want string }{
		{"publish", "listed", "live"}, {"publish", "paused", "could not"},
		{"match", "matched", "accepted"}, {"payout", "funded", "funded"},
		{"fund_manually", "matched", "fund your sale manually"},
		{"chat", "payment_sent", "New message from your trading partner."},
		{"complete", "matched", "maker locked"}, {"case_reply", "disputed", "arbiter replied"},
		{"paid", "payment_sent", "does not confirm receipt"},
		{"decline", "payment_sent", "declined"}, {"retract", "payment_sent", "withdrawn"},
		{"cancel_early", "refunding", "Check your deposit return"},
		{"refund", "refunding", "Returns are in progress"},
		{"dispute", "disputed", "dispute"}, {"ruling", "disputed", "ruling"},
		{"escrow_follow_up", "adjudicating", "attention"},
		{"contribution_returned", "refunding", "Compensation settles separately"},
		{"return_follow_up", "refunding", "approve a batch return"},
		{"open_bitcoin", "disputed", "unilateral exit"},
		{"review", "disputed", "renewed"}, {"review", "withdrawn", "returned"},
		{"review", "refunded", "returns"},
		{"complete", "resolved", "resolved"}, {"complete", "completed", "completed"},
		{"complete", "refunded", "returns"}, {"withdraw", "withdrawn", "returned"},
		{"withdraw", "paused", "Offer paused. Check your deposit return"},
		{"withdraw", "withdrawing", "return is in progress"},
	} {
		if text := telegramStatus(tc.action, tc.state); !strings.Contains(text, tc.want) {
			t.Errorf("%s/%s gave %q", tc.action, tc.state, text)
		}
	}
	for _, action := range []string{"standing", "prepared", "funding", "unknown"} {
		if telegramStatus(action, "payment_sent") != "" {
			t.Errorf("a %s event looked like a payment report", action)
		}
	}
	for _, action := range []string{"pair_bond", "review", "maker_penalty", "case_reply", "withdraw"} {
		if telegramStatus(action, "matched") != "" {
			t.Errorf("a %s event looked like confirmed funding", action)
		}
	}
}
