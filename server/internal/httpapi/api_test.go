package httpapi

import (
	"arket/server/internal/deployment"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fiatjaf.com/nostr"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestLiveWalletFeatures(t *testing.T) {
	config := (&API{}).walletNetworkCall()
	if !config.LightningEnabled || !config.BoardingEnabled || config.Fixture {
		t.Fatal("live wallet must enable Lightning and Bitcoin receiving")
	}
	if string(config.Network) != deployment.Network || config.Coordinator != deployment.Coordinator {
		t.Fatal("wallet configuration must identify the compiled deployment")
	}
}

func TestSeparateHTTPListeners(t *testing.T) {
	const wallet = "https://wallet.example"
	const admin = "https://admin.example"
	const lab = "http://127.0.0.1:8197"
	api := &API{Origin: wallet, AdminKey: nostr.Generate().Public().Hex()}
	frontend := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(r.URL.Path)) })
	app := api.Handler(frontend)
	dashboard := api.AdminHandler(admin, frontend)
	tradeLab := TradeLabHandler(frontend)
	for _, c := range []struct {
		handler   http.Handler
		url, want string
	}{
		{app, wallet + "/", "/"},
		{app, wallet + "/trade-lab.html", ""},
		{app, wallet + "/admin.html", ""},
		{app, wallet + "/api/admin/session", ""},
		{dashboard, admin + "/", "/admin.html"},
		{dashboard, admin + "/assets/main.js", "/assets/main.js"},
		{dashboard, admin + "/index.html", ""},
		{dashboard, admin + "/relay", ""},
		{dashboard, admin + "/trade-lab.html", ""},
		{tradeLab, lab + "/", "/trade-lab.html"},
		{tradeLab, lab + "/index.html", ""},
		{tradeLab, lab + "/admin.html", ""},
		{tradeLab, lab + "/service.json", ""},
		{tradeLab, lab + "/api/admin/session", ""},
		{tradeLab, lab + "/assets/foo%2F..%2F..%2Fadmin.html", ""},
	} {
		reply := httptest.NewRecorder()
		c.handler.ServeHTTP(reply, httptest.NewRequest("GET", c.url, nil))
		if c.want == "" {
			if reply.Code != 404 {
				t.Errorf("%s status %d", c.url, reply.Code)
			}
			continue
		}
		if reply.Code != 200 || reply.Body.String() != c.want {
			t.Errorf("%s served %q", c.url, reply.Body)
		}
		policy := reply.Header().Get("Content-Security-Policy")
		if c.url == lab+"/" {
			for _, directive := range []string{"worker-src 'none'", "frame-ancestors 'self'", "connect-src http://127.0.0.1:8197/assets/ https://127.0.0.1:8197/assets/;"} {
				if !strings.Contains(policy, directive) {
					t.Errorf("lab isolation directive missing %q", directive)
				}
			}
		} else if !strings.Contains(policy, "frame-ancestors 'none'") {
			t.Errorf("framing allowed on %s", c.url)
		}
	}
	for _, c := range []struct {
		host, origin string
		want         int
	}{
		{"admin.example", admin, 200},
		{"ADMIN.example:443", admin, 200},
		{"admin.example:80", admin, 403},
		{"admin.example:444", admin, 403},
		{"admin.example", wallet, 403},
		{"admin.example", "", 403},
		{"wallet.example", admin, 403},
	} {
		r := httptest.NewRequest("POST", "http://127.0.0.1:8192/api/admin/challenge", nil)
		r.Host = c.host
		r.Header.Set("Origin", c.origin)
		r.Header.Set("X-Forwarded-Host", "admin.example")
		reply := httptest.NewRecorder()
		dashboard.ServeHTTP(reply, r)
		if reply.Code != c.want {
			t.Errorf("%s %s: %d", c.host, c.origin, reply.Code)
		}
		if reply.Code == 200 {
			cookies := reply.Result().Cookies()
			if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || !strings.Contains(reply.Body.String(), admin) {
				t.Fatal("challenge did not bind the secure session to its dashboard")
			}
		}
	}
}

func TestFrontendEntryRevalidatesWithoutDisablingHashedAssetCaching(t *testing.T) {
	const origin = "https://127.0.0.1"
	handler := (&API{Origin: origin}).Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	directives := []string{"form-action 'none'", "object-src 'none'", "frame-ancestors 'none'", "script-src 'self' 'wasm-unsafe-eval'"}
	if deployment.Mainnet {
		directives = append(directives, "https://executor.arkade.sh", "https://arkade-os.github.io/solver-registry/")
	} else {
		directives = append(directives, "https://executor.mutinynet.arkade.sh", "https://mutinynetswap.lendasat.com")
	}
	for _, path := range []string{"/", "/?validation=1", "/index.html", "/assets/worker-current.js", "/api/missing"} {
		reply := httptest.NewRecorder()
		handler.ServeHTTP(reply, httptest.NewRequest(http.MethodGet, origin+path, nil))
		want := ""
		if path == "/api/missing" {
			want = "no-store"
		} else if !strings.HasPrefix(path, "/assets/") {
			want = "no-cache"
		}
		policy := reply.Header().Get("Content-Security-Policy")
		if deployment.Mainnet && (strings.Contains(policy, "mutinynet") || strings.Contains(policy, "ws://")) {
			t.Errorf("%s allows development connections on mainnet", path)
		}
		for _, directive := range directives {
			if !strings.Contains(policy, directive) {
				t.Errorf("%s lacks %s", path, directive)
			}
		}
		if got := reply.Header().Get("Cache-Control"); got != want {
			t.Errorf("%s cache policy = %q, want %q", path, got, want)
		}
	}
}

func TestRemoteHostSyntaxAndBrowserOrigins(t *testing.T) {
	for _, host := range []string{"127.0.0.1:8086", "127.0.0.2", "localhost:5186", "LOCALHOST", "[::1]:8086", "[::1]", "[::ffff:127.0.0.1]:8086", "attacker.test", "localhost.attacker.test", "127.0.0.1.attacker.test", "192.168.1.2:8086", "[::]:8086", "127.0.0.1:", "127.0.0.1:bad", "127.0.0.1:65536", "localhost@attacker.test", ""} {
		allowed := host != "127.0.0.1:" && host != "127.0.0.1:bad" && host != "127.0.0.1:65536" && host != "localhost@attacker.test" && host != ""
		if deployment.Mainnet {
			allowed = host == "localhost:5186"
		}
		for _, path := range []string{"/", "/assets/worker.js", "/api/missing"} {
			t.Run(host+path, func(t *testing.T) {
				served := false
				handler := (&API{Origin: "https://localhost:5186"}).Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { served = true; w.WriteHeader(http.StatusOK) }))
				req := httptest.NewRequest(http.MethodGet, "https://localhost:5186"+path, nil)
				req.Host = host // Direct navigation has no Origin header.
				reply := httptest.NewRecorder()
				handler.ServeHTTP(reply, req)
				if !allowed {
					if reply.Code != http.StatusForbidden || served {
						t.Fatalf("foreign host reached application: %d", reply.Code)
					}
				} else if path == "/api/missing" {
					if reply.Code != http.StatusNotFound {
						t.Fatalf("local API blocked: %d", reply.Code)
					}
				} else if !served || reply.Code != http.StatusOK {
					t.Fatalf("local frontend blocked: %d", reply.Code)
				}
			})
		}
	}
}

func setup(t *testing.T) (*store.Store, *httptest.Server) {
	t.Helper()
	databaseURL := os.Getenv("ARKET_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("set ARKET_TEST_DATABASE_URL to an isolated PostgreSQL database")
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	admin, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(admin.Close)
	name := "arket_check_" + strings.ToLower(strings.ReplaceAll(randomToken()[:16], "-", ""))
	if _, err = admin.Exec(ctx, `CREATE DATABASE `+name); err != nil {
		t.Fatal(err)
	}
	u, err := url.Parse(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	u.Path = "/" + name
	db, err := store.Open(ctx, u.String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Pool.Close()
		_, err := admin.Exec(context.Background(), `DROP DATABASE `+name+` WITH (FORCE)`)
		if err != nil {
			t.Error(err)
		}
	})
	if err = db.InitializeSchema(ctx); err != nil {
		t.Fatal(err)
	}
	if err = db.InitializeSchema(ctx); err != nil {
		t.Fatal(err)
	}
	if err = db.Seed(ctx); err != nil {
		t.Fatal(err)
	}
	if err = db.Seed(ctx); err != nil {
		t.Fatal(err)
	}
	hub := &Hub{}
	go hub.Listen(ctx, u.String())
	api := &API{Store: db, Hub: hub, Origin: "http://arket.test", Fixture: true}
	server := httptest.NewServer(api.testHandler(nil))
	t.Cleanup(server.Close)
	return db, server
}

type browser struct {
	api                *API
	key                ed25519.PrivateKey
	standingKey        ed25519.PrivateKey
	actor, root, token string
	channel            nostr.PubKey
}

func newBrowser(t *testing.T, server *httptest.Server) *browser {
	t.Helper()
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, standingKey, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	b := &browser{api: fixtureAPI(server), key: key, standingKey: standingKey, actor: hex.EncodeToString(pub), root: server.URL, channel: nostr.Generate().Public()}
	var challenge wire.Challenge
	b.call(t, "challenge", struct{}{}, 200, &challenge)
	proof := wire.SessionProof{Nonce: challenge.Nonce, PublicKey: b.actor, Signature: hex.EncodeToString(ed25519.Sign(key, channelSessionBytes(challenge.Nonce, b.actor, b.channel.Hex())))}
	b.call(t, "authenticate", proof, 200, nil)
	b.call(t, "authenticate", proof, 401, nil)
	return b
}
func (b *browser) invoke(operation string, body any) wire.ServiceResponse {
	return fixtureRequest(b.api, b.channel, b.token, operation, body)
}
func (b *browser) call(t *testing.T, operation string, input any, want int, out any) []byte {
	t.Helper()
	r := b.invoke(operation, input)
	if r.Status != want {
		var failure wire.Failure
		_ = json.Unmarshal([]byte(r.Payload), &failure)
		t.Fatalf("%s: status %d; want %d; code %s", operation, r.Status, want, failure.Code)
	}
	raw := []byte(r.Payload)
	if operation == "authenticate" && r.Status == 200 {
		var opened sessionResult
		_ = json.Unmarshal(raw, &opened)
		b.token = opened.Token
		raw, _ = json.Marshal(opened.Session)
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			t.Fatal(err)
		}
	}
	return raw
}

// This fixture changes only read-view rows/events. Financial command retries and
// atomic matching are exercised through the current protocol in trade_test.go.
func participantEvent(t *testing.T, db *store.Store, tradeID, actor string) {
	t.Helper()
	ctx := context.Background()
	tx, err := db.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `UPDATE arket_v1.trades SET state='matched',taker=$2,revision=revision+1 WHERE id=$1`, tradeID, actor); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,state) VALUES ('listing_changed',$1,2,NULL,'removed'),('trade_changed',$1,2,ARRAY[$2],NULL)`, tradeID, actor); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(ctx, `SELECT pg_notify('arket_v1_events','')`); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestPrivateSaleApprovalRead(t *testing.T) {
	db, server := setup(t)
	maker, peer := newBrowser(t, server), newBrowser(t, server)
	ctx := t.Context()
	id, bond := "00000000-0000-4000-8000-000000000001", strings.Repeat("1", 64)
	now := time.Now().Unix()
	var trade wire.Trade
	market.PutDetails(&trade, market.TradeDetails{
		PublicUntil: now + 600, LatestMatchAt: now + 900,
		OfflinePairing: &market.OfflinePairing{LimitSats: "165000"},
		Locks:          []market.Lock{{Role: "maker_bond", Txid: bond}},
	})
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE arket_v1.trades SET maker=$2,details=$3 WHERE id=$1`, id, maker.actor, trade.Details)
	request := map[string]string{"id": id, "sale_bond": bond}
	check := func(point string, want bool) {
		t.Helper()
		var result wire.SaleApprovalStatus
		raw := maker.call(t, "trade", map[string]string{"id": id, "sale_bond": point}, 200, &result)
		if result.Trade.Id != id || result.Pending != want || !bytes.Contains(raw, []byte(`"pending":`)) || bytes.Contains(raw, []byte("private proof")) {
			t.Fatal("wrong approval status or disclosed private grant")
		}
	}
	check(bond, false)
	exec(`INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ('escrow-reservation',$1,$2,202,'{}')`, "offline-pairing:"+bond, id)
	check(bond, true)
	check(strings.Repeat("2", 64), false)
	peer.call(t, "trade", request, 404, nil)
	maker.call(t, "listing", request, 400, nil)
	maker.call(t, "trade", map[string]any{"id": id, "sale_bond": bond, "summary": true}, 400, nil)
	maker.call(t, "trade", map[string]string{"id": id, "sale_bond": "invalid"}, 400, nil)
	var ordinary wire.Trade
	raw := maker.call(t, "trade", map[string]string{"id": id}, 200, &ordinary)
	if ordinary.Id != id || bytes.Contains(raw, []byte(`"pending":`)) {
		t.Fatal("ordinary participant trade read changed")
	}
	exec(`UPDATE arket_v1.trades SET state='paused' WHERE id=$1`, id)
	check(bond, true)
	exec(`UPDATE arket_v1.commands SET status=200,result='private proof' WHERE command_id=$1`, "offline-pairing:"+bond)
	check(bond, false)
	participantEvent(t, db, id, peer.actor)
	peer.call(t, "trade", map[string]string{"id": id}, 200, nil)
	peer.call(t, "trade", request, 404, nil)
	check(bond, false)
}

func TestParticipantEventsAndDurableReplay(t *testing.T) {
	api, maker, stranger, listed, _, _ := listedOffer(t, "seller")
	var snapshot wire.Snapshot
	maker.call(t, "snapshot", map[string]bool{"listed": true}, 200, &snapshot)
	pause := tradeSigned(maker, listed, "pause", offerGeneration(listed))
	var receipt wire.Receipt
	maker.call(t, "command", pause, 200, &receipt)
	maker.call(t, "command", pause, 200, nil)
	maker.call(t, "trade", map[string]any{"id": listed.Id}, 200, nil)
	stranger.call(t, "trade", map[string]any{"id": listed.Id}, 404, nil)

	type page struct {
		Events []store.Event
		Cursor string
	}
	var own, public page
	after := map[string]string{"after": snapshot.Cursor}
	maker.call(t, "changes", after, 200, &own)
	stranger.call(t, "changes", after, 200, &public)
	if len(own.Events) != 2 || len(public.Events) != 1 || own.Cursor != public.Cursor {
		t.Fatalf("pause or its replay changed visibility: maker %+v, public %+v", own, public)
	}
	private, removed := own.Events[0], public.Events[0]
	if private.Change.Kind != wire.TradeChanged || private.Change.Update == nil || private.Change.Update.Action != "pause" ||
		receipt.Trade.EventSeq == nil || *receipt.Trade.EventSeq != private.Seq ||
		receipt.Trade.EventAt == nil || *receipt.Trade.EventAt != private.Change.Update.OccurredAt {
		t.Fatal("the pause receipt did not identify the private change")
	}
	if removed.Seq != own.Events[1].Seq || removed.Change.Kind != wire.ListingRemoved ||
		removed.Change.Revision != receipt.Trade.Revision || removed.Change.Update != nil || removed.Change.Listing != nil {
		t.Fatalf("unexpected public removal: %+v", removed)
	}
	restarted := &API{Store: api.Store, Hub: &Hub{}, Fixture: true}
	r := fixtureRequest(restarted, maker.channel, maker.token, "changes", map[string]string{"after": private.Seq})
	var resumed page
	if r.Status != 200 || json.Unmarshal([]byte(r.Payload), &resumed) != nil ||
		len(resumed.Events) != 1 || resumed.Events[0].Seq != removed.Seq {
		t.Fatal("committed cursor did not survive restart", r.Payload)
	}
}

func TestEventPageLookaheadUsesOnlyVisibleChanges(t *testing.T) {
	db, server := setup(t)
	a := newBrowser(t, server)
	ctx := t.Context()
	var snapshot wire.Snapshot
	a.call(t, "snapshot", map[string]bool{"listed": true}, 200, &snapshot)
	id := snapshot.Trades[0].Id
	insert := func(start, end int, actor string) string {
		t.Helper()
		var last string
		err := db.Pool.QueryRow(ctx, `WITH changes AS (
		 INSERT INTO arket_v1.events(kind,trade_id,revision,audience)
		 SELECT 'trade_changed',$1,n,ARRAY[$4::text] FROM generate_series($2::int,$3::int) n RETURNING seq)
		 SELECT max(seq)::text FROM changes`, id, start, end, actor).Scan(&last)
		if err != nil {
			t.Fatal(err)
		}
		return last
	}
	read := func(after string, count int, cursor string, more bool) {
		t.Helper()
		var page struct {
			Events []store.Event
			Cursor string
			More   bool
		}
		a.call(t, "changes", map[string]string{"after": after}, 200, &page)
		if page.Events == nil || len(page.Events) != count || page.Cursor != cursor || page.More != more {
			t.Fatalf("after %s: got %d events, cursor %s, more %t; want %d, %s, %t", after, len(page.Events), page.Cursor, page.More, count, cursor, more)
		}
	}
	before := snapshot.Cursor
	almost := insert(1, 99, a.actor)
	read(before, 99, almost, false)
	full := insert(100, 100, a.actor)
	read(before, 100, full, false)
	hidden := insert(101, 103, "another actor")
	read(before, 100, hidden, false)
	read(full, 0, hidden, false)
	next := insert(104, 104, a.actor)
	read(before, 100, full, true)
	read(full, 1, next, false)
	read(next, 0, next, false)
}

func TestEventPageCannotCrossItsCapturedCommittedCursor(t *testing.T) {
	db, server := setup(t)
	a := newBrowser(t, server)
	var snapshot wire.Snapshot
	a.call(t, "snapshot", map[string]bool{"listed": true}, 200, &snapshot)
	ctx := t.Context()
	offer := snapshot.Trades[0]
	offer.Maker = a.actor
	if _, err := db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET maker=$2 WHERE id=$1`, offer.Id, offer.Maker); err != nil {
		t.Fatal(err)
	}
	through, err := db.Cursor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// A commit between the cursor read and the page read belongs to the next
	// catch-up. Returning it with the older cursor would rewind the subscriber.
	ok, err := db.ReserveExpiredReturn(ctx, offer, market.TradeDetails{Arbiter: "arbiter"}, &market.MakerPenalty{Operation: "expired"})
	if err != nil || !ok {
		t.Fatal("could not reserve expired offer return", err)
	}
	early, err := db.Events(ctx, tokenHash(a.token+a.channel.Hex()), 0, through)
	if err != nil || len(early.Events) != 0 {
		t.Fatal("page crossed its captured cursor", len(early.Events), err)
	}
	var page struct {
		Events []store.Event
		Cursor string
	}
	a.call(t, "changes", map[string]string{"after": "0"}, 200, &page)
	if len(page.Events) != 2 || page.Cursor != page.Events[1].Seq ||
		page.Events[0].Change.Kind != wire.TradeChanged || page.Events[1].Change.Kind != wire.ListingRemoved {
		t.Fatal("later commit was not caught up")
	}
	a.call(t, "changes", map[string]string{"after": page.Cursor}, 200, &page)
	if len(page.Events) != 0 {
		t.Fatal("completed page replayed old events")
	}
}

func TestTradePersonasGrantOnlyTheirCurrentSession(t *testing.T) {
	db, server := setup(t)
	a, stranger := newBrowser(t, server), newBrowser(t, server)
	var snapshot wire.Snapshot
	a.call(t, "snapshot", map[string]any{"listed": true}, 200, &snapshot)
	for _, trade := range snapshot.Trades {
		pub, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		actor := hex.EncodeToString(pub)
		participantEvent(t, db, trade.Id, actor)
		a.call(t, "trade", map[string]any{"id": trade.Id}, 404, nil)
		var challenge wire.Challenge
		a.call(t, "challenge", map[string]string{}, 200, &challenge)
		proof := wire.SessionProof{Nonce: challenge.Nonce, PublicKey: actor, Signature: hex.EncodeToString(ed25519.Sign(key, market.SessionActorBytes(challenge.Nonce, a.actor, actor)))}
		// A copied grant is bound to its browser; the invalid attempt cannot consume it.
		stranger.call(t, "authorize", proof, 403, nil)
		a.call(t, "authorize", proof, 204, nil)
		a.call(t, "authorize", proof, 401, nil)
		a.call(t, "trade", map[string]any{"id": trade.Id}, 200, nil)
		stranger.call(t, "trade", map[string]any{"id": trade.Id}, 404, nil)
	}
	var own wire.Snapshot
	a.call(t, "snapshot", map[string]any{"listed": false}, 200, &own)
	if len(own.Trades) != 2 || own.Trades[0].Taker == nil || own.Trades[1].Taker == nil || *own.Trades[0].Taker == *own.Trades[1].Taker || *own.Trades[0].Taker == a.actor {
		t.Fatal("trade personas were not independent")
	}
	result := a.invoke("changes", map[string]string{"after": "0"})
	if result.Status != 200 || strings.Count(result.Payload, "trade_changed") != 2 {
		t.Fatal("new grants not reflected in cursor catch-up", result.Payload)
	}
}

func TestLazyHistoryPaginationAndPublicListingBoundary(t *testing.T) {
	db, server := setup(t)
	a, stranger := newBrowser(t, server), newBrowser(t, server)
	ctx := context.Background()
	detail := `{"paymentOptions":[{"method":"wise","class":"instant","seconds":21600},{"method":"ach","class":"regular","seconds":86400}],"fixture":"` + strings.Repeat("signed-history-material", 1000) + `"}`
	_, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
 (id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
 SELECT '31000000-0000-4000-8000-'||lpad(i::text,12,'0'),
 (ARRAY['completed','withdrawn','refunded','resolved'])[i%4+1],
 (ARRAY['buyer','seller'])[i%2+1],$1,100000,'USD',10000,$3,true,$2 FROM generate_series(1,125) i`, a.actor, detail, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
 (id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture)
 SELECT '32000000-0000-4000-8000-'||lpad(i::text,12,'0'),'matched','seller',$1,100000,'USD',10000,$2,true FROM generate_series(1,60) i`, a.actor, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
 (id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
 SELECT '33000000-0000-4000-8000-'||lpad(i::text,12,'0'),'listed','buyer',$1,100000,'USD',10000,$3,true,$2 FROM generate_series(1,55) i`, stranger.actor, detail, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	for _, view := range []struct {
		listed, history bool
		want            int
	}{{false, false, 60}, {false, true, 125}, {true, false, 57}} {
		seen := map[string]bool{}
		next := ""
		pages := 0
		for {
			var page wire.Snapshot
			body := a.call(t, "snapshot", map[string]any{"listed": view.listed, "history": view.history, "after": next}, 200, &page)
			pages++
			if len(page.Trades) > 50 {
				t.Fatal("unbounded snapshot")
			}
			for _, trade := range page.Trades {
				if seen[trade.Id] || next != "" && trade.Id <= next {
					t.Fatal("duplicate or moved pagination boundary", trade.Id)
				}
				seen[trade.Id] = true
				if view.listed && (trade.Details != nil || trade.ListingDisplay == nil) {
					t.Fatal("public snapshot must contain display fields only")
				}
				if view.listed && strings.HasPrefix(trade.Id, "33000000-") && !slices.Equal(trade.ListingDisplay.Methods, []string{"wise", "ach"}) {
					t.Fatal("public snapshot lost the ordered payment methods", trade.ListingDisplay.Methods)
				}
				if view.want == 125 && trade.Details != nil {
					t.Fatal("history eagerly returned signed material")
				}
			}
			if view.listed && bytes.Contains(body, []byte("paymentOptions")) {
				t.Fatal("private payment options escaped the listing summary")
			}
			if (view.listed || view.want == 125) && len(body) > 100000 {
				t.Fatal("history summary response included large details")
			}
			if page.Next == nil {
				break
			}
			if len(page.Trades) != 50 || *page.Next != page.Trades[49].Id {
				t.Fatal("incorrect lookahead cursor")
			}
			next = *page.Next
			// A newer revision cannot move a row behind/over a cursor. No OFFSET
			// or mutable state timestamp participates in the boundary.
			if view.want == 125 && pages == 1 {
				_, err = db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET revision=99 WHERE id=$1`, page.Trades[0].Id)
				if err != nil {
					t.Fatal(err)
				}
			}
		}
		if len(seen) != view.want {
			t.Fatalf("listed=%t history=%t returned %d trades; want %d", view.listed, view.history, len(seen), view.want)
		}
	}
	var foreign wire.Snapshot
	stranger.call(t, "snapshot", map[string]any{"listed": false, "history": true}, 200, &foreign)
	if len(foreign.Trades) != 0 {
		t.Fatal("private history leaked to another participant")
	}
	closed := "31000000-0000-4000-8000-000000000001"
	var full wire.Trade
	a.call(t, "trade", map[string]any{"id": closed}, 200, &full)
	if full.Details == nil || *full.Details != detail {
		t.Fatal("selected history did not retain exact saved details")
	}
	var summary wire.Trade
	small := a.call(t, "trade", map[string]any{"id": closed, "summary": true}, 200, &summary)
	if summary.Id != full.Id || summary.State != full.State || summary.Revision != full.Revision || summary.Details != nil || len(small) > 1000 {
		t.Fatal("status discovery returned more than the participant summary")
	}
	stranger.call(t, "trade", map[string]any{"id": closed, "summary": true}, 404, nil)
	if response := a.invoke("trade", map[string]any{"id": closed, "summary": "all"}); response.Status != 400 {
		t.Fatal("non-boolean summary accepted")
	}
	var bounded wire.Snapshot
	a.call(t, "snapshot", map[string]any{"listed": false, "history": true, "after": closed, "through": "31000000-0000-4000-8000-000000000010"}, 200, &bounded)
	if len(bounded.Trades) != 9 || bounded.Next != nil || bounded.Trades[8].Id != "31000000-0000-4000-8000-000000000010" {
		t.Fatal("history crossed its authorized page range")
	}
	stranger.call(t, "trade", map[string]any{"id": closed}, 404, nil)
	a.call(t, "listing", map[string]any{"id": closed}, 404, nil)
	listed := "33000000-0000-4000-8000-000000000001"
	a.call(t, "listing", map[string]any{"id": listed}, 200, &full)
	if full.State != "listed" {
		t.Fatal("public endpoint exposed a non-listing")
	}
	if _, err = db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET state='matched',revision=revision+1 WHERE id=$1`, listed); err != nil {
		t.Fatal(err)
	}
	a.call(t, "listing", map[string]any{"id": listed}, 404, nil)
	for _, input := range []map[string]any{{"after": "not-a-trade"}, {"history": "all"}, {"listed": true, "history": true}, {"through": closed}, {"history": true, "after": closed, "through": closed}} {
		a.call(t, "snapshot", input, 400, nil)
	}
}

func TestUnauthenticatedServiceReads(t *testing.T) {
	_, server := setup(t)
	r := fixtureRequest(fixtureAPI(server), nostr.Generate().Public(), "", "snapshot", snapshotInput{Listed: true})
	if r.Status != 401 {
		t.Fatal("unauthenticated read", r.Status)
	}
}

func TestInitializedSchemaStartupDoesNotLockOrRewriteFinancialTables(t *testing.T) {
	db, _ := setup(t)
	ctx := context.Background()
	if err := db.Seed(ctx); err != nil {
		t.Fatal(err)
	}
	tx, err := db.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `LOCK TABLE arket_v1.trades IN ROW EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	bounded, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if err = db.InitializeSchema(bounded); err != nil {
		t.Fatal("startup attempted DDL over active wallet work", err)
	}
	var count int
	if err = db.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.trades`).Scan(&count); err != nil || count != 2 {
		t.Fatal("startup changed retained records", err, count)
	}
}

func TestStorePinsSignedEscrowPolicy(t *testing.T) {
	db, _ := setup(t)
	ctx := t.Context()
	if _, err := db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET policy_id='unknown'`); err == nil {
		t.Fatal("accepted a different escrow policy")
	}
	if _, err := db.Pool.Exec(ctx, `ALTER TABLE arket_v1.trades DROP CONSTRAINT trades_policy_id_check;
 ALTER TABLE arket_v1.trades ADD CONSTRAINT trades_policy_id_check CHECK (policy_id <> '')`); err != nil {
		t.Fatal(err)
	}
	if err := db.CheckSchema(ctx); err == nil || !strings.Contains(err.Error(), market.PolicyID) {
		t.Fatal("preflight must verify the constraint and report the required policy", err)
	}
}

func TestIncompleteSchemaIsRejectedWithoutRewritingSavedRecords(t *testing.T) {
	for _, defect := range []struct {
		name, remove, present string
	}{
		{"challenges", `DROP TABLE arket_v1.challenges`, `SELECT to_regclass('arket_v1.challenges') IS NOT NULL`},
		{"session_actors", `DROP TABLE arket_v1.session_actors`, `SELECT to_regclass('arket_v1.session_actors') IS NOT NULL`},
		{"trade_chat", `DROP TABLE arket_v1.trade_chat`, `SELECT to_regclass('arket_v1.trade_chat') IS NOT NULL`},
		{"commands_recovery_seq", `ALTER TABLE arket_v1.commands DROP COLUMN recovery_seq`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='commands' AND column_name='recovery_seq')`},
		{"events_audience", `ALTER TABLE arket_v1.events DROP COLUMN audience`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='events' AND column_name='audience')`},
		{"bitcoin_handoffs_package", `ALTER TABLE arket_v1.bitcoin_handoffs DROP COLUMN package`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='bitcoin_handoffs' AND column_name='package')`},
		{"sessions_expires_at", `ALTER TABLE arket_v1.sessions DROP COLUMN expires_at`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='sessions' AND column_name='expires_at')`},
		{"trade_bitcoin_inputs_pkey", `ALTER TABLE arket_v1.trade_bitcoin_inputs DROP CONSTRAINT trade_bitcoin_inputs_pkey`, `SELECT to_regclass('arket_v1.trade_bitcoin_inputs_pkey') IS NOT NULL`},
		{"commands_pkey", `ALTER TABLE arket_v1.commands DROP CONSTRAINT commands_pkey`, `SELECT to_regclass('arket_v1.commands_pkey') IS NOT NULL`},
		{"events_trade_id_revision_kind_key", `ALTER TABLE arket_v1.events DROP CONSTRAINT events_trade_id_revision_kind_key`, `SELECT to_regclass('arket_v1.events_trade_id_revision_kind_key') IS NOT NULL`},
		{"wrong_writer_key", `ALTER TABLE arket_v1.writer_operations DROP CONSTRAINT writer_operations_pkey, ADD PRIMARY KEY(key,operation_id)`, `SELECT pg_get_indexdef('arket_v1.writer_operations_pkey'::regclass) LIKE '%phase%'`},
		{"event_order", `ALTER TABLE arket_v1.events ALTER COLUMN seq DROP DEFAULT`, `SELECT atthasdef FROM pg_attribute WHERE attrelid='arket_v1.events'::regclass AND attname='seq'`},
		{"recovery_order", `ALTER TABLE arket_v1.commands ALTER COLUMN recovery_seq SET DEFAULT 1`, `SELECT column_default LIKE 'nextval%' FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='commands' AND column_name='recovery_seq'`},
		{"case_chat", `DROP TABLE arket_v1.case_chat`, `SELECT to_regclass('arket_v1.case_chat') IS NOT NULL`},
		{"publication_key", `DROP INDEX arket_v1.commands_publication_key`, `SELECT to_regclass('arket_v1.commands_publication_key') IS NOT NULL`},
		{"wrong_publication_key", `DROP INDEX arket_v1.commands_publication_key; CREATE UNIQUE INDEX commands_publication_key ON arket_v1.commands(command_id) WHERE publication_key IS NOT NULL`, `SELECT pg_get_indexdef('arket_v1.commands_publication_key'::regclass,1,true)='publication_key'`},
		{"treasury", `DROP TABLE arket_v1.treasury`, `SELECT to_regclass('arket_v1.treasury') IS NOT NULL`},
		{"policy", `ALTER TABLE arket_v1.trades DROP CONSTRAINT trades_policy_id_check`, `SELECT EXISTS (SELECT FROM pg_constraint WHERE conrelid='arket_v1.trades'::regclass AND conname='trades_policy_id_check')`},
		{"trade_window", `ALTER TABLE arket_v1.trades DROP COLUMN trade_window`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='trades' AND column_name='trade_window')`},
		{"economics", `ALTER TABLE arket_v1.trades DROP COLUMN economics`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='trades' AND column_name='economics')`},
		{"listing", `ALTER TABLE arket_v1.events DROP COLUMN listing`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='events' AND column_name='listing')`},
		{"writer_receipts", `DROP TABLE arket_v1.writer_commands`, `SELECT to_regclass('arket_v1.writer_commands') IS NOT NULL`},
		{"writer_input", `ALTER TABLE arket_v1.writer_operations DROP COLUMN input_points`, `SELECT EXISTS (SELECT FROM information_schema.columns WHERE table_schema='arket_v1' AND table_name='writer_operations' AND column_name='input_points')`},
		{"writer_active", `DROP INDEX arket_v1.writer_active_submit`, `SELECT to_regclass('arket_v1.writer_active_submit') IS NOT NULL`},
		{"wrong_writer_phase", `DROP INDEX arket_v1.writer_active_submit; CREATE UNIQUE INDEX writer_active_submit ON arket_v1.writer_operations(key) WHERE phase='finalize' AND NOT completed`, `SELECT pg_get_indexdef('arket_v1.writer_active_submit'::regclass) LIKE '%submit''%'`},
		{"standing_spent", `DROP TABLE arket_v1.standing_spent`, `SELECT to_regclass('arket_v1.standing_spent') IS NOT NULL`},
		{"paused_state", `ALTER TABLE arket_v1.trades DROP CONSTRAINT trades_state_check; ALTER TABLE arket_v1.trades ADD CONSTRAINT trades_state_check CHECK (state IN ('draft','listed','matched','funded','payment_sent','releasing','completed','withdrawing','withdrawn','cancelling','refunding','refunded','disputed','adjudicating','resolved'))`, `SELECT pg_get_constraintdef(oid) LIKE '%''paused''%' FROM pg_constraint WHERE conrelid='arket_v1.trades'::regclass AND conname='trades_state_check'`},
	} {
		t.Run(defect.name, func(t *testing.T) {
			db, _ := setup(t)
			ctx := context.Background()
			const records = `SELECT jsonb_agg(to_jsonb(t)-'trade_window'-'economics' ORDER BY id)::text FROM arket_v1.trades t`
			var before, after string
			if err := db.Pool.QueryRow(ctx, records).Scan(&before); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Pool.Exec(ctx, defect.remove); err != nil {
				t.Fatal(err)
			}
			if err := db.CheckSchema(ctx); err == nil {
				t.Fatal("preflight admitted an incomplete database")
			}
			if err := db.InitializeSchema(ctx); err == nil {
				t.Fatal("startup admitted an incomplete database")
			}
			var present bool
			if err := db.Pool.QueryRow(ctx, defect.present).Scan(&present); err != nil || present {
				t.Fatal("checking the schema attempted to repair it", err)
			}
			if err := db.Pool.QueryRow(ctx, records).Scan(&after); err != nil || before != after {
				t.Fatal("checking the schema changed saved trades", err)
			}
		})
	}
}

func TestTradeUpdatesKeepCommittedOrderAndOriginalAudience(t *testing.T) {
	db, server := setup(t)
	buyer, stranger := newBrowser(t, server), newBrowser(t, server)
	var snapshot wire.Snapshot
	buyer.call(t, "snapshot", map[string]bool{"listed": true}, 200, &snapshot)
	id := snapshot.Trades[0].Id
	participantEvent(t, db, id, buyer.actor)
	ctx := context.Background()
	// The taker sees post-match changes, including several with the same
	// displayed state, and chat whose event revision is independent.
	_, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,state)
 SELECT 'trade_changed',id,3,ARRAY[maker],clock_timestamp(),maker,'publish','listed' FROM arket_v1.trades WHERE id=$1
 UNION ALL
 SELECT CASE WHEN n%2=0 THEN 'trade_changed' ELSE 'chat_changed' END,t.id,n,ARRAY[t.maker,t.taker],
        clock_timestamp(),t.maker,CASE WHEN n%2=0 THEN 'pair_bond' ELSE 'chat' END,'matched'
 FROM arket_v1.trades t, generate_series(4,40) n WHERE t.id=$1`, id)
	if err != nil {
		t.Fatal(err)
	}
	type page struct {
		Updates []wire.TradeUpdate `json:"updates"`
		Next    string             `json:"next"`
	}
	var first, older, heads, private page
	buyer.call(t, "changes", map[string]any{"history": true}, 200, &first)
	if len(first.Updates) != 30 || first.Next == "" {
		t.Fatalf("history page boundary: %d, %q", len(first.Updates), first.Next)
	}
	buyer.call(t, "changes", map[string]any{"history": true, "before": first.Next}, 200, &older)
	if len(older.Updates) != 7 || older.Next != "" {
		t.Fatalf("older history page boundary: %d, %q", len(older.Updates), older.Next)
	}
	seen := map[string]bool{}
	for _, row := range append(first.Updates, older.Updates...) {
		if seen[row.Seq] || row.TradeId != id || row.Source != "peer" || row.Action == "publish" || row.State != "matched" {
			t.Fatalf("event crossed history page or audience: %+v", row)
		}
		seen[row.Seq] = true
	}
	buyer.call(t, "changes", map[string]any{"heads": []string{id}}, 200, &heads)
	if len(heads.Updates) != 1 || heads.Updates[0] != first.Updates[0] {
		t.Fatal("late grant catch-up did not return the latest event")
	}
	stranger.call(t, "changes", map[string]any{"history": true}, 200, &private)
	if len(private.Updates) != 0 {
		t.Fatal("unrelated actor received private history")
	}
	stranger.call(t, "changes", map[string]any{"heads": []string{id}}, 200, &private)
	if len(private.Updates) != 0 {
		t.Fatal("unrelated actor received a private head")
	}
}
