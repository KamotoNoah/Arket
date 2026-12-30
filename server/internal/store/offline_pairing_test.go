package store

import (
	"bytes"
	"encoding/json"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

// The market tests cover the signatures. Exercise the private registration,
// exact replay and winning match against a single locked offer here.
func TestSaleActivationIsPrivateAndOneTime(t *testing.T) {
	ctx := t.Context()
	s, trade, d, saleID := automaticReturnFixture(t, ctx)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	trade.State, trade.Taker = "listed", nil
	d.Outcome, d.Generation, d.EarlyCancellation, d.Taker = "", trade.Id, nil, nil
	d.PublicUntil, d.LatestMatchAt = time.Now().Unix()+600, time.Now().Unix()+900
	d.OfflinePairing = &market.OfflinePairing{LimitSats: "110000"}
	d.Locks = []market.Lock{{Role: "maker_bond", Txid: d.Locks[1].Txid}}
	market.PutDetails(&trade, d)
	tx, err := s.Pool.Begin(ctx)
	check(err)
	defer tx.Rollback(ctx)
	check(reserveOfflinePairing(ctx, tx, trade, &WriterPreparation{Command: wire.WriterCommand{OperationId: d.Locks[0].Txid}}))
	_, err = tx.Exec(ctx, `UPDATE arket_v1.trades SET state='listed',taker=NULL,details=$2 WHERE id=$1`, trade.Id, trade.Details)
	check(err)
	check(tx.Commit(ctx))

	listed, pending, err := s.MatchOffer(ctx, trade.Id)
	check(err)
	if !pending.Pending || pending.Txid != "" {
		t.Fatal("dormant listing has an approved sale")
	}
	claim := func(source market.SaleSource, commit bool) (*market.OfflineGrant, error) {
		t.Helper()
		tx, err := s.Pool.Begin(ctx)
		check(err)
		defer tx.Rollback(ctx)
		grant, err := claimOfflinePairing(ctx, tx, listed, d, source)
		if commit && err == nil {
			check(tx.Commit(ctx))
		}
		return grant, err
	}
	if grant, err := claim(pending, false); grant != nil || err != nil {
		t.Fatalf("a dormant sale must still allow a manual match: %v", err)
	}

	grant := market.OfflineGrant{SalePublication: []byte("separate parent"), PendingProof: "private lookup",
		Consent: wire.SignedTradeCommand{Command: wire.TradeCommand{Payload: `{"saleTxid":"` + saleID + `"}`}}}
	payload, err := json.Marshal(map[string]any{"generation": d.Generation, "locks": d.Locks, "offlineGrant": grant})
	check(err)
	cmd := wire.TradeCommand{Actor: listed.Maker, TradeId: listed.Id, ExpectedRevision: listed.Revision,
		Action: "activate_sale", CommandId: trade.Id + "-activate", Payload: string(payload)}
	apply := func(command wire.TradeCommand, code string) Result {
		t.Helper()
		r, err := s.ApplyTrade(ctx, command, listed, nil, time.Time{}, nil)
		check(err)
		if code == "" {
			if r.Status != 200 {
				t.Fatalf("activation failed: %s", r.Body)
			}
		} else {
			var failure wire.Failure
			check(json.Unmarshal(r.Body, &failure))
			if r.Status != 409 || failure.Code != code {
				t.Fatalf("expected %s, got %s", code, r.Body)
			}
		}
		return r
	}
	receipt := apply(cmd, "")
	if bytes.Contains(receipt.Body, []byte(saleID)) || bytes.Contains(receipt.Body, []byte(grant.PendingProof)) {
		t.Fatal("private approval leaked into the receipt")
	}
	conflict := cmd
	conflict.Payload += " "
	apply(conflict, "command_reused")
	conflict.CommandId += "-replacement"
	apply(conflict, "sale_already_approved")
	got, active, err := s.MatchOffer(ctx, trade.Id)
	check(err)
	if got.Revision != listed.Revision || *got.Details != *listed.Details || active.Pending || active.Txid != saleID {
		t.Fatal("activation changed the listing or failed to bind the exact sale")
	}
	var published bool
	check(s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM arket_v1.events WHERE trade_id=$1)
		OR EXISTS (SELECT FROM arket_v1.standing_window_trades WHERE trade_id=$1)`, trade.Id).Scan(&published))
	if published {
		t.Fatal("private approval published a change or opened standing")
	}
	if _, err := claim(pending, false); err != ErrSaleActivated {
		t.Fatalf("match missed activation during observation: %v", err)
	}
	if _, err := claim(market.SaleSource{}, false); err == nil {
		t.Fatal("accepted a snapshot of the publication change for a separate sale")
	}
	claimed, err := claim(active, true)
	check(err)
	if claimed == nil || claimed.PendingProof != grant.PendingProof {
		t.Fatal("winning take lost its exact authorization")
	}
	if replay := apply(cmd, ""); !bytes.Equal(receipt.Body, replay.Body) {
		t.Fatal("command retry lost its receipt after the grant was consumed")
	}
	if _, err := claim(active, false); err == nil {
		t.Fatal("receipt replay recreated a consumed grant")
	}
}
