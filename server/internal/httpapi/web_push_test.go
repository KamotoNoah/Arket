package httpapi

import (
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"arket/server/internal/store"
	"arket/server/internal/wire"
)

const webPushTestEndpoint = "https://fcm.googleapis.com/fcm/send/device-capability"

func signedWebPush(b *browser, action, endpoint string) alertProof {
	raw, _ := json.Marshal(store.WebPushRequest{Action: action, Endpoint: endpoint})
	p := alertProof{Account: hex.EncodeToString(b.standingKey.Public().(ed25519.PublicKey)), At: time.Now().Unix(), Request: string(raw)}
	p.Signature = hex.EncodeToString(ed25519.Sign(b.standingKey, p.bytes("arket.web-push.v1", fixtureService.Hex(), b.channel.Hex(), b.actor)))
	return p
}

func TestWebPushSettingsAndRevocation(t *testing.T) {
	db, server := setup(t)
	b, other := newBrowser(t, server), newBrowser(t, server)
	ctx := t.Context()
	call := func(b *browser, p alertProof, want int) store.WebPushStatus {
		t.Helper()
		var result store.WebPushStatus
		raw := b.call(t, "web_push", p, want, &result)
		if strings.Contains(string(raw), "device-capability") {
			t.Fatal("response leaked endpoint")
		}
		return result
	}
	if call(b, signedWebPush(b, "status", ""), 200).Available {
		t.Fatal("push enabled by default")
	}
	call(b, signedWebPush(b, "subscribe", webPushTestEndpoint), 409)
	const key = "fixture-key"
	for range 2 {
		if err := db.InitializeWebPush(ctx, key); err != nil {
			t.Fatal(err)
		}
	}
	b.api.WebPushPublicKey = key
	if status := call(b, signedWebPush(b, "status", ""), 200); !status.Available || status.PublicKey != key || status.Subscribed {
		t.Fatal("bad status")
	}
	proof := signedWebPush(b, "subscribe", webPushTestEndpoint)
	call(other, proof, 403)
	for _, edit := range []func(*alertProof){
		func(p *alertProof) { p.Request = strings.Replace(p.Request, "device-capability", "another-device", 1) },
		func(p *alertProof) { p.Account = other.actor },
		func(p *alertProof) { p.At -= 200 },
		func(p *alertProof) {
			p.Signature = hex.EncodeToString(ed25519.Sign(b.standingKey, p.bytes("arket.telegram.v1", fixtureService.Hex(), b.channel.Hex(), b.actor)))
		},
	} {
		p := proof
		edit(&p)
		call(b, p, 403)
	}
	call(b, signedWebPush(b, "subscribe", "https://localhost/untrusted"), 400)
	call(b, signedWebPush(b, "subscribe", ""), 400)
	call(b, signedWebPush(b, "bulk", ""), 400)
	if result := call(b, proof, 200); !result.Subscribed || result.Expires < time.Now().Add(29*24*time.Hour).Unix() {
		t.Fatal("missing subscription or expiry")
	}
	if call(other, signedWebPush(other, "status", webPushTestEndpoint), 200).Subscribed {
		t.Fatal("leaked subscription")
	}
	occupied := signedWebPush(other, "subscribe", webPushTestEndpoint)
	call(other, occupied, 409)
	call(other, signedWebPush(other, "unsubscribe", webPushTestEndpoint), 200)
	if !call(b, signedWebPush(b, "status", webPushTestEndpoint), 200).Subscribed {
		t.Fatal("another account removed subscription")
	}
	if _, err := db.Pool.Exec(ctx, "UPDATE arket_v1.web_push_subscriptions SET expires_at=now()+interval '1 hour'"); err != nil {
		t.Fatal(err)
	}
	if result := call(b, signedWebPush(b, "renew", webPushTestEndpoint), 200); !result.Subscribed || result.Expires < time.Now().Add(29*24*time.Hour).Unix() {
		t.Fatal("renew did not extend")
	}
	call(b, signedWebPush(b, "unsubscribe", webPushTestEndpoint), 200)
	call(b, proof, 409)
	call(other, occupied, 409)
	old := signedWebPush(b, "renew", webPushTestEndpoint)
	old.At++
	old.Signature = hex.EncodeToString(ed25519.Sign(b.standingKey, old.bytes("arket.web-push.v1", fixtureService.Hex(), b.channel.Hex(), b.actor)))
	if call(b, old, 200).Subscribed {
		t.Fatal("renew recreated a revoked subscription")
	}
	for _, suffix := range []string{"a", "b", "c", "d", "e"} {
		call(b, signedWebPush(b, "subscribe", webPushTestEndpoint+suffix), 200)
	}
	refused := signedWebPush(b, "subscribe", webPushTestEndpoint+"f")
	call(b, refused, 409)
	call(b, signedWebPush(b, "unsubscribe", webPushTestEndpoint+"e"), 200)
	call(b, refused, 409)
	call(b, signedWebPush(b, "subscribe", webPushTestEndpoint+"g"), 200)
	if _, err := db.Pool.Exec(ctx, "UPDATE arket_v1.web_push_subscriptions SET expires_at=now() WHERE endpoint=$1", webPushTestEndpoint+"a"); err != nil {
		t.Fatal(err)
	}
	if call(b, signedWebPush(b, "renew", webPushTestEndpoint+"a"), 200).Subscribed {
		t.Fatal("renew recreated an expired subscription")
	}
	if err := db.CleanWebPush(ctx); err != nil {
		t.Fatal(err)
	}
	if err := db.InitializeWebPush(ctx, "new-key"); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := db.Pool.QueryRow(ctx, "SELECT count(*) FROM arket_v1.web_push_subscriptions").Scan(&count); err != nil || count != 0 {
		t.Fatal("key rotation kept old endpoints", err)
	}
}

func TestWebPushOfflineWakeup(t *testing.T) {
	db, server := setup(t)
	maker, taker, other := newBrowser(t, server), newBrowser(t, server), newBrowser(t, server)
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	exec := func(sql string, args ...any) { t.Helper(); _, err := db.Pool.Exec(ctx, sql, args...); must(err) }
	const id = "00000000-0000-4000-8000-000000000001"
	const key = "test-vapid"
	must(db.InitializeWebPush(ctx, key))
	maker.api.WebPushPublicKey = key
	exec("UPDATE arket_v1.trades SET maker=$1,taker=$2,maker_role='buyer',state='matched' WHERE id=$3", maker.actor, taker.actor, id)
	both := []string{maker.actor, taker.actor}
	emit := func(action, actor string, audience []string) {
		t.Helper()
		exec(`WITH changed AS (UPDATE arket_v1.trades SET revision=revision+1 WHERE id=$1 RETURNING revision)
			INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,audience,occurred_at)
			SELECT 'trade_changed',$1,revision,$2,$3,'matched',$4,now() FROM changed`, id, actor, action, audience)
	}
	emit("match", taker.actor, both)
	for i, b := range []*browser{taker, maker, other} {
		p := signedWebPush(b, "subscribe", webPushTestEndpoint+[]string{"taker", "maker", "unrelated"}[i])
		b.call(t, "web_push", p, 200, nil)
		if b != other {
			_, err := db.SaveCoordinatorRecovery(ctx, wire.StoredCoordinatorRecovery{Recovery: wire.CoordinatorRecovery{Account: p.Account, TradeId: id, Actor: b.actor}})
			must(err)
		}
	}
	exec("DELETE FROM arket_v1.sessions")
	// No live wallet, session, Telegram bot, or configured observer needed.
	fresh := &store.Store{Pool: db.Pool}
	drain := func() {
		t.Helper()
		for range 4 {
			more, err := fresh.DispatchWebPushEvents(ctx)
			must(err)
			if !more {
				return
			}
		}
		t.Fatal("cursor did not advance")
	}
	claim := func(want string) *store.PushDelivery {
		t.Helper()
		drain()
		item, _, err := fresh.ClaimWebPush(ctx)
		must(err)
		if want == "" && item != nil || want != "" && (item == nil || item.Endpoint != webPushTestEndpoint+want) {
			t.Fatal("unexpected recipient for", want)
		}
		return item
	}
	claim("") // No delivery from before opt-in.
	// A buyer maker still needs to unlock and verify escrow when the
	// coordinator finishes pairing before the push dispatcher runs.
	emit("match", other.actor, []string{maker.actor, other.actor})
	emit("complete", taker.actor, both)
	claim("") // Neither a former taker nor a taker's recovery is a new match.
	emit("match", taker.actor, both)
	emit("complete", maker.actor, both)
	must(fresh.FinishWebPush(ctx, *claim("maker"), false, false))
	exec("UPDATE arket_v1.web_push_subscriptions SET due_at=now()")
	claim("")

	exec("UPDATE arket_v1.trades SET maker_role='seller' WHERE id=$1", id)
	emit("complete", maker.actor, []string{maker.actor})
	claim("") // Taker absent from the original audience.
	emit("pair_bond", maker.actor, both)
	claim("") // Submitted, still awaiting actual observation.
	emit("complete", maker.actor, both)
	first := claim("taker")
	claim("") // Another worker cannot take the live lease.
	emit("chat", maker.actor, both)
	drain()
	must(fresh.FinishWebPush(ctx, *first, false, false))
	exec("UPDATE arket_v1.web_push_subscriptions SET due_at=now()")
	message := claim("taker")
	if message.Seq == first.Seq {
		t.Fatal("late acknowledgement erased new activity")
	}
	must(fresh.FinishWebPush(ctx, *message, false, true))
	claim("") // A transient provider failure schedules a bounded retry.
	for range 2 {
		exec("UPDATE arket_v1.web_push_subscriptions SET due_at=now()")
		retry := claim("taker")
		must(fresh.FinishWebPush(ctx, *retry, false, true))
	}
	exec("UPDATE arket_v1.web_push_subscriptions SET due_at=now()")
	claim("")
	emit("chat", taker.actor, both)
	expired := claim("maker")
	must(fresh.FinishWebPush(ctx, *expired, true, false))
	emit("chat", taker.actor, both)
	claim("")
	var remaining int
	must(db.Pool.QueryRow(ctx, "SELECT count(*) FROM arket_v1.web_push_participants WHERE actor=$1", maker.actor).Scan(&remaining))
	if remaining != 0 {
		t.Fatal("provider revocation left participant links behind")
	}

	// The real consumer must pick up work left by a previous process without
	// any future event. A stalled provider cannot hold the DB pool or shutdown.
	emit("chat", maker.actor, both)
	exec("UPDATE arket_v1.web_push_subscriptions SET due_at=now()")
	run, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	sent := make(chan string, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		maker.api.MonitorWebPush(run, func(ctx context.Context, endpoint string) int {
			sent <- endpoint
			<-ctx.Done()
			return 0
		})
	}()
	select {
	case endpoint := <-sent:
		if endpoint != webPushTestEndpoint+"taker" {
			t.Fatal("wrong device after restart")
		}
		cancel()
	case <-run.Done():
		t.Fatal("missed offline notification on startup")
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("worker did not shut down")
	}
}
