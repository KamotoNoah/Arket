package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"reflect"
	"testing"

	"github.com/arkade-os/arkd/pkg/client-lib/types"
)

func completionSigned(t *testing.T, actor *browser, trade wire.Trade, operation string) wire.SignedTradeCommand {
	t.Helper()
	d, err := market.ReadDetails(trade)
	if err != nil {
		t.Fatal(err)
	}
	signed := tradeSigned(actor, trade, "complete", map[string]string{"generation": d.Generation, "operation": operation})
	signed.Recovery = nil
	return signed
}

func TestPendingMakerObservationNeedsExactOutputAndNeverAuthorizesDispatch(t *testing.T) {
	f, coin := pendingPairing(t)
	api := f.buyer.api
	d, _ := market.ReadDetails(f.trade)
	cmd := scopedCommand(wire.WriterCommand{Key: f.buyer.actor, OperationId: coin.Txid, Phase: "finalize", Action: "dispatch"}, f.trade.Id)
	cmd.Scope.Generation = d.Generation
	signed := completionSigned(t, f.buyer, f.trade, coin.Txid)
	if err := api.authorizeWriterCompletion(cmd, &signed); err != nil {
		t.Fatal(err)
	}
	if checkWriterCompletion(f.trade, d, cmd, &signed, nil) == nil {
		t.Fatal("an observation signature authorized a pairing dispatch")
	}
	t.Run("reject different authority and stale intent before observation", func(t *testing.T) {
		checkRejectedPairing(t, f, d, cmd, signed)
	})

	// Neither a lost indexer update nor a different output grants completion.
	wrong := coin
	wrong.Amount++
	for _, coins := range [][]types.Vtxo{nil, {wrong}} {
		f.reader.coins = coins
		if api.applyWriterCompletion(t.Context(), cmd, &signed) != nil || f.current().Revision != f.trade.Revision {
			t.Fatal("maker completed without observing the exact lock")
		}
	}
	f.reader.coins = []types.Vtxo{coin}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	first := api.applyWriterCompletion(ctx, cmd, &signed)
	if first == nil || first.CommandId != signed.Command.CommandId {
		t.Fatal("disconnect lost completion")
	}
	paired, err := market.ReadDetails(first.Trade)
	if err != nil || !paired.MakerBondPaired || paired.Released != nil || paired.Outcome != "" || paired.Locks[0].Txid != coin.Txid {
		t.Fatal("pairing did not record the exact lock", err)
	}
	reads := f.reader.reads
	f.reader.coins = nil
	var recovered wire.Receipt
	f.buyer.call(t, "command", signed, 200, &recovered)
	if !reflect.DeepEqual(first, &recovered) || !reflect.DeepEqual(first, api.applyWriterCompletion(ctx, cmd, &signed)) || f.reader.reads != reads {
		t.Fatal("direct or attached receipt replay repeated observation or changed the result")
	}
}

func checkRejectedPairing(t *testing.T, f cancellationFixture, d market.TradeDetails, cmd wire.WriterCommand, signed wire.SignedTradeCommand) {
	t.Helper()
	api := f.buyer.api
	for i, alter := range []func(*wire.WriterCommand, *wire.SignedTradeCommand){
		func(c *wire.WriterCommand, _ *wire.SignedTradeCommand) { c.Phase = "submit" },
		func(c *wire.WriterCommand, _ *wire.SignedTradeCommand) { c.Scope.Generation = randomToken() },
		func(c *wire.WriterCommand, _ *wire.SignedTradeCommand) { c.Scope.Actor = f.seller.actor },
		func(c *wire.WriterCommand, _ *wire.SignedTradeCommand) { c.Scope.TradeId = randomToken() },
		func(c *wire.WriterCommand, _ *wire.SignedTradeCommand) { c.OperationId = randomToken() },
		func(_ *wire.WriterCommand, s *wire.SignedTradeCommand) { s.Command.ExpectedRevision = "0" },
		func(_ *wire.WriterCommand, s *wire.SignedTradeCommand) { s.Command.Action = "prepared" },
		func(_ *wire.WriterCommand, s *wire.SignedTradeCommand) { s.Recovery = &wire.CoordinatorRecovery{} },
		func(_ *wire.WriterCommand, s *wire.SignedTradeCommand) { s.TakeObservation = &wire.TakeObservation{} },
	} {
		changed, approval, scope := cmd, signed, *cmd.Scope
		changed.Scope = &scope
		alter(&changed, &approval)
		if api.authorizeWriterCompletion(changed, &approval) == nil {
			t.Fatalf("altered completion %d admitted", i)
		}
	}

	stale := f.trade
	stale.Revision = "0"
	changed := completionSigned(t, f.buyer, stale, cmd.OperationId)
	if checkWriterCompletion(f.trade, d, cmd, &changed, nil) == nil || api.applyWriterCompletion(t.Context(), cmd, &changed) != nil {
		t.Fatal("accepted stale completion")
	}
	peer := completionSigned(t, f.seller, f.trade, cmd.OperationId)
	scope := *cmd.Scope
	scope.Actor = f.seller.actor
	cmd.Scope = &scope
	if checkWriterCompletion(f.trade, d, cmd, &peer, nil) == nil || api.applyWriterCompletion(t.Context(), cmd, &peer) != nil {
		t.Fatal("taker gained maker pairing authority")
	}
	missingGeneration := tradeSigned(f.buyer, f.trade, "complete", map[string]string{"operation": cmd.OperationId})
	f.buyer.call(t, "command", missingGeneration, 400, nil)
	if f.reader.reads != 0 || f.current().Revision != f.trade.Revision {
		t.Fatal("rejected completion read Ark or changed the trade")
	}
}
