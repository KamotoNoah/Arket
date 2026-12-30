package httpapi

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"testing"
	"time"

	"arket/server/internal/store"
	"arket/server/internal/wire"
)

func telegramSigned(b *browser, req store.TelegramRequest) alertProof {
	raw, _ := json.Marshal(req)
	p := alertProof{Account: hex.EncodeToString(b.standingKey.Public().(ed25519.PublicKey)), At: time.Now().Unix(), Request: string(raw)}
	p.Signature = hex.EncodeToString(ed25519.Sign(b.standingKey, p.bytes("arket.telegram.v1", fixtureService.Hex(), b.channel.Hex(), b.actor)))
	return p
}

func telegramCall(t *testing.T, b *browser, req store.TelegramRequest, want int) store.TelegramStatus {
	t.Helper()
	var status store.TelegramStatus
	b.call(t, "telegram", telegramSigned(b, req), want, &status)
	return status
}

func testLinkTelegram(t *testing.T, b *browser, chat, offset int64, preferences *store.TelegramPreferences) store.TelegramStatus {
	t.Helper()
	ctx, db := t.Context(), b.api.Store
	link := telegramCall(t, b, store.TelegramRequest{Action: "link", Preferences: preferences}, 200)
	token, found := strings.CutPrefix(link.Link, "https://t.me/ArketFixtureBot?start=")
	if !found || len(token) != 43 || link.Linked || link.ExpiresAt <= time.Now().Unix() {
		t.Fatal("invalid link")
	}
	status := telegramCall(t, b, store.TelegramRequest{Action: "status"}, 200)
	if status.Link != "" || status.Version != link.Version || status.ExpiresAt != link.ExpiresAt {
		t.Fatal("pending link not recoverable or token leaked")
	}
	if err := db.TelegramUpdate(ctx, offset, chat, "start", token); err != nil {
		t.Fatal(err)
	}
	d, err := db.TelegramNext(ctx)
	if err != nil || d == nil || d.ChatID != chat || d.TradeID != "" {
		t.Fatal("missing confirmation", err)
	}
	code := regexp.MustCompile(`\b[0-9]{6}\b`).FindString(d.Text)
	if code == "" {
		t.Fatal("no code")
	}
	if err = db.TelegramResult(ctx, d.ID, "sent", 0); err != nil {
		t.Fatal(err)
	}
	if err = db.TelegramUpdate(ctx, offset, chat, "stop", ""); err != nil {
		t.Fatal(err)
	}
	if got, err := db.TelegramOffset(ctx); err != nil || got != offset {
		t.Fatal("update replay", err)
	}
	save := store.TelegramRequest{Action: "save", Version: status.Version, Preferences: preferences, Code: "bad"}
	telegramCall(t, b, save, 409)
	save.Code = code
	result := telegramCall(t, b, save, 200)
	if !result.Linked || result.Version == link.Version || result.Link != "" || result.ExpiresAt != 0 {
		t.Fatal("failed to confirm")
	}
	telegramCall(t, b, save, 409)
	delivery, err := db.TelegramNext(ctx)
	if err != nil || delivery == nil || delivery.ChatID != chat || delivery.TradeID != "" || !strings.Contains(delivery.Text, "connected") {
		t.Fatal("no welcome", err)
	}
	if err = db.TelegramResult(ctx, delivery.ID, "sent", 0); err != nil {
		t.Fatal(err)
	}
	return result
}

func TestTelegramPrivateSettingsAndDelivery(t *testing.T) {
	db, server := setup(t)
	b, other := newBrowser(t, server), newBrowser(t, server)
	ctx := t.Context()
	status := store.TelegramRequest{Action: "status"}
	if telegramCall(t, b, status, 200).Available {
		t.Fatal("bot enabled without configuration")
	}
	telegramCall(t, b, store.TelegramRequest{Action: "link"}, 409)
	b.api.TelegramUsername = func() string { return "ArketFixtureBot" }
	proof := telegramSigned(b, status)
	other.call(t, "telegram", proof, 403, nil)
	proof.Request = `{"action":"link"}`
	b.call(t, "telegram", proof, 403, nil)
	proof = telegramSigned(b, status)
	proof.Account = other.actor
	b.call(t, "telegram", proof, 403, nil)
	if err := db.BindTelegramBot(ctx, "123"); err != nil {
		t.Fatal(err)
	}
	rule := store.TelegramRule{Side: "buy", Currency: "USD", Method: "wise", MinMinor: "10000", MaxMinor: "13000"}
	prefs := &store.TelegramPreferences{Trades: true, Offers: true, Rules: []store.TelegramRule{rule, rule}}
	id := "00000000-0000-4000-8000-000000000001"
	// A pre-subscription event cannot be delivered later.
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE arket_v1.trades SET revision=2 WHERE id=$1`, id)
	maker := strings.Repeat("a", 64)
	exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,action,state,audience)
 VALUES('trade_changed',$1,1,'paid','payment_sent',ARRAY[$2])`, id, maker)
	owner := testLinkTelegram(t, b, 101, 2, prefs)
	if err := db.BindTelegramBot(ctx, "456"); err == nil {
		t.Fatal("accepted unrelated bot")
	}
	viewer := testLinkTelegram(t, other, 202, 3, prefs)
	// Populate the same authenticated projection used by recent trades.
	account := telegramSigned(b, status).Account
	if _, err := db.SaveCoordinatorRecovery(ctx, wire.StoredCoordinatorRecovery{Recovery: wire.CoordinatorRecovery{Account: account, Actor: maker, TradeId: id}}); err != nil {
		t.Fatal(err)
	}
	summary := wire.Trade{Id: id, Revision: "2", State: "listed", MakerRole: "seller", FiatMinor: "12500", FiatCurrency: "USD", ListingDisplay: &wire.ListingDisplay{Methods: []string{"wise"}}}
	exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,action,state,audience,listing) VALUES
 ('trade_changed',$1,2,'publish','listed',ARRAY[$2],NULL),('listing_changed',$1,2,NULL,NULL,NULL,$3),
 ('trade_changed',$1,3,'paid','payment_sent',ARRAY[$2],NULL),('chat_changed',$1,4,'chat','payment_sent',ARRAY[$2],NULL),
 ('trade_changed',$1,5,'dispute','disputed',ARRAY['different'],NULL)`, id, maker, summary)
	// A fresh process must pick up the committed events without either session.
	exec(`DELETE FROM arket_v1.sessions`)
	fresh := &store.Store{Pool: db.Pool}
	for range 2 {
		if _, err := fresh.DispatchTelegramEvents(ctx); err != nil {
			t.Fatal(err)
		}
	}
	var offers, private int
	for range 5 {
		exec(`UPDATE arket_v1.telegram_outbox SET available_at=now()`)
		d, err := fresh.TelegramNext(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if d == nil {
			break
		}
		if strings.Contains(d.Text, "New offer") {
			if d.ChatID != 202 || d.TradeID != "" || !strings.Contains(d.Text, "Find offer 000001 in Arket.") || !strings.Contains(d.Text, "125.00 USD") || !strings.Contains(d.Text, "Wise") {
				t.Fatal("offer misdirected")
			}
			offers++
		} else {
			if d.ChatID != 101 || d.TradeID != id || !strings.HasPrefix(d.Text, "Trade 000001\n") || strings.Contains(d.Text, "dispute") || strings.Contains(d.Text, "chat") {
				t.Fatal("private event misdirected")
			}
			if strings.Contains(d.Text, "reported") {
				private++
			}
		}
		if err = fresh.TelegramResult(ctx, d.ID, "sent", 0); err != nil {
			t.Fatal(err)
		}
	}
	if offers != 1 || private != 1 {
		t.Fatalf("offers %d, payment reports %d", offers, private)
	}
	test := store.TelegramRequest{Action: "test", Version: viewer.Version}
	otherAccount := telegramSigned(other, status).Account
	if _, err := fresh.TelegramSettings(ctx, otherAccount, "ArketFixtureBot", test); err != nil {
		t.Fatal(err)
	}
	d, err := fresh.TelegramNext(ctx)
	if err != nil || d == nil || d.ChatID != 202 {
		t.Fatal("test delivery missing", err)
	}
	if err = fresh.TelegramResult(ctx, d.ID, "retry", 60*time.Second); err != nil {
		t.Fatal(err)
	}
	if next, err := fresh.TelegramNext(ctx); err != nil || next != nil {
		t.Fatal("retry ignored backoff", err)
	}
	if err = fresh.TelegramUpdate(ctx, 4, 202, "blocked", ""); err != nil {
		t.Fatal(err)
	}
	if v, err := fresh.TelegramSettings(ctx, otherAccount, "", status); err != nil || v.Linked {
		t.Fatal("blocked chat retained")
	}
	if _, err := fresh.TelegramSettings(ctx, account, "", store.TelegramRequest{Action: "disconnect", Version: owner.Version}); err != nil {
		t.Fatal(err)
	}
	var remaining int
	for _, table := range []string{"telegram_outbox", "telegram_subscriptions", "telegram_participants"} {
		if err := db.Pool.QueryRow(ctx, "SELECT count(*) FROM arket_v1."+table).Scan(&remaining); err != nil || remaining != 0 {
			t.Fatal("disconnect retained records in", table, err)
		}
	}
}

func linkedOfflineTraders(t *testing.T, ids ...string) (*store.Store, func(string, ...any)) {
	t.Helper()
	db, server := setup(t)
	ctx := t.Context()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Pool.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	for i, chat := range []int64{101, 202} {
		b := newBrowser(t, server)
		b.api.TelegramUsername = func() string { return "ArketFixtureBot" }
		testLinkTelegram(t, b, chat, int64(i+1), &store.TelegramPreferences{Trades: true})
		account := telegramSigned(b, store.TelegramRequest{Action: "status"}).Account
		for _, id := range ids {
			r := wire.CoordinatorRecovery{TradeId: id, Account: account, Actor: b.actor}
			if _, err := db.SaveCoordinatorRecovery(ctx, wire.StoredCoordinatorRecovery{Recovery: r}); err != nil {
				t.Fatal(err)
			}
		}
		if i == 0 {
			exec(`UPDATE arket_v1.trades SET maker=$1`, b.actor)
		} else {
			exec(`UPDATE arket_v1.trades SET taker=$1`, b.actor)
		}
	}
	exec(`DELETE FROM arket_v1.sessions`)
	return &store.Store{Pool: db.Pool}, exec
}

func dispatchTelegram(t *testing.T, db *store.Store) {
	t.Helper()
	for {
		more, err := db.DispatchTelegramEvents(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if !more {
			return
		}
	}
}

func TestTelegramIndependentChannels(t *testing.T) {
	const trade = "00000000-0000-4000-8000-000000000001"
	const listing = "00000000-0000-4000-8000-000000000002"
	db, exec := linkedOfflineTraders(t, trade)
	ctx := t.Context()
	var account, version string
	if err := db.Pool.QueryRow(ctx, `SELECT account,version FROM arket_v1.telegram_subscriptions WHERE chat_id=101`).Scan(&account, &version); err != nil {
		t.Fatal(err)
	}
	save := func(trades bool) {
		t.Helper()
		prefs := &store.TelegramPreferences{Trades: trades, Offers: true, Rules: []store.TelegramRule{{Side: "either"}}}
		got, err := db.TelegramSettings(ctx, account, "ArketFixtureBot", store.TelegramRequest{Action: "save", Version: version, Preferences: prefs})
		if err != nil || got.Version == version {
			t.Fatalf("save preferences: %v", err)
		}
		version = got.Version
	}
	paid := func(revision int) {
		exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,action,state,audience)
			SELECT 'trade_changed',id,$2,'paid','payment_sent',ARRAY[maker] FROM arket_v1.trades WHERE id=$1`, trade, revision)
	}
	publish := func(revision string) {
		summary := wire.Trade{Id: listing, Revision: revision, State: "listed", MakerRole: "buyer", FiatMinor: "16600", FiatCurrency: "USD", ListingDisplay: &wire.ListingDisplay{Methods: []string{"wise"}}}
		exec(`UPDATE arket_v1.trades SET revision=$2::text::bigint WHERE id=$1`, listing, revision)
		exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,action,state,listing) VALUES
			('trade_changed',$1,$2::text::bigint,'publish','listed',NULL),('listing_changed',$1,$2::text::bigint,NULL,NULL,$3)`, listing, revision, summary)
	}
	check := func(text string) {
		t.Helper()
		exec(`UPDATE arket_v1.telegram_outbox SET available_at=now()`)
		d, err := db.TelegramNext(ctx)
		if err != nil || (text == "") != (d == nil) || d != nil && (d.ChatID != 101 || !strings.Contains(d.Text, text)) {
			t.Fatalf("want %q, got %+v, %v", text, d, err)
		}
		if d != nil {
			if err := db.TelegramResult(ctx, d.ID, "sent", 0); err != nil {
				t.Fatal(err)
			}
		}
	}
	paid(2)
	dispatchTelegram(t, db)
	paid(3)
	publish("2")
	save(true) // One queued, one waiting for dispatch. No historic offer.
	dispatchTelegram(t, db)
	check("reported payment")
	check("reported payment")
	check("")

	paid(4)
	publish("3")
	dispatchTelegram(t, db)
	save(false) // Drop the private alert but keep the unchanged offer subscription.
	paid(5)
	save(true)
	dispatchTelegram(t, db)
	check("New offer")
	check("")
}

func TestTelegramRechecksPromptsAndDeduplicatesWithdrawals(t *testing.T) {
	const id = "00000000-0000-4000-8000-000000000001"
	db, exec := linkedOfflineTraders(t, id)
	ctx := t.Context()
	emit := func(action, state string) {
		t.Helper()
		exec(`WITH changed AS (UPDATE arket_v1.trades SET state=$3,revision=revision+1,
			details='{"fundingDeadline":4102444800,"deadline":4102444800}' WHERE id=$1 RETURNING *)
			INSERT INTO arket_v1.events(kind,trade_id,revision,action,state,audience)
			SELECT 'trade_changed',id,revision,$2,state,ARRAY[maker] FROM changed`, id, action, state)
		dispatchTelegram(t, db)
	}
	empty := func() {
		t.Helper()
		exec(`UPDATE arket_v1.telegram_outbox SET available_at=now()`)
		if d, err := db.TelegramNext(ctx); err != nil || d != nil {
			t.Fatal("stale or duplicate prompt", d, err)
		}
	}
	for _, tc := range []struct{ action, state, change string }{
		{"fund_manually", "matched", "revision=revision+1"},
		{"fund_manually", "matched", `details='{"fundingDeadline":1}'`},
		{"payout", "funded", "state='cancelling'"},
		{"payout", "funded", `details='{"deadline":1}'`},
	} {
		emit(tc.action, tc.state)
		d, err := db.TelegramNext(ctx)
		if err != nil || d == nil || d.TradeID != id || d.ChatID != 101 {
			t.Fatalf("missing %s: %+v, %v", tc.action, d, err)
		}
		if err = db.TelegramResult(ctx, d.ID, "retry", time.Minute); err != nil {
			t.Fatal(err)
		}
		exec("UPDATE arket_v1.trades SET "+tc.change+" WHERE id=$1", id)
		empty()
	}
	emit("withdraw", "withdrawing")
	d, err := db.TelegramNext(ctx)
	if err != nil || d == nil || !strings.Contains(d.Text, "return is in progress") {
		t.Fatal("missing initial return", d, err)
	}
	if err = db.TelegramResult(ctx, d.ID, "sent", 0); err != nil {
		t.Fatal(err)
	}
	emit("withdraw", "withdrawing")
	empty()
}

func TestTelegramPaymentReadySupersedesPairing(t *testing.T) {
	const id = "00000000-0000-4000-8000-000000000001"
	db, exec := linkedOfflineTraders(t, id)
	ctx := t.Context()
	exec(`UPDATE arket_v1.trades SET state='matched',revision=3,details='{"makerBondPaired":true}' WHERE id=$1`, id)
	exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,audience)
		SELECT 'trade_changed',id,revision,maker,'complete',state,ARRAY[maker,taker] FROM arket_v1.trades WHERE id=$1`, id)
	dispatchTelegram(t, db)
	var chat int64
	if err := db.Pool.QueryRow(ctx, `UPDATE arket_v1.telegram_outbox SET available_at=now()+interval '1 hour'
		WHERE event_key LIKE 'pairing:%' RETURNING chat_id`).Scan(&chat); err != nil || chat != 202 {
		t.Fatal("missing delayed invitation", chat, err)
	}
	exec(`UPDATE arket_v1.trades SET state='funded',revision=4,details='{"deadline":4102444800}' WHERE id=$1`, id)
	exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,audience)
		SELECT 'trade_changed',id,revision,taker,'payout',state,ARRAY[maker,taker] FROM arket_v1.trades WHERE id=$1`, id)
	dispatchTelegram(t, db)
	want := map[int64]bool{101: true, 202: true}
	for len(want) > 0 {
		d, err := db.TelegramNext(ctx)
		if err != nil || d == nil || !want[d.ChatID] || d.TradeID != id || !strings.Contains(d.Text, "ready for payment") {
			t.Fatal("expected prompt payment readiness", d, err)
		}
		delete(want, d.ChatID)
		if err = db.TelegramResult(ctx, d.ID, "sent", 0); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTelegramOfflineFundingAndCaseReplies(t *testing.T) {
	const sellerMaker = "00000000-0000-4000-8000-000000000001"
	const buyerMaker = "00000000-0000-4000-8000-000000000002"
	fresh, exec := linkedOfflineTraders(t, sellerMaker, buyerMaker)
	ctx := t.Context()
	next := func(chat int64, text string) {
		t.Helper()
		exec(`UPDATE arket_v1.telegram_outbox SET available_at=now()`)
		d, err := fresh.TelegramNext(ctx)
		if err != nil || d == nil || d.ChatID != chat || d.TradeID != sellerMaker || d.Text != text {
			t.Fatalf("expected alert for %d %q, got %+v, %v", chat, text, d, err)
		}
		if err := fresh.TelegramResult(ctx, d.ID, "sent", 0); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE arket_v1.trades SET state='matched',revision=3,details='{"makerBondPaired":true}'`)
	exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,audience)
		SELECT 'trade_changed',id,2,maker,'pair_bond',state,ARRAY[maker,taker] FROM arket_v1.trades`)
	exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,audience)
		SELECT 'trade_changed',id,3,maker,'complete',state,ARRAY[maker,taker] FROM arket_v1.trades ORDER BY id`)
	dispatchTelegram(t, fresh)
	// The second buyer opened the payment window before the invitation was sent.
	exec(`UPDATE arket_v1.trades SET state='funded',revision=4 WHERE id=$1`, buyerMaker)
	next(202, "Trade 000001\nThe maker locked their funds. Check the trade in Arket.")
	exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,audience)
		SELECT 'chat_changed',id,5,'arbiter','case_reply','disputed',ARRAY[maker] FROM arket_v1.trades WHERE id=$1`, sellerMaker)
	dispatchTelegram(t, fresh)
	next(101, "Trade 000001\nThe arbiter replied to you. Open Arket to read the reply.")
	if d, err := fresh.TelegramNext(ctx); err != nil || d != nil {
		t.Fatal("unexpected duplicate or stale alert", d, err)
	}
}

func TestTelegramOfflineTraderChat(t *testing.T) {
	const first = "00000000-0000-4000-8000-000000000001"
	const second = "00000000-0000-4000-8000-000000000002"
	db, exec := linkedOfflineTraders(t, first, second)
	ctx := t.Context()
	exec(`UPDATE arket_v1.trades SET state='funded'`)
	start := time.Now().Truncate(time.Second).Add(-time.Hour)
	send := func(id string, elapsed int, maker, both bool) {
		t.Helper()
		exec(`INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,audience,occurred_at)
			SELECT 'chat_changed',id,$2,CASE WHEN $3 THEN maker ELSE taker END,'chat',state,
				CASE WHEN $4 THEN ARRAY[maker,taker] ELSE ARRAY[maker] END,$5
			FROM arket_v1.trades WHERE id=$1`, id, 100+elapsed, maker, both, start.Add(time.Duration(elapsed)*time.Second))
	}
	dispatch := func() {
		t.Helper()
		if _, err := db.DispatchTelegramEvents(ctx); err != nil {
			t.Fatal(err)
		}
	}
	check := func(chat int64, id string) {
		t.Helper()
		// Per-chat delivery backoff must not conceal a duplicate.
		exec(`UPDATE arket_v1.telegram_outbox SET available_at=now()`)
		d, err := db.TelegramNext(ctx)
		if chat == 0 {
			if d != nil || err != nil {
				t.Fatalf("unexpected alert %+v, %v", d, err)
			}
			return
		}
		want := "Trade " + id[len(id)-6:] + "\nNew message from your trading partner."
		if err != nil || d == nil || d.ChatID != chat || d.TradeID != id || d.Text != want {
			t.Fatalf("expected alert for %d %q, got %+v, %v", chat, want, d, err)
		}
		if err = db.TelegramResult(ctx, d.ID, "sent", 0); err != nil {
			t.Fatal(err)
		}
	}
	send(first, 0, true, true)
	send(first, 250, false, true) // A reply resets the clock even if it was silent.
	send(first, 550, true, true)  // Exactly five minutes stays quiet.
	dispatch()
	check(202, first)
	check(0, "")
	db = &store.Store{Pool: db.Pool} // Carry the gap across a dispatcher restart.
	send(first, 840, false, true)
	send(second, 841, true, true) // Separate conversation.
	send(first, 1141, false, true)
	dispatch()
	dispatch()
	check(202, second)
	check(101, first)
	check(0, "")

	send(first, 1500, true, false) // The recipient was outside the recorded audience.
	dispatch()
	check(0, "")
	send(first, 1900, true, true)
	dispatch()
	exec(`UPDATE arket_v1.trades SET state='completed' WHERE id=$1`, first)
	check(0, "") // Closed while waiting for delivery.
}

func TestTelegramPairingExpiryAndStop(t *testing.T) {
	db, server := setup(t)
	b := newBrowser(t, server)
	b.api.TelegramUsername = func() string { return "ArketFixtureBot" }
	ctx := t.Context()
	prefs := &store.TelegramPreferences{Trades: true}
	link := func(offset int64) store.TelegramStatus {
		t.Helper()
		request := store.TelegramRequest{Action: "link", Preferences: prefs}
		status := telegramCall(t, b, request, 200)
		request.Version = status.Version
		telegramCall(t, b, request, 409)
		_, token, _ := strings.Cut(status.Link, "?start=")
		if err := db.TelegramUpdate(ctx, offset, 4321, "start", token); err != nil {
			t.Fatal(err)
		}
		return status
	}
	pending := link(1)
	for range 5 {
		telegramCall(t, b, store.TelegramRequest{Action: "save", Version: pending.Version, Preferences: prefs, Code: "xxxxxx"}, 409)
	}
	if v := telegramCall(t, b, store.TelegramRequest{Action: "status"}, 200); v.Version != "" {
		t.Fatal("code still pending after five failed attempts")
	}
	pending = link(2)
	if _, err := db.Pool.Exec(ctx, `UPDATE arket_v1.telegram_subscriptions SET expires_at=now()-interval '1 minute'`); err != nil {
		t.Fatal(err)
	}
	if next, err := db.TelegramNext(ctx); err != nil || next != nil {
		t.Fatal("expired confirmation code reached delivery")
	}
	telegramCall(t, b, store.TelegramRequest{Action: "save", Version: pending.Version, Preferences: prefs, Code: "123456"}, 409)
	active := testLinkTelegram(t, b, 4321, 3, prefs)
	telegramCall(t, b, store.TelegramRequest{Action: "test", Version: active.Version}, 200)
	telegramCall(t, b, store.TelegramRequest{Action: "test", Version: active.Version}, 409)
	if err := db.TelegramUpdate(ctx, 4, 4321, "stop", ""); err != nil {
		t.Fatal(err)
	}
	if v := telegramCall(t, b, store.TelegramRequest{Action: "status"}, 200); v.Linked || v.Version != "" {
		t.Fatal("stop did not unlink")
	}
	d, err := db.TelegramNext(ctx)
	if err != nil || d == nil || !strings.HasPrefix(d.Text, "Disconnected") {
		t.Fatal("stop did not cancel queued delivery", err)
	}
}
