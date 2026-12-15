package httpapi

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
)

// Exercise the real Amber challenge and session gate with a local test key.
func caseOperator(t *testing.T, api *API) func(any, int) []byte {
	t.Helper()
	admin := nostr.Generate()
	api.AdminKey = admin.Public().Hex()
	mux := http.NewServeMux()
	api.mountAmber(mux)
	request := func(path string, body any, cookie *http.Cookie, origin string, want int) *httptest.ResponseRecorder {
		t.Helper()
		data, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("POST", "/api/admin/"+path, bytes.NewReader(data))
		if cookie != nil {
			req.AddCookie(cookie)
		}
		req.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s returned %d, want %d", path, w.Code, want)
		}
		return w
	}
	challenge := request("challenge", nil, nil, api.Origin, 200).Result().Cookies()[0]
	event := nostr.Event{Kind: 27235, CreatedAt: nostr.Now(), Tags: nostr.Tags{
		{"u", api.Origin + "/api/admin/login"}, {"method", "POST"}, {"challenge", challenge.Value},
	}}
	if err := event.Sign(admin); err != nil {
		t.Fatal(err)
	}
	session := request("login", event, challenge, api.Origin, 204).Result().Cookies()[0]
	request("case-chat", nil, session, "https://other.example", 403)
	return func(body any, want int) []byte {
		t.Helper()
		w := request("case-chat", body, session, api.Origin, want)
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("private conversation may be cached")
		}
		return w.Body.Bytes()
	}
}

func TestCaseChatScopedPrivateConversation(t *testing.T) {
	db, server := setup(t)
	api := fixtureAPI(server)
	ctx := t.Context()
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	api.TradeAuthority = authority
	admin := caseOperator(t, api)
	buyer, seller, stranger := newBrowser(t, server), newBrowser(t, server), newBrowser(t, server)
	const tradeID = "cfd374c4-5a76-4925-bd1e-6e4598615399"
	const disputeID = "f73e8bf6-b16a-4070-bddc-850699a16514"
	const first = "57d26965-3a8e-4f21-9f44-bef92edf2957"
	const second = "5f68225f-c76d-409f-a9ef-a66c09819b1b"
	const later = "26c7cb3a-ace4-41fd-ab3e-443943b65276"
	own, other := nostr.Generate(), nostr.Generate()
	arbiter, err := nostr.PubKeyFromHex(authority.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	key, err := nip44.GenerateConversationKey(arbiter, own)
	if err != nil {
		t.Fatal(err)
	}
	d := market.TradeDetails{Arbiter: authority.PublicKey, Maker: market.Participant{Actor: buyer.actor, Chat: own.Public().Hex()},
		Taker:   &market.Participant{Actor: seller.actor, Chat: other.Public().Hex()},
		Dispute: &wire.SignedTradeCommand{Command: wire.TradeCommand{CommandId: disputeID, TradeId: tradeID, Actor: buyer.actor, Action: "dispute"}}}
	data, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
        VALUES ($1,'disputed','buyer',$2,$3,100000,'USD',10000,$4,true,$5)`, tradeID, buyer.actor, seller.actor, market.PolicyID, string(data)); err != nil {
		t.Fatal(err)
	}
	thread := market.CaseThread{Trade: tradeID, Dispute: disputeID, Participant: buyer.actor, Arbiter: authority.PublicKey}
	read := caseChatRequest[traderMessage]{CaseThread: thread}
	send := func(id, text string) caseChatRequest[traderMessage] {
		t.Helper()
		payload, err := json.Marshal(map[string]string{"domain": "arket.case-chat.v1", "trade": tradeID, "dispute": disputeID,
			"participant": buyer.actor, "author": "trader", "id": id, "text": text})
		if err != nil {
			t.Fatal(err)
		}
		cipher, err := nip44.Encrypt(string(payload), key)
		if err != nil {
			t.Fatal(err)
		}
		signed := strings.Join([]string{"arket.case-chat.v1", market.Network, market.Coordinator, tradeID, disputeID,
			buyer.actor, authority.PublicKey, "trader", id, cipher}, "\n")
		return caseChatRequest[traderMessage]{CaseThread: thread, Message: &traderMessage{
			ID: id, Cipher: cipher, Signature: hex.EncodeToString(ed25519.Sign(buyer.key, []byte(signed)))}}
	}
	const text = "Please check the transfer date.\n確認ありがとうございます"
	var page store.CasePage
	buyer.call(t, "case_chat", read, 200, &page)
	if page.Messages == nil || len(page.Messages) != 0 || page.Closed {
		t.Fatal("empty thread unavailable")
	}
	stranger.call(t, "case_chat", read, 404, nil)
	seller.call(t, "case_chat", read, 404, nil)
	foreign := read
	foreign.Participant = stranger.actor
	stranger.call(t, "case_chat", foreign, 404, nil)
	foreign.Participant = seller.actor
	altered := send(first, text)
	altered.Participant = seller.actor
	seller.call(t, "case_chat", altered, 400, nil)
	altered = send(first, text)
	altered.Message.ID = second
	buyer.call(t, "case_chat", altered, 400, nil)
	altered = send(first, text)
	altered.Dispute = later
	buyer.call(t, "case_chat", altered, 404, nil)
	buyer.call(t, "case_chat", send(first, " \ufeff\n"), 400, nil)
	buyer.call(t, "case_chat", send(first, strings.Repeat("ä", 1001)), 400, nil)
	buyer.call(t, "case_chat", caseChatRequest[arbiterMessage]{CaseThread: thread, Message: &arbiterMessage{ID: first, Text: text}}, 400, nil)
	req := send(first, text)
	raw := buyer.call(t, "case_chat", req, 200, &page)
	if bytes.Contains(raw, []byte("transfer date")) || len(page.Messages) != 1 || page.Messages[0].CreatedAt.IsZero() {
		t.Fatal("invalid private receipt")
	}
	checkInbox := func(expectBuyer bool) {
		t.Helper()
		overview, err := db.AdminSnapshot(ctx, store.AdminQuery{View: "disputes", Filter: "open"})
		if err != nil {
			t.Fatal(err)
		}
		if !expectBuyer {
			if overview.AwaitingReplies != nil {
				t.Fatal("answered case still marked as awaiting a reply")
			}
			return
		}
		if overview.AwaitingReplies == nil {
			t.Fatal("missing buyer reply indicator")
		}
		roles := (*overview.AwaitingReplies)[tradeID]
		if len(roles) != 1 || roles[0] != "buyer" {
			t.Fatal("incorrect participant awaiting a reply")
		}
	}
	checkInbox(true)
	saved := page.Messages[0]
	buyer.call(t, "case_chat", send(first, text), 200, &page)
	if len(page.Messages) != 1 || page.Messages[0] != saved {
		t.Fatal("retry did not return the original message")
	}
	buyer.call(t, "case_chat", send(first, "rewrite"), 409, nil)
	admin(req, 400)
	if !bytes.Contains(admin(read, 200), []byte("transfer date")) {
		t.Fatal("arbiter cannot read the signed message")
	}
	reply := caseChatRequest[arbiterMessage]{CaseThread: thread, After: first, Message: &arbiterMessage{ID: second, Text: "Please send only the date."}}
	if got := admin(reply, 200); !bytes.Contains(got, []byte("only the date")) || bytes.Contains(got, []byte("transfer date")) {
		t.Fatal("wrong admin cursor")
	}
	admin(reply, 200)
	checkInbox(false)
	// The initial send, retries and the other participant stay quiet.
	// Only one private hint reaches the intended participant.
	for _, viewer := range []*browser{buyer, seller, stranger} {
		updates, err := db.TradeUpdates(ctx, tokenHash(viewer.token+viewer.channel.Hex()), 0, nil)
		if err != nil {
			t.Fatal(err)
		}
		if viewer == buyer {
			if len(updates) != 1 || updates[0].Source != "platform" || updates[0].Action != "case_reply" || updates[0].ViewerRole != "buyer" {
				t.Fatal("missing or duplicate private arbiter hint")
			}
		} else if len(updates) != 0 {
			t.Fatal("private arbiter hint reached another participant")
		}
	}
	var private bool
	err = db.Pool.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(kind='chat_changed' AND actor=$2 AND audience=ARRAY[$3::text]
        AND command_id IS NULL AND listing IS NULL) FROM arket_v1.events WHERE trade_id=$1`, tradeID, authority.PublicKey, buyer.actor).Scan(&private)
	if err != nil || !private {
		t.Fatal("unexpected private event metadata", err)
	}
	after := read
	after.After = first
	buyer.call(t, "case_chat", after, 200, &page)
	if len(page.Messages) != 1 || page.Messages[0].Author != "arbiter" {
		t.Fatal("missing reply")
	}
	if got, err := thread.OpenMessage(key, page.Messages[0]); err != nil || got != reply.Message.Text {
		t.Fatalf("unverified reply: %v", err)
	}
	peerKey, err := nip44.GenerateConversationKey(arbiter, other)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = thread.OpenMessage(peerKey, page.Messages[0]); err == nil {
		t.Fatal("other trader decrypted reply")
	}
	seller.call(t, "case_chat", foreign, 200, &page)
	if len(page.Messages) != 0 {
		t.Fatal("private messages crossed participants")
	}
	foreign.After = first
	seller.call(t, "case_chat", foreign, 409, nil)
	heads, err := store.CaseChatHeads(ctx, db.Pool, tradeID, disputeID)
	if err != nil || len(heads) != 1 || heads[buyer.actor] != second {
		t.Fatal("wrong private review position", err)
	}
	current, err := db.PublicTrade(ctx, tradeID)
	if err != nil || current.Revision != "1" || current.Details == nil || *current.Details != string(data) {
		t.Fatal("message changed financial case", err)
	}
	if frozen, err := db.ChatAll(ctx, tradeID); err != nil || len(frozen) > 0 {
		t.Fatal("private thread leaked into frozen trade chat")
	}
	ruling := wire.TradeCommand{CommandId: later, TradeId: tradeID, ExpectedRevision: "1", Action: "ruling", Actor: authority.PublicKey}
	result, err := db.ApplyReviewedRuling(ctx, ruling, current, time.Time{}, map[string]string{buyer.actor: first})
	if err != nil || result.Status != 409 || !bytes.Contains(result.Body, []byte("case_chat_changed")) {
		t.Fatal("stale ruling review was not rejected", err)
	}
	for _, field := range []string{"ruling", "priorRuling"} {
		if _, err = db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=jsonb_set((details::jsonb-'ruling'),ARRAY[$2]::text[],'{}')::text WHERE id=$1`, tradeID, field); err != nil {
			t.Fatal(err)
		}
		buyer.call(t, "case_chat", send(later, text), 409, nil)
		buyer.call(t, "case_chat", read, 200, &page)
		if !page.Closed || len(page.Messages) != 2 {
			t.Fatal("ruled thread was not read-only")
		}
		buyer.call(t, "case_chat", send(first, text), 200, nil)
		admin(reply, 200)
		admin(caseChatRequest[arbiterMessage]{CaseThread: thread, Message: &arbiterMessage{ID: later, Text: "Too late"}}, 409)
	}
}

func TestCaseChatSchemaUpgrade(t *testing.T) {
	db, _ := setup(t)
	ctx := t.Context()
	const existing = `SELECT jsonb_agg(to_jsonb(t) ORDER BY id)::text FROM arket_v1.trades t`
	var before, after string
	if err := db.Pool.QueryRow(ctx, existing).Scan(&before); err != nil {
		t.Fatal(err)
	}
	// Start from the previous schema. A read-only preflight must never
	// change it. Normal startup adds only the new private table.
	if _, err := db.Pool.Exec(ctx, `DROP TABLE arket_v1.case_chat`); err != nil {
		t.Fatal(err)
	}
	if err := db.CheckSchema(ctx); err == nil {
		t.Fatal("preflight missed the absent table")
	}
	if err := db.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if err := db.Pool.QueryRow(ctx, existing).Scan(&after); err != nil || before != after {
		t.Fatal("upgrade changed saved records", err)
	}
}
