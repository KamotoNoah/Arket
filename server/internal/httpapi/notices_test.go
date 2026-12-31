package httpapi

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"strconv"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"fiatjaf.com/nostr"
)

func noticeGrant(b *browser, channel nostr.PubKey, floor string) wire.NoticeRequest {
	p := wire.NoticeRequest{SessionHash: tokenHash(b.token + b.channel.Hex()), Floor: floor, After: floor, Expires: time.Now().Unix() + 3600}
	signed, _ := json.Marshal([]string{"arket.notice.v1", market.Network, market.Coordinator, fixtureService.Hex(),
		channel.Hex(), p.SessionHash, floor, strconv.FormatInt(p.Expires, 10)})
	p.Signature = hex.EncodeToString(ed25519.Sign(b.key, signed))
	return p
}

func TestNoticeInputRejectsInvalidRequestsBeforeDatabaseAccess(t *testing.T) {
	channel := nostr.Generate().Public()
	p := wire.NoticeRequest{SessionHash: randomToken(), Floor: "10", After: "10", Expires: time.Now().Unix() + 60}
	check := func(request any, token string, want int) {
		t.Helper()
		if got := fixtureRequest(&API{}, channel, token, "notices", request); got.Status != want {
			t.Fatalf("notice status %d, want %d", got.Status, want)
		}
	}
	check(p, randomToken(), 400)
	check(map[string]any{"history": true}, "", 400)
	for _, bad := range []string{"", "-1", "01", "9", "9999999999999999999"} {
		q := p
		q.After = bad
		check(q, "", 400)
	}
	for _, expires := range []int64{0, time.Now().Unix(), time.Now().Unix() + 7*3600} {
		q := p
		q.Expires = expires
		check(q, "", 401)
	}
}

func TestNoticeProofBoundToObserverAndFreshChannel(t *testing.T) {
	db, server := setup(t)
	b, other := newBrowser(t, server), newBrowser(t, server)
	channel := nostr.Generate().Public()
	p := noticeGrant(b, channel, "0")
	check := func(author nostr.PubKey, request wire.NoticeRequest, want int) {
		t.Helper()
		got := fixtureRequest(b.api, author, "", "notices", request)
		if got.Status != want {
			t.Fatalf("notice status %d, want %d", got.Status, want)
		}
	}
	check(channel, p, 200)
	check(nostr.Generate().Public(), p, 401)
	check(b.channel, noticeGrant(b, b.channel, "0"), 401)
	for _, change := range []func(*wire.NoticeRequest){
		func(q *wire.NoticeRequest) { q.SessionHash = tokenHash(other.token + other.channel.Hex()) },
		func(q *wire.NoticeRequest) { q.Signature = strings.Repeat("0", 128) },
		func(q *wire.NoticeRequest) { q.Expires++ },
		func(q *wire.NoticeRequest) { q.Floor, q.After = "1", "1" },
	} {
		q := p
		change(&q)
		check(channel, q, 401)
	}
	ahead := p
	ahead.After = "999999999999999999"
	check(channel, ahead, 409)
	// Neither the grant, its session hash nor a copied token can read the
	// participant stream on the separate channel.
	for _, token := range []string{"", p.SessionHash, b.token} {
		if got := fixtureRequest(b.api, channel, token, "changes", p); got.Status != 401 {
			t.Fatal("notice channel gained observer access")
		}
	}
	for _, sql := range []string{
		"UPDATE arket_v1.sessions SET expires_at=now() WHERE token_hash=$1",
		"DELETE FROM arket_v1.sessions WHERE token_hash=$1",
	} {
		if _, err := db.Pool.Exec(t.Context(), sql, p.SessionHash); err != nil {
			t.Fatal(err)
		}
		check(channel, p, 401)
	}
}

func TestNoticePrivateEventsAfterSignedFloor(t *testing.T) {
	db, server := setup(t)
	observer, seller, buyer := newBrowser(t, server), newBrowser(t, server), newBrowser(t, server)
	private, maker := nostr.Generate().Public(), nostr.Generate().Public()
	ctx := t.Context()
	const id = "90000000-0000-4000-8000-000000000001"
	if _, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
		(id,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture)
		VALUES ($1,'matched','seller',$2,$3,100000,'USD',10000,$4,true)`, id, seller.actor, buyer.actor, market.PolicyID); err != nil {
		t.Fatal(err)
	}
	both := []string{buyer.actor, seller.actor}
	platform := randomToken()
	emit := func(action, state, actor string, audience []string) string {
		t.Helper()
		kind := "trade_changed"
		if audience == nil {
			kind = "listing_changed"
		} else if action == "chat" || action == "case_reply" || action == "escrow_follow_up" {
			kind = "chat_changed"
		}
		var cursor string
		err := db.Pool.QueryRow(ctx, `WITH changed AS (
			UPDATE arket_v1.trades SET revision=revision+1,state=$2 WHERE id=$1 RETURNING revision)
			INSERT INTO arket_v1.events(kind,trade_id,revision,action,state,actor,audience,occurred_at)
			SELECT $3,$1,revision,$4,$2,$5,$6,now() FROM changed RETURNING seq::text`,
			id, state, kind, action, actor, audience).Scan(&cursor)
		if err != nil {
			t.Fatal(err)
		}
		return cursor
	}
	expect := func(channel nostr.PubKey, p wire.NoticeRequest, cursor string, updated bool) {
		t.Helper()
		got := fixtureRequest(observer.api, channel, "", "notices", p)
		want := `{"cursor":"` + cursor + `","updated":` + strconv.FormatBool(updated) + `}`
		if got.Status != 200 || got.Payload != want {
			t.Fatalf("got %d %s, want only %s", got.Status, got.Payload, want)
		}
	}
	floor := emit("chat", "matched", seller.actor, both)
	p, m := noticeGrant(observer, private, floor), noticeGrant(seller, maker, floor)
	cursor := emit("chat", "matched", seller.actor, both)
	expect(private, p, cursor, false) // No grant for this trade yet.
	var challenge wire.Challenge
	observer.call(t, "challenge", struct{}{}, 200, &challenge)
	proof := market.SessionActorBytes(challenge.Nonce, observer.actor, buyer.actor)
	observer.call(t, "authorize", wire.SessionProof{Nonce: challenge.Nonce, PublicKey: buyer.actor,
		Signature: hex.EncodeToString(ed25519.Sign(buyer.key, proof))}, 204, nil)
	expect(private, p, cursor, true)
	p.After, m.After = cursor, cursor
	expect(private, p, cursor, false)

	// A slow maker poll spans both revisions. A faster poll that already
	// observed the match must not alert again for its own pairing.
	fast := m
	fast.After = emit("match", "matched", buyer.actor, both)
	expect(maker, m, fast.After, true)
	cursor = emit("complete", "matched", seller.actor, both)
	expect(maker, m, cursor, true)
	expect(maker, fast, cursor, false)
	expect(private, p, cursor, true)
	p.After, m.After = cursor, cursor

	for _, row := range []struct {
		action, state, actor string
		audience             []string
		buyer, seller        bool
	}{
		{"match", "matched", buyer.actor, nil, false, false},
		{"match", "matched", buyer.actor, []string{buyer.actor}, false, false},
		{"match", "matched", observer.actor, []string{seller.actor, observer.actor}, false, false},
		{"match", "matched", buyer.actor, both, false, true},
		{"pair_bond", "matched", seller.actor, both, false, false},
		{"complete", "matched", buyer.actor, both, false, false},
		{"complete", "matched", seller.actor, both, true, false},
		{"payout", "funded", buyer.actor, both, true, true},
		{"chat", "funded", buyer.actor, both, false, true},
		{"paid", "payment_sent", buyer.actor, both, false, true},
		{"cancel", "cancelling", seller.actor, both, true, false},
		{"decline", "payment_sent", buyer.actor, both, false, true},
		{"dispute", "disputed", buyer.actor, both, false, true},
		{"case_reply", "disputed", platform, []string{buyer.actor}, true, false},
		{"case_reply", "disputed", platform, []string{seller.actor}, false, true},
		{"escrow_follow_up", "disputed", platform, both, true, true},
		{"ruling", "disputed", platform, both, true, true},
		{"complete", "resolved", platform, both, true, true},
		{"cancel_early", "refunding", buyer.actor, both, false, true},
		{"prepared", "refunding", seller.actor, both, false, false},
		{"review", "refunded", platform, both, true, true},
	} {
		cursor = emit(row.action, row.state, row.actor, row.audience)
		expect(private, p, cursor, row.buyer)
		expect(maker, m, cursor, row.seller)
		p.After, m.After = cursor, cursor
	}
	// A jointly funded match starts the payment window in one event.
	if _, err := db.Pool.Exec(ctx, "UPDATE arket_v1.trades SET maker_role='buyer',maker=taker,taker=maker WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	cursor = emit("match", "funded", seller.actor, both)
	expect(private, p, cursor, true)
	expect(maker, m, cursor, false)
	p.After = cursor
	cursor = emit("replace_payout", "funded", buyer.actor, both)
	expect(private, p, cursor, false)
	p.After = cursor
	emit("cancel", "cancelling", seller.actor, both)
	cursor = emit("retract", "funded", seller.actor, both)
	expect(private, p, cursor, false)
	if _, err := db.Pool.Exec(ctx, "DELETE FROM arket_v1.session_actors WHERE token_hash=$1 AND actor=$2", p.SessionHash, buyer.actor); err != nil {
		t.Fatal(err)
	}
	cursor = emit("chat", "funded", seller.actor, both)
	expect(private, p, cursor, false)
}
