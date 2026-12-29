package store

import (
	"context"
	"slices"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestConflictedOfflinePairingRestoresManualFundingAndTimeout(t *testing.T) {
	t.Run("spent during funding", func(t *testing.T) { checkOfflineRetirement(t, false) })
	t.Run("observed timeout after outage", func(t *testing.T) { checkOfflineRetirement(t, true) })
}

func checkOfflineRetirement(t *testing.T, expired bool) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	s, trade, d, op := automaticReturnFixture(t, ctx)
	trade.State, trade.Revision = "matched", "8"
	d.EarlyCancellation, d.Outcome, d.Generation = nil, "pairing", trade.Id
	d.OfflinePairing = &market.OfflinePairing{Operation: op, LimitSats: "110000"}
	d.FundingDeadline = time.Now().Unix() + 600
	var closed OfflinePairingClosed
	if expired {
		d.FundingDeadline -= 601
		closed.TimeoutSpend = d.Locks[1].Txid
	}
	d.DirectFunding.FundingWindow = market.DefaultFundingWindow
	d.LatestMatchAt = d.FundingDeadline - d.DirectFunding.FundingWindow
	d.TakerConsent = &wire.SignedTradeCommand{Command: wire.TradeCommand{ExpectedRevision: "7",
		Payload: `{"timeoutReturn":{"conflictSignature":"saved"}}`}}
	d.PairingConsent = &wire.SignedTradeCommand{Signature: "permission"}
	d.Released = &market.Submission{CheckpointTxs: []string{"deposit", "sale"}}
	d.Locks[0].Txid = trade.Id
	market.PutDetails(&trade, d)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	_, err := s.Pool.Exec(ctx, `UPDATE arket_v1.trades SET state='matched',revision=8,details=$2 WHERE id=$1`, trade.Id, trade.Details)
	must(err)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,occurred_at)
		VALUES ('trade_changed',$1,8,'taker','match','matched',now()-interval '1 minute')`, trade.Id)
	must(err)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.trade_bitcoin_inputs VALUES ($1,$3,$3,$4),($2,$3,$3,$4)`,
		trade.Id+":0", trade.Id+":1", trade.Id, op)
	must(err)
	// A restart must recover a match-based approval as well as the separately
	// signed timeout after its failure, even if neither wallet is available.
	due := func() {
		t.Helper()
		ids, err := s.DueEscrows(ctx, trade.Id[:len(trade.Id)-1], 0)
		must(err)
		if !slices.Contains(ids, trade.Id) {
			t.Fatal("trade missing from escrow monitor")
		}
	}
	due()
	resume := func() {
		t.Helper()
		seen, err := s.ResumePairing(ctx, trade, d, market.Lock{Txid: op}, true,
			func(bool, func([]byte) error) (bool, bool, error) { return false, false, closed })
		must(err)
		if seen {
			t.Fatal("conflicting spend treated as pairing")
		}
	}
	writer, err := s.Pool.Begin(ctx)
	must(err)
	defer writer.Rollback(ctx)
	_, err = writer.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,2))`, trade.Id+":1")
	must(err)
	resume()
	before, err := s.PublicTrade(ctx, trade.Id)
	must(err)
	if before.Revision != "8" {
		t.Fatal("retired while a seller writer held the sale input")
	}
	must(writer.Rollback(ctx))
	resume()
	resume() // stale recovery must not advance a second time
	current, err := s.PublicTrade(ctx, trade.Id)
	must(err)
	after, err := market.ReadDetails(current)
	must(err)
	if current.Revision != "9" || current.State != "matched" || after.Outcome != "" || after.MakerBondPaired ||
		after.Released != nil || after.PairingConsent != nil || !slices.Equal(d.Locks, after.Locks) ||
		after.OfflinePairing == nil || after.OfflinePairing.LimitSats != d.OfflinePairing.LimitSats || after.OfflinePaired() {
		t.Fatal("lost the original unpaired sale or its manual funding option")
	}
	var retired, reserved bool
	must(s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND status=409),
		EXISTS (SELECT FROM arket_v1.trade_bitcoin_inputs WHERE operation_id=$3)`,
		escrowReservationOwner, retiredOperation(op), op).Scan(&retired, &reserved))
	if !retired || reserved {
		t.Fatal("failed to fence the old operation or release its exact reservations")
	}
	if expired {
		checkPrivateTradeAlerts(t, s, trade.Id, "review", "")
	} else {
		checkPrivateTradeAlerts(t, s, trade.Id, "fund_manually", "maker")
	}
	after.FundingDeadline = time.Now().Unix() - 1
	market.PutDetails(&current, after)
	_, err = s.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, trade.Id, current.Details)
	must(err)
	page, err := s.TradeUpdates(ctx, trade.Id+"maker", 0, []string{trade.Id})
	must(err)
	if len(page.Updates) != 1 || page.Updates[0].Action != "review" {
		t.Fatal("asked the seller to fund after cutoff")
	}
	due()
}
