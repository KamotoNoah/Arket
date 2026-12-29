package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"context"
	"encoding/json"
	"fiatjaf.com/nostr"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func adminRequest(t *testing.T, handler http.Handler, signed wire.SignedTradeCommand) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	api := handler.(*applicationFixture).api
	fixtureResult(w, fixtureRequest(api, nostr.Generate().Public(), "", "admin", signed))
	return w
}

func TestAdminRequiresPinnedFreshSignatureAndBoundQuery(t *testing.T) {
	a, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	other, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	handler := (&API{TradeAuthority: a}).testHandler(nil)
	trade := wire.Trade{Id: "00000000-0000-4000-8000-000000000000", Revision: "0"}
	for _, item := range []struct {
		name    string
		key     *market.Authority
		action  wire.TradeCommandAction
		payload any
		tamper  bool
		status  int
	}{
		{"wrong key", other, "admin", map[string]any{"at": time.Now().Unix(), "view": "disputes"}, false, 403},
		{"wrong action", a, "review", map[string]any{"at": time.Now().Unix(), "view": "disputes"}, false, 403},
		{"expired", a, "admin", map[string]any{"at": time.Now().Unix() - 121, "view": "disputes"}, false, 400},
		{"unknown view", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "secrets"}, false, 400},
		{"bad cursor", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "activity", "after": "-1"}, false, 400},
		{"oversize search", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs", "search": strings.Repeat("x", 129)}, false, 400},
		{"unknown state", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "trades", "state": "invented"}, false, 400},
		{"unknown action", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "activity", "action": "secret"}, false, 400},
		{"unknown method", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs", "method": "secret"}, false, 400},
		{"invalid time", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "activity", "from": "yesterday"}, false, 400},
		{"reversed range", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs", "from": "2026-11-04T00:00:00Z", "until": "2026-11-03T00:00:00Z"}, false, 400},
		{"ignored filter", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs", "state": "disputed"}, false, 400},
		{"missing inspection id", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "trade"}, false, 400},
		{"invalid inspection id", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "trade", "trade_id": "secret"}, false, 400},
		{"inspection cursor", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "trade", "trade_id": trade.Id, "after": "1"}, false, 400},
		{"ignored trade scope", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs", "trade_id": trade.Id}, false, 400},
		{"changed query", a, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs"}, true, 403},
	} {
		t.Run(item.name, func(t *testing.T) {
			signed := arbiterSigned(t, item.key, trade, item.action, item.payload)
			if item.tamper {
				signed.Command.Payload = strings.ReplaceAll(signed.Command.Payload, "logs", "trades")
			}
			if w := adminRequest(t, handler, signed); w.Code != item.status {
				t.Fatalf("status %d: %s", w.Code, w.Body.String())
			}
		})
	}
	w := adminRequest(t, handler, arbiterSigned(t, a, trade, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs"}))
	if w.Code != 200 {
		t.Fatalf("request logs depend on unavailable SQL: %s", w.Body.String())
	}
}

func TestAdminInspectionUsesStoredTermsAndScopedPagedTimeline(t *testing.T) {
	f := fundedCancellation(t, "seller", "payment_sent")
	handler := (&API{Store: f.db, TradeAuthority: f.authority}).testHandler(nil)
	ctx := context.Background()
	_, err := f.db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,occurred_at,state) SELECT 'trade_changed',$1,n,$2,'paid',clock_timestamp(),'payment_sent' FROM generate_series(1,70) n`, f.trade.Id, f.buyer.actor)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision) SELECT 'trade_changed','00000000-0000-4000-8000-000000000001',n FROM generate_series(1,70) n`)
	if err != nil {
		t.Fatal(err)
	}
	load := func(view, after, id string) wire.AdminSnapshot {
		t.Helper()
		w := adminRequest(t, handler, arbiterSigned(t, f.authority, f.trade, "admin", map[string]any{"at": time.Now().Unix(), "view": view, "trade_id": id, "after": after}))
		if w.Code != 200 {
			t.Fatalf("inspection status %d: %s", w.Code, w.Body.String())
		}
		var out wire.AdminSnapshot
		if json.Unmarshal(w.Body.Bytes(), &out) != nil {
			t.Fatal("invalid inspection response")
		}
		return out
	}
	out := load("trade", "", f.trade.Id)
	if out.Inspection == nil || out.Inspection.Id != f.trade.Id || len(out.Inspection.Escrows) != market.EscrowLockCount || out.Inspection.PrincipalSats != "100000" || len(out.Inspection.Participants) != 4 || len(out.Inspection.Transactions) == 0 {
		t.Fatal("missing organized financial projection")
	}
	if len(out.Activity) != 50 || out.Next == nil {
		t.Fatal("unbounded inspection timeline")
	}
	for _, event := range out.Activity {
		if event.TradeId != f.trade.Id {
			t.Fatal("another trade leaked into scoped timeline")
		}
	}
	next := load("activity", *out.Next, f.trade.Id)
	if len(next.Activity) != 20 || next.Next != nil || next.Inspection != nil {
		t.Fatal("timeline page reread the financial snapshot or lost history")
	}
	before, err := f.db.PublicTrade(ctx, f.trade.Id)
	if err != nil {
		t.Fatal(err)
	}
	again := load("trade", "", f.trade.Id)
	after, err := f.db.PublicTrade(ctx, f.trade.Id)
	if err != nil || *before.Details != *after.Details || before.Revision != after.Revision || len(again.Inspection.Transactions) != len(out.Inspection.Transactions) {
		t.Fatal("inspection mutated financial records")
	}
	missing := adminRequest(t, handler, arbiterSigned(t, f.authority, f.trade, "admin", map[string]any{"at": time.Now().Unix(), "view": "trade", "trade_id": "40000000-0000-4000-8000-000000000001"}))
	if missing.Code != 404 {
		t.Fatal("missing trade must be explicit")
	}
}

func TestAdminResolvedTradeFeesAndReview(t *testing.T) {
	db, _ := setup(t)
	ctx := context.Background()
	const id = "10000000-0000-4000-8000-000000000001"
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	details, err := json.Marshal(market.TradeDetails{Arbiter: authority.PublicKey, StatementDeadline: time.Now().Unix() - 60, Dispute: &wire.SignedTradeCommand{}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
		(id,state,maker_role,maker,principal_sats,maximum_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
		VALUES ($1,'resolved','buyer',repeat('c',64),123457,140000,'USD',10000,$2,true,$3),
		       ('10000000-0000-4000-8000-000000000002','disputed','buyer',repeat('d',64),100000,100000,'USD',10000,$2,true,'{}')`, id, market.PolicyID, string(details))
	if err != nil {
		t.Fatal(err)
	}
	a := API{Store: db, TradeAuthority: authority, AdminWebDir: filepath.Join(t.TempDir(), "web")}
	load := func(view, tradeID string) wire.AdminSnapshot {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"at": time.Now().Unix(), "view": view, "trade_id": tradeID})
		out, failure := a.readAdmin(ctx, body)
		if failure != nil {
			t.Fatalf("%s: %v", view, failure)
		}
		return out
	}
	for _, view := range []string{"disputes", "trades"} {
		trades := load(view, "").Trades
		var found, current bool
		for _, tr := range trades {
			if tr.Id == id {
				found = tr.Details == nil && tr.PrincipalSats == "123457" && tr.MakerFeeSats == "618" &&
					tr.TakerFeeSats == "1235" && tr.MakerBondSats == "7000" && tr.TakerBondSats == "6173"
			}
			if tr.State == "disputed" && tr.MakerFeeSats == "500" && tr.TakerFeeSats == "1000" {
				current = true
			}
		}
		if !found || !current {
			t.Fatalf("%s lost a resolved or disputed trade", view)
		}
	}
	inspection := load("trade", id).Inspection
	if inspection == nil || inspection.MakerFeeSats == nil || *inspection.MakerFeeSats != "618" || inspection.TakerFeeSats == nil || *inspection.TakerFeeSats != "1235" {
		t.Fatal("inspection fees differ from the summary")
	}
	if _, failure := a.reviewCase(ctx, id, "review"); failure != nil {
		t.Fatalf("resolved case unavailable for review: %v", failure)
	}
	w := httptest.NewRecorder()
	a.adminCase(w, httptest.NewRequest("POST", "/api/admin/review", strings.NewReader(`{"trade":"`+id+`"}`)), "review")
	if w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), "helper is unavailable") {
		t.Fatalf("missing helper was reported as a case failure: %d %s", w.Code, w.Body.String())
	}
}

func TestAdminBoundedSummariesEventsAndSafeRequestLogs(t *testing.T) {
	db, _ := setup(t)
	a, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	handler := (&API{Store: db, TradeAuthority: a}).testHandler(nil)
	ctx := context.Background()
	for i := 0; i < 53; i++ {
		id := fmt.Sprintf("10000000-0000-4000-8000-%012d", i)
		state := "disputed"
		if i == 52 {
			state = "resolved"
		}
		_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details) VALUES($1,$2,'buyer',repeat('c',64),100000,'USD',10000,$3,true,'{"evidence":"private-recovery-and-evidence"}')`, id, state, market.PolicyID)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision) VALUES('trade_changed',$1,1)`, id)
		if err != nil {
			t.Fatal(err)
		}
	}
	load := func(view, filter, after string) wire.AdminSnapshot {
		t.Helper()
		w := adminRequest(t, handler, arbiterSigned(t, a, wire.Trade{Id: "00000000-0000-4000-8000-000000000000", Revision: "0"}, "admin", map[string]any{"at": time.Now().Unix(), "view": view, "filter": filter, "after": after}))
		if w.Code != 200 {
			t.Fatalf("status %d: %s", w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "private-recovery-and-evidence") {
			t.Fatal("private trade details leaked")
		}
		var out wire.AdminSnapshot
		if err = json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	first := load("disputes", "open", "")
	if len(first.Trades) != 50 || first.Next == nil || first.Counts == nil || (*first.Counts)["disputed"] != "52" {
		t.Fatalf("bad first page: %d", len(first.Trades))
	}
	second := load("disputes", "open", *first.Next)
	if len(second.Trades) != 2 || second.Next != nil || second.Trades[0].Id <= first.Trades[49].Id {
		t.Fatal("incorrect trade boundary")
	}
	activity := load("activity", "", "")
	if len(activity.Activity) != 50 || activity.Next == nil {
		t.Fatal("unbounded event page")
	}
	more := load("activity", "", *activity.Next)
	if len(more.Activity) != 3 || more.Next != nil || more.Activity[0].Seq == activity.Activity[49].Seq {
		t.Fatal("incorrect event boundary")
	}
	// Arbitrary paths, queries and bodies must never be retained as operator logs.
	for i := 0; i < 510; i++ {
		fixtureRequest(handler.(*applicationFixture).api, nostr.Generate().Public(), "", "snapshot", map[string]string{"private": "seed-and-bank-details"})
	}
	logs := load("logs", "errors", "")
	if len(logs.Logs) != 50 || logs.Next == nil {
		t.Fatal("incorrect request log page")
	}
	for _, log := range logs.Logs {
		if log.Route != "snapshot" || log.Status != 401 || log.DurationMs < 0 {
			t.Fatalf("unsafe or incorrect request metadata: %#v", log)
		}
	}
	count := len(logs.Logs)
	for logs.Next != nil {
		logs = load("logs", "errors", *logs.Next)
		count += len(logs.Logs)
	}
	// Reading logs itself adds a completed request and can evict older entries.
	if count > 500 || count < 480 {
		t.Fatalf("unbounded ring: %d", count)
	}
}

func TestAdminCommandTimelineIsAtomicExactAndSearchable(t *testing.T) {
	db, _ := setup(t)
	ctx := context.Background()
	a, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	handler := (&API{Store: db, TradeAuthority: a}).testHandler(nil)
	id := "20000000-0000-4000-8000-000000000001"
	actor := strings.Repeat("c", 64)
	raw := "{}"
	trade := wire.Trade{Id: id, MakerRole: "buyer", Maker: actor, PrincipalSats: "100000", FiatCurrency: "USD", FiatMinor: "10000", PolicyId: market.PolicyID, Fixture: true, Details: &raw}
	command := wire.TradeCommand{TradeId: id, Actor: actor, CommandId: "20000000-0000-4000-8000-000000000002", Action: "draft", ExpectedRevision: "0"}
	for i := 0; i < 2; i++ {
		out, err := db.ApplyTrade(ctx, command, trade, nil, time.Time{}, nil)
		if err != nil || out.Status != 200 {
			t.Fatalf("draft/replay failed: %d %v", out.Status, err)
		}
	}
	load := func(view string, filters map[string]any) wire.AdminSnapshot {
		t.Helper()
		payload := map[string]any{"at": time.Now().Unix(), "view": view}
		for key, value := range filters {
			payload[key] = value
		}
		w := adminRequest(t, handler, arbiterSigned(t, a, wire.Trade{Id: id, Revision: "0"}, "admin", payload))
		if w.Code != 200 {
			t.Fatalf("admin status %d: %s", w.Code, w.Body.String())
		}
		var out wire.AdminSnapshot
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	// Public listing hints are not a second action in the audit timeline. A
	// retained event with no metadata must stay unknown rather than be backdated.
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision) VALUES('listing_changed',$1,1),('chat_changed',$1,2)`, id)
	if err != nil {
		t.Fatal(err)
	}
	all := load("activity", map[string]any{"search": strings.ToUpper(id)})
	if len(all.Activity) != 2 || all.Activity[0].At != nil || all.Activity[0].Actor != nil {
		t.Fatal("duplicate hints or invented historical metadata")
	}
	from := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	until := time.Now().Add(time.Minute).UTC().Format(time.RFC3339)
	found := load("activity", map[string]any{"search": strings.ToUpper(actor), "action": "draft", "state": "draft", "from": from, "until": until})
	if len(found.Activity) != 1 {
		t.Fatalf("filtered activity: %d", len(found.Activity))
	}
	e := found.Activity[0]
	if e.At == nil || e.Actor == nil || *e.Actor != actor || e.CommandId == nil || *e.CommandId != command.CommandId || e.ActorRole == nil || *e.ActorRole != "buyer" {
		t.Fatal("missing exact actor/action/time binding")
	}
	if len(load("trades", map[string]any{"search": actor[:12], "state": "draft"}).Trades) != 1 || len(load("trades", map[string]any{"search": "%"}).Trades) != 0 {
		t.Fatal("trade search must filter in SQL and treat wildcards literally")
	}
	if len(load("activity", map[string]any{"search": command.CommandId}).Activity) != 1 {
		t.Fatal("command reference search failed")
	}
	command.CommandId = "20000000-0000-4000-8000-000000000003"
	command.Action = "match"
	command.ExpectedRevision = "99"
	trade.State = "matched"
	out, err := db.ApplyTrade(ctx, command, trade, nil, time.Time{}, nil)
	if err != nil || out.Status != 409 {
		t.Fatalf("expected rejected revision: %d %v", out.Status, err)
	}
	if len(load("activity", map[string]any{"search": command.CommandId}).Activity) != 0 {
		t.Fatal("rejection must not manufacture a committed action")
	}
	// Matching rows beyond a full page of unrelated events remain discoverable.
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,occurred_at) SELECT 'chat_changed',$1,n,$2,CASE WHEN n%2=0 THEN 'chat' ELSE 'paid' END,clock_timestamp() FROM generate_series(3,107) n`, id, actor)
	if err != nil {
		t.Fatal(err)
	}
	page := load("activity", map[string]any{"action": "chat", "search": actor})
	if len(page.Activity) != 50 || page.Next == nil {
		t.Fatal("filter before page limit")
	}
	more := load("activity", map[string]any{"action": "chat", "search": actor, "after": *page.Next})
	if len(more.Activity) != 2 || more.Next != nil {
		t.Fatal("filtered page boundary lost actions")
	}
}

func TestAdminRequestAttributionRequiresAuthentication(t *testing.T) {
	db, _ := setup(t)
	a, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	handler := (&API{Store: db, TradeAuthority: a}).testHandler(nil)
	trade := wire.Trade{Id: "30000000-0000-4000-8000-000000000001", Revision: "0"}
	signed := arbiterSigned(t, a, trade, "review", map[string]any{"at": time.Now().Unix(), "private": "not-a-log-field"})
	call := func(value wire.SignedTradeCommand) int {
		return fixtureRequest(handler.(*applicationFixture).api, nostr.Generate().Public(), "", "arbiter", value).Status
	}
	if call(signed) != 404 {
		t.Fatal("expected authenticated missing-case request")
	}
	signed.Command.Actor = strings.Repeat("d", 64)
	if call(signed) != 403 {
		t.Fatal("forged actor accepted")
	}
	query := func(search string) wire.AdminSnapshot {
		t.Helper()
		w := adminRequest(t, handler, arbiterSigned(t, a, trade, "admin", map[string]any{"at": time.Now().Unix(), "view": "logs", "filter": "client_errors", "method": "NOSTR", "action": "review", "search": search, "from": time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)}))
		if w.Code != 200 || strings.Contains(w.Body.String(), "not-a-log-field") {
			t.Fatal("unsafe log query")
		}
		var out wire.AdminSnapshot
		json.Unmarshal(w.Body.Bytes(), &out)
		return out
	}
	logs := query(a.PublicKey)
	if len(logs.Logs) != 1 {
		t.Fatalf("authenticated log count: %d", len(logs.Logs))
	}
	row := logs.Logs[0]
	if row.Actor == nil || *row.Actor != a.PublicKey || row.TradeId == nil || *row.TradeId != trade.Id || row.Code == nil || *row.Code != "trade_missing" || row.Status != 404 {
		t.Fatal("incorrect authenticated request metadata")
	}
	if len(query(strings.Repeat("d", 64)).Logs) != 0 {
		t.Fatal("unverified claimed actor entered request logs")
	}
}

func TestAdminFiltersCoverTradeAndWriterActions(t *testing.T) {
	db, _ := setup(t)
	a := &API{Store: db}
	for _, tc := range []struct {
		view    string
		actions []string
	}{
		{"activity", []string{"pause", "resume", "discard", "bitcoin", "handoff_bitcoin", "case_reply", "escrow_follow_up", "contribution_returned", "return_follow_up", "maker_penalty", "admin", "open_bitcoin"}},
		{"logs", []string{"bitcoin", "handoff_bitcoin", "standing", "status", "claim", "dispatch", "archive", "reconcile", "admin"}},
	} {
		for _, action := range tc.actions {
			raw, _ := json.Marshal(map[string]any{"at": time.Now().Unix(), "view": tc.view, "action": action})
			if _, failure := a.readAdmin(context.Background(), raw); failure != nil {
				t.Errorf("%s action %s rejected: %v", tc.view, action, failure)
			}
		}
	}
}

func TestRequestLogKeepsNewest500InOrderAcrossWraps(t *testing.T) {
	var log requestLog
	start := time.Now()
	for i := 1; i <= 1254; i++ {
		action := "status"
		if i%3 == 0 {
			action = "claim"
		}
		log.addEntry("writer", "NOSTR", 200, start.Add(time.Duration(i)*time.Millisecond), &requestMetadata{action: action})
	}
	for _, q := range []store.AdminQuery{{}, {Action: "claim", From: start.Add(time.Second).Format(time.RFC3339Nano), Until: start.Add(1200 * time.Millisecond).Format(time.RFC3339Nano)}} {
		want, step, last := 1254, 1, 755
		if q.Action != "" {
			want, step, last = 1197, 3, 1002
		}
		var cursor uint64
		for {
			page, next := log.page(cursor, q)
			if len(page) == 0 || len(page) > 50 {
				t.Fatalf("page size %d", len(page))
			}
			for _, row := range page {
				if row.Seq != strconv.Itoa(want) || want < last {
					t.Fatalf("request %s, want %d", row.Seq, want)
				}
				want -= step
			}
			if next == nil {
				break
			}
			if *next != page[len(page)-1].Seq {
				t.Fatal("cursor did not match the returned page")
			}
			cursor, _ = strconv.ParseUint(*next, 10, 64)
		}
		if want >= last {
			t.Fatalf("missing requests from %d", want)
		}
	}
}
