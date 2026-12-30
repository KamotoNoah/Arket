package store

import (
	"context"
	"crypto/sha256"
	"fmt"
	"slices"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	btcwire "github.com/btcsuite/btcd/wire"
	"github.com/jackc/pgx/v5"
)

func TestDueTimeoutPagesReadSignedJSONWithoutRequiringCompactEncoding(t *testing.T) {
	s := standingTestStore(t)
	ctx := t.Context()
	prefix := fmt.Sprintf("timeout-%d-", time.Now().UnixNano())
	var ids, details, want []string
	add := func(revision string, payload string, paired, due bool) {
		trade := wire.Trade{Id: fmt.Sprintf("%s%04d", prefix, len(ids))}
		d := market.TradeDetails{FundingDeadline: time.Now().Unix() - 1, MakerBondPaired: paired,
			TakerConsent: &wire.SignedTradeCommand{Command: wire.TradeCommand{ExpectedRevision: revision, Payload: payload}}}
		if revision == "7" {
			d.OfflinePairing = &market.OfflinePairing{LimitSats: "0"}
			if paired {
				d.OfflinePairing.Operation = "paired"
			}
		}
		market.PutDetails(&trade, d)
		ids, details = append(ids, trade.Id), append(details, *trade.Details)
		if due {
			want = append(want, trade.Id)
		}
	}
	const ordinary = `{"timeoutReturn": {"signature": "saved"}}`
	for range EscrowMonitorPageSize {
		add("6", ordinary, false, false) // stale
		add("8", `{}`, false, false)
		add("8", ordinary, false, true)
	}
	add("7", `{"timeoutReturn" : {"conflictSignature" : "saved"}}`, false, true)
	add("7", `{"timeoutReturn" : {"pairedSignature" : "saved"}}`, true, true)
	add("8", `{"timeoutReturn":`, false, false)
	_, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,revision,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details)
		SELECT id,'matched',9,'buyer','maker','taker',100000,'USD',10000,$3,true,details
		FROM unnest($1::text[], $2::text[]) AS fixture(id, details)`, ids, details, market.PolicyID)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Exec(ctx, "DELETE FROM arket_v1.trades WHERE id=ANY($1::text[])", ids)
	first, err := s.DueEscrows(ctx, prefix, 0)
	if err != nil || !slices.Equal(first, want[:EscrowMonitorPageSize]) {
		t.Fatalf("first timeout page %v: %v", first, err)
	}
	second, err := s.DueEscrows(ctx, first[len(first)-1], 0)
	if err != nil || len(second) < 2 || !slices.Equal(second[:2], want[EscrowMonitorPageSize:]) {
		t.Fatalf("remaining timeout page %v: %v", second, err)
	}
}

func pairingPacket(t *testing.T, points ...btcwire.OutPoint) (string, btcwire.OutPoint) {
	t.Helper()
	tx := btcwire.NewMsgTx(3)
	for _, point := range points {
		tx.AddTxIn(btcwire.NewTxIn(&point, nil, nil))
	}
	tx.AddTxOut(btcwire.NewTxOut(5000, []byte{0x51}))
	packet, err := psbt.NewFromUnsignedTx(tx)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := packet.B64Encode()
	if err != nil {
		t.Fatal(err)
	}
	return encoded, btcwire.OutPoint{Hash: tx.TxHash()}
}

func TestOverlappingSellerReservations(t *testing.T) {
	s := standingTestStore(t)
	for _, rollback := range []bool{false, true} {
		name := "commit_lost_reply"
		if rollback {
			name = "rollback"
		}
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			prefix := fmt.Sprintf("overlap-%d-", time.Now().UnixNano())
			ids := []string{prefix + "A", prefix + "B"}
			_, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.trades
				(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture)
				SELECT id,'matched','seller','maker',100000,'USD',10000,$2,true FROM unnest($1::text[]) AS f(id)`, ids, market.PolicyID)
			check(err)
			defer s.Pool.Exec(t.Context(), "DELETE FROM arket_v1.trades WHERE id=ANY($1)", ids)
			defer s.Pool.Exec(t.Context(), "DELETE FROM arket_v1.trade_bitcoin_inputs WHERE trade_id=ANY($1)", ids)

			// Each trade has its own deposit. Both sales spend output one of
			// the first publication through the same checkpoint.
			var trades [2]wire.Trade
			var bonds, ops [2]string
			sale := btcwire.OutPoint{Hash: sha256.Sum256([]byte(ids[0])), Index: 1}
			shared, funds := pairingPacket(t, sale)
			for i, id := range ids {
				bond := btcwire.OutPoint{Hash: sha256.Sum256([]byte(id))}
				deposit, input := pairingPacket(t, bond)
				ark, op := pairingPacket(t, input, funds)
				bonds[i], ops[i] = bond.String(), op.Hash.String()
				market.PutDetails(&trades[i], market.TradeDetails{Generation: id,
					Released: &market.Submission{SignedArkTx: ark, CheckpointTxs: []string{deposit, shared}}})
			}
			begin := func() pgx.Tx {
				tx, err := s.Pool.Begin(ctx)
				check(err)
				return tx
			}
			a := begin()
			defer a.Rollback(t.Context())
			ok, err := reservePairingInputs(ctx, a, ids[0], trades[0])
			check(err)
			if !ok {
				t.Fatal("first reservation failed")
			}
			b := begin()
			pid := int32(b.Conn().PgConn().PID())
			done := make(chan struct{})
			var won bool
			var contenderErr error
			go func() {
				defer close(done)
				defer b.Rollback(t.Context())
				won, contenderErr = reservePairingInputs(ctx, b, ids[1], trades[1])
				if contenderErr == nil {
					contenderErr = b.Commit(ctx)
				}
			}()
			defer func() { cancel(); <-done }()
			// Prove contention before resolving A, without a timing assumption.
			for {
				var blocked bool
				check(a.QueryRow(ctx, "SELECT pg_backend_pid()=ANY(pg_blocking_pids($1))", pid).Scan(&blocked))
				if blocked {
					break
				}
				select {
				case <-done:
					t.Fatalf("contender escaped the sale lock: %v", contenderErr)
				case <-time.After(5 * time.Millisecond):
				}
			}
			winner := 0
			if rollback {
				check(a.Rollback(ctx))
				winner = 1
			} else {
				check(a.Commit(ctx)) // No provider reply or output observation.
			}
			<-done
			check(contenderErr)
			if won != rollback {
				t.Fatalf("contender reserved=%t after first rollback=%t", won, rollback)
			}
			var total, exact int
			check(s.Pool.QueryRow(ctx, `SELECT count(*),count(*) FILTER (
				WHERE trade_id=$2 AND generation=$2 AND operation_id=$3 AND point=ANY($4::text[]))
				FROM arket_v1.trade_bitcoin_inputs WHERE trade_id=ANY($1::text[])`, ids, ids[winner],
				ops[winner], []string{bonds[winner], sale.String()}).Scan(&total, &exact))
			if total != 2 || exact != 2 {
				t.Fatalf("partial reservation: %d rows, %d owned by winner", total, exact)
			}
			for i, id := range ids {
				tx := begin()
				ok, err := reservePairingInputs(ctx, tx, id, trades[i])
				check(tx.Rollback(ctx))
				check(err)
				if ok {
					t.Fatal("second claim succeeded for an unresolved operation")
				}
			}
			loser := 1 - winner
			manual := begin()
			defer manual.Rollback(t.Context())
			ok, err = reserveTradeInputs(ctx, manual, ids[loser], ids[loser], prefix+"manual", []string{bonds[loser], prefix + "other:0"})
			check(err)
			if !ok {
				t.Fatal("unrelated funds could not pair the losing trade's original bond")
			}
			check(manual.Commit(ctx))
		})
	}
}

func TestConflictedOfflinePairingRestoresManualFundingAndTimeout(t *testing.T) {
	t.Run("spent during funding", func(t *testing.T) { checkOfflineRetirement(t, false, false) })
	t.Run("spent separately prepared sale", func(t *testing.T) { checkOfflineRetirement(t, false, true) })
	t.Run("observed timeout after outage", func(t *testing.T) { checkOfflineRetirement(t, true, false) })
}

func checkOfflineRetirement(t *testing.T, expired, separate bool) {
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
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	bond := btcwire.OutPoint{Hash: chainhash.Hash(sha256.Sum256([]byte("deposit-" + trade.Id)))}
	sale := btcwire.OutPoint{Hash: bond.Hash, Index: 1}
	if separate {
		sale = btcwire.OutPoint{Hash: chainhash.Hash(sha256.Sum256([]byte("sale-" + trade.Id)))}
	}
	d.Locks[0].Txid = bond.Hash.String()
	d.Released = &market.Submission{}
	for _, point := range []btcwire.OutPoint{bond, sale} {
		encoded, _ := pairingPacket(t, point)
		d.Released.CheckpointTxs = append(d.Released.CheckpointTxs, encoded)
	}
	market.PutDetails(&trade, d)
	_, err := s.Pool.Exec(ctx, `UPDATE arket_v1.trades SET state='matched',revision=8,details=$2 WHERE id=$1`, trade.Id, trade.Details)
	must(err)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,state,occurred_at)
		VALUES ('trade_changed',$1,8,'taker','match','matched',now()-interval '1 minute')`, trade.Id)
	must(err)
	_, err = s.Pool.Exec(ctx, `INSERT INTO arket_v1.trade_bitcoin_inputs VALUES ($1,$3,$3,$4),($2,$3,$3,$4)`,
		bond.String(), sale.String(), trade.Id, op)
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
	_, err = writer.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,2))`, sale.String())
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
