package httpapi

import (
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

// The cancellation fixture normally starts after the funding deadline.
func chatBeforePayment(t *testing.T, makerRole string) (cancellationFixture, market.TradeDetails) {
	t.Helper()
	f := fundedCancellation(t, makerRole, "matched")
	d, err := market.ReadDetails(f.trade)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchedAt = time.Now().Unix() - 1
	d.FundingDeadline = d.MatchedAt + d.DirectFunding.FundingWindow
	proof, err := f.authority.SignMatch(t.Context(), f.trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	market.PutDetails(&f.trade, d)
	settleDetails(t, f.db, f.trade.Id, &d)
	return f, d
}

func TestHeldSellerChatReleasesAfterVisibleRepliesOnce(t *testing.T) {
	f, d := chatBeforePayment(t, "buyer")
	page := func(b *browser, after string) wire.ChatPage {
		t.Helper()
		var result wire.ChatPage
		b.call(t, "chat", map[string]string{"id": f.trade.Id, "actor": b.actor, "after": after}, 200, &result)
		return result
	}
	chat := market.TradePayload{Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32)}
	f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "chat", chat), 409, nil)
	hold := chat
	hold.HoldForPayment = d.Generation
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "chat", hold), 409, nil)
	invalid := hold
	invalid.HoldForPayment = "another-generation"
	f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "chat", invalid), 409, nil)
	invalid = hold
	invalid.FundedOnly = true
	f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "chat", invalid), 409, nil)

	first := tradeSigned(f.seller, f.trade, "chat", hold)
	second := tradeSigned(f.seller, f.trade, "chat", hold)
	late := tradeSigned(f.seller, f.trade, "chat", hold)
	var saved wire.Receipt
	response := f.seller.call(t, "command", first, 200, &saved)
	f.seller.call(t, "command", second, 200, nil)
	if saved.Trade.Revision != f.trade.Revision || saved.Trade.State != "matched" {
		t.Fatal("holding chat modified the trade")
	}
	if p := page(f.seller, ""); len(p.Pending) != 2 || len(p.Messages) != 0 || p.Pending[0].Command != first.Command || p.Pending[0].Recovery != nil {
		t.Fatal("the author could not restore the exact encrypted outbox")
	}
	if p := page(f.buyer, ""); len(p.Pending)+len(p.Messages) != 0 {
		t.Fatal("pending messages reached the buyer")
	}
	f.buyer.call(t, "chat", map[string]any{"id": f.trade.Id, "actor": f.buyer.actor, "seen": []string{first.Command.CommandId}}, 409, nil)
	events := func(want int) {
		t.Helper()
		var count int
		err := f.db.Pool.QueryRow(t.Context(), `SELECT count(*) FROM arket_v1.events
			WHERE trade_id=$1 AND action='chat' AND actor=$2`, f.trade.Id, f.seller.actor).Scan(&count)
		if err != nil || count != want {
			t.Fatalf("seller chat notifications = %d, want %d: %v", count, want, err)
		}
	}
	events(0)
	reply := tradeSigned(f.buyer, f.trade, "chat", chat)
	f.buyer.call(t, "command", reply, 200, nil)
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{
		Generation: d.Generation, Locks: d.Locks, Payout: &f.release, Refresh: f.refresh,
	}), 200, nil)
	if again := f.seller.call(t, "command", first, 200, nil); string(again) != string(response) {
		t.Fatal("lost reply did not replay the original receipt")
	}
	events(1)
	if len(page(f.seller, "").Pending) != 0 {
		t.Fatal("held copy survived release")
	}
	// A previously signed message can race the same payout and arrive later.
	f.seller.call(t, "command", late, 200, &saved)
	suffix := page(f.buyer, reply.Command.CommandId).Messages
	if saved.Trade.State != "funded" || len(suffix) != 3 || suffix[0].Command != first.Command ||
		suffix[1].Command != second.Command || suffix[2].Command != late.Command {
		t.Fatal("delivery skipped, reordered or duplicated messages at payment readiness")
	}
}

func TestHeldSellerChatDiscardedOnCancellationAndExpiry(t *testing.T) {
	f, d := chatBeforePayment(t, "seller")
	hold := market.TradePayload{HoldForPayment: d.Generation, Cipher: strings.Repeat("b", 100), Commitment: strings.Repeat("22", 32)}
	message := tradeSigned(f.seller, f.trade, "chat", hold)
	f.seller.call(t, "command", message, 200, nil)
	var current wire.Receipt
	f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: "matched", Payout: &f.refund}), 200, &current)
	f.seller.call(t, "command", tradeSigned(f.seller, current.Trade, "chat", hold), 409, nil)
	f.buyer.call(t, "command", tradeSigned(f.buyer, current.Trade, "decline", market.TradePayload{}), 200, &current)
	f.seller.call(t, "command", message, 200, nil)
	seller, err := f.db.ChatStatus(t.Context(), f.trade.Id, f.seller.actor, "")
	if err != nil || len(seller.Pending)+len(seller.Messages) != 0 {
		t.Fatal("replaying a cancelled message resurrected it", err)
	}
	f.seller.call(t, "command", tradeSigned(f.seller, current.Trade, "chat", hold), 200, nil)
	// Simulate expiry between acceptance and payout before the cleanup pass.
	if n, err := f.db.Pool.Exec(t.Context(), `UPDATE arket_v1.pending_chat SET expires_at=0 WHERE trade_id=$1`, f.trade.Id); err != nil || n.RowsAffected() != 1 {
		t.Fatal("missing held message", err)
	}
	f.buyer.call(t, "command", tradeSigned(f.buyer, current.Trade, "payout", market.TradePayload{
		Generation: d.Generation, Locks: d.Locks, Payout: &f.release, Refresh: f.refresh,
	}), 200, nil)
	if messages, err := f.db.ChatAll(t.Context(), f.trade.Id); err != nil || len(messages) > 0 {
		t.Fatal("cancelled or expired chat entered the evidence transcript", err)
	}
}
