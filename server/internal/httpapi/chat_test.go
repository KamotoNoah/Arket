package httpapi

import (
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
)

func TestChatReadReceiptsAreExactPrivateAndIdempotent(t *testing.T) {
	ctx := t.Context()
	f := fundedCancellation(t, "buyer", "payment_sent")
	send := func(b *browser) string {
		t.Helper()
		cmd := tradeSigned(b, f.trade, "chat", market.TradePayload{Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32)})
		b.call(t, "command", cmd, 200, nil)
		return cmd.Command.CommandId
	}
	first, second, reply, last := send(f.buyer), send(f.buyer), send(f.seller), send(f.buyer)
	page := func(b *browser, after string) wire.ChatPage {
		t.Helper()
		var p wire.ChatPage
		b.call(t, "chat", map[string]string{"id": f.trade.Id, "actor": b.actor, "after": after}, 200, &p)
		return p
	}
	ack := func(b *browser, ids ...string) map[string]any {
		return map[string]any{"id": f.trade.Id, "actor": b.actor, "seen": ids}
	}
	before, err := f.db.Cursor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	initial := page(f.seller, "")
	if len(initial.Messages) != 4 || len(initial.Pending)+len(initial.Read)+len(initial.Seen) != 0 {
		t.Fatal("unexpected initial conversation")
	}
	// A read of the transcript is never a receipt. A peer cannot mark their
	// own messages read, even as one element in an otherwise valid batch.
	f.buyer.call(t, "chat", ack(f.seller, first), 403, nil)
	f.seller.call(t, "chat", ack(f.seller, first, reply), 409, nil)
	f.seller.call(t, "chat", ack(f.seller, first, f.trade.Id), 409, nil)
	f.seller.call(t, "chat", ack(f.seller, first, first), 409, nil)
	f.seller.call(t, "chat", ack(f.seller, "bad-id"), 400, nil)
	f.seller.call(t, "chat", ack(f.seller, make([]string, 101)...), 400, nil)
	if len(page(f.buyer, last).Read) != 0 {
		t.Fatal("an invalid or implicit receipt changed another participant's status")
	}

	// Retry the same visibility batch concurrently, skipping the first
	// message. Only the newly read messages should advance.
	results := make(chan wire.ServiceResponse, 2)
	for range 2 {
		go func() { results <- f.seller.invoke("chat", ack(f.seller, second, last)) }()
	}
	for range 2 {
		if r := <-results; r.Status != 200 || r.Payload != "{}" {
			t.Fatalf("unexpected receipt response %d", r.Status)
		}
	}
	buyer, seller := page(f.buyer, last), page(f.seller, last)
	want := []string{second, last}
	if !slices.Equal(buyer.Read, want) || !slices.Equal(seller.Seen, want) ||
		len(buyer.Seen)+len(seller.Read)+len(buyer.Messages)+len(seller.Messages) != 0 {
		t.Fatal("read status lost, reversed or advanced beyond visible messages")
	}
	high, err := f.db.Cursor(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, b := range []*browser{f.buyer, f.seller} {
		hash := tokenHash(b.token + b.channel.Hex())
		p, err := f.db.Events(ctx, hash, before, high)
		if err != nil {
			t.Fatal(err)
		}
		if b == f.buyer {
			if len(p.Events) != 1 || p.Events[0].Change.Kind != "chat_changed" || p.Events[0].Change.Update != nil {
				t.Fatal("sender should receive one silent refresh")
			}
		} else if len(p.Events) != 0 {
			t.Fatal("acknowledgement echoed to reader")
		}
		if _, alert, err := f.db.Notices(ctx, hash, b.actor, before, time.Now().Unix()+60); err != nil || alert {
			t.Fatal("read receipt triggered an alert", err)
		}
	}
	audit, err := f.db.AdminSnapshot(ctx, store.AdminQuery{View: "activity", TradeId: f.trade.Id})
	if err != nil || len(audit.Activity) != 4 {
		t.Fatal("read receipts appeared in operator activity", err)
	}

	f.buyer.call(t, "chat", ack(f.buyer, reply), 200, nil)
	seller = page(f.seller, "")
	if !slices.Equal(seller.Read, []string{reply}) || !slices.Equal(seller.Seen, want) ||
		!reflect.DeepEqual(seller.Messages, initial.Messages) || f.current().Revision != "5" {
		t.Fatal("a receipt changed the transcript or financial revision")
	}
	d, _ := market.ReadDetails(f.trade)
	open := tradeSigned(f.buyer, f.trade, "dispute", market.TradePayload{
		Generation: d.Generation, PreviousState: string(f.trade.State), Refresh: f.refresh, Locks: d.Locks,
	})
	f.buyer.call(t, "command", open, 200, nil)
	f.seller.call(t, "chat", ack(f.seller, first), 409, nil)
	var frozen []wire.SignedTradeCommand
	f.seller.call(t, "chat", map[string]any{"id": f.trade.Id, "all": true}, 200, &frozen)
	if !reflect.DeepEqual(initial.Messages, frozen) {
		t.Fatal("receipts leaked into disputed chat evidence")
	}
}
