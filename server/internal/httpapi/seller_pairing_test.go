package httpapi

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
)

// Exercise the real wallet's mixed-key SDK signatures through admission,
// persistence, peer projection, exact replay and independent observation.
func TestSellerPairing(t *testing.T) {
	t.Run("observed", func(t *testing.T) { testSellerPairing(t, false) })
	t.Run("wallet input spent elsewhere", func(t *testing.T) { testSellerPairing(t, true) })
}

func testSellerPairing(t *testing.T, conflict bool) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(t.Context(), `
 import {sellerPairingFixture} from './web/test/seller-pairing-fixture.ts';
 const f=await sellerPairingFixture(process.argv[1]);
 try{process.stdout.write(JSON.stringify({trade:f.trade,coins:f.coins,payout:f.payout,operation:f.operation,checkpoint:f.checkpointTapscript}));}finally{f.close()}`, authority.PublicKey)
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("wallet bundle: %v %s", err, raw)
	}
	var f struct {
		Trade                 wire.Trade
		Coins                 []market.Lock
		Payout                market.Submission
		Operation, Checkpoint string
	}
	if err = json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	d, err := market.ReadDetails(f.Trade)
	if err != nil {
		t.Fatal(err)
	}
	authority.CheckpointScript = f.Checkpoint
	reader := &tradeIndexer{filterPoints: true}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, TradeAuthority: authority, Ark: &ark.Observer{Indexer: reader}, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
	server := httptest.NewServer(api.testHandler(nil))
	defer server.Close()
	maker, taker := newBrowser(t, server), newBrowser(t, server)
	f.Trade.Maker = maker.actor
	f.Trade.Taker = &taker.actor
	d.Maker.Actor = maker.actor
	d.Taker.Actor = taker.actor
	proof, err := authority.SignMatch(t.Context(), f.Trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	market.PutDetails(&f.Trade, d)
	_, err = db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.trades(id,revision,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window) VALUES ($1,5,'matched','seller',$2,$3,100000,'USD',10000,$4,true,$5,100000,100000,10000,$6)`, f.Trade.Id, maker.actor, taker.actor, market.PolicyID, f.Trade.Details, *f.Trade.TradeWindow)
	if err != nil {
		t.Fatal(err)
	}
	for _, lock := range append(f.Coins, d.Locks...) {
		reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: lock.Txid, VOut: lock.Vout}, Script: lock.Script, Amount: uint64(lock.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)})
	}
	source := d
	source.Locks = d.Locks[:1]
	source.Outcome = "pairing"
	receipt := tradeSigned(maker, f.Trade, "pair_bond", map[string]any{"generation": d.Generation, "locks": source.Locks, "operation": f.Operation, "securePrincipal": f.Trade.PrincipalSats})
	receipt.Recovery = nil
	p := market.TradePayload{Generation: d.Generation, Locks: source.Locks, SecurePrincipal: f.Trade.PrincipalSats, PairingConsent: &receipt, Payout: &f.Payout}
	if _, err := authority.SellerPairing(f.Trade, source, p); err != nil {
		t.Fatal(err)
	}
	wrong := p
	wrong.SecurePrincipal = "99999"
	maker.call(t, "command", tradeSigned(maker, f.Trade, "pair_bond", wrong), 409, nil)
	wrong = p
	partial := f.Payout
	partial.CheckpointTxs = partial.CheckpointTxs[:1]
	wrong.Payout = &partial
	maker.call(t, "command", tradeSigned(maker, f.Trade, "pair_bond", wrong), 409, nil)
	// A definitive pre-dispatch refusal must survive a provider refresh.
	missing := reader.coins[0]
	reader.coins = reader.coins[1:]
	refused := tradeSigned(maker, f.Trade, "pair_bond", p)
	var reason wire.Failure
	maker.call(t, "command", refused, 409, &reason)
	if reason.Code != "pairing_inputs" {
		t.Fatalf("missing input was not definitively refused: %s", reason.Code)
	}
	reader.coins = append(reader.coins, missing)
	maker.call(t, "command", refused, 409, nil)
	if !conflict {
		checkpoint, err := market.ParsePSBT(f.Payout.CheckpointTxs[1])
		if err != nil {
			t.Fatal(err)
		}
		release := holdTradeInput(t, db, f.Trade.Id, checkpoint.UnsignedTx.TxIn[0].PreviousOutPoint.String())
		blocked := tradeSigned(maker, f.Trade, "pair_bond", p)
		// A conflicting reservation must be refused without calling the signer.
		original := authority.Identity
		authority.Identity = resumeOnlyIdentity{original}
		first := maker.call(t, "command", blocked, 409, &reason)
		authority.Identity = original
		release()
		if reason.Code != "financial_inputs_reserved" {
			t.Fatal("expected a definitive input conflict", reason.Code)
		}
		for _, route := range []string{"receipt", "command"} {
			if replay := maker.call(t, route, blocked, 409, nil); string(replay) != string(first) {
				t.Fatal("clearing the conflict changed the pairing refusal", route)
			}
		}
	}
	var accepted wire.Receipt
	command := tradeSigned(maker, f.Trade, "pair_bond", p)
	if !conflict {
		restore := failTradeInputWrites(t, db)
		maker.call(t, "command", command, 503, &reason)
		restore()
		if reason.Code != "unavailable" {
			t.Fatal("reservation storage failure was misclassified", reason.Code)
		}
		maker.call(t, "receipt", command, 404, &reason)
		if reason.Code != "receipt_pending" {
			t.Fatal("failed reservation recorded a command result", reason.Code)
		}
	}
	maker.call(t, "command", command, 200, &accepted)
	maker.call(t, "command", command, 200, &accepted)
	signed, err := market.ReadDetails(accepted.Trade)
	if err != nil || signed.Released == nil || signed.MakerBondPaired || signed.Outcome != "pairing" {
		t.Fatal("missing seller execution material", err)
	}
	for _, encoded := range append([]string{signed.Released.SignedArkTx}, signed.Released.CheckpointTxs...) {
		tx, err := market.ParsePSBT(encoded)
		if err != nil || market.VerifySignatures(tx, d.Operator) != nil || market.VerifySignatures(tx) == nil {
			t.Fatal("expected every signature except the provider's")
		}
	}
	peer, err := db.Trade(context.Background(), []string{taker.actor}, f.Trade.Id, false)
	if err != nil {
		t.Fatal(err)
	}
	hidden, err := market.ReadDetails(peer)
	if err != nil || hidden.Released != nil || hidden.PairingConsent == nil || hidden.PairingConsent.Signature != receipt.Signature {
		t.Fatal("peer received private wallet material or lost the receipt")
	}
	complete := tradeSigned(taker, peer, "complete", market.TradePayload{Operation: f.Operation})
	taker.call(t, "command", complete, 409, nil)
	if conflict {
		// Move the fixture past the signed funding deadline without sleeping.
		signed.FundingDeadline = time.Now().Unix() - 1
		signed.MatchedAt = signed.FundingDeadline - signed.DirectFunding.FundingWindow
		signed.MatchProof = nil
		take := tradeSigned(taker, f.Trade, "match", market.TradePayload{})
		signed.TakerConsent = &take
		proof, err := authority.SignMatch(t.Context(), f.Trade.Id, signed)
		if err != nil {
			t.Fatal(err)
		}
		signed.MatchProof = &proof
		market.PutDetails(&accepted.Trade, signed)
		if _, err = db.Pool.Exec(t.Context(), `UPDATE arket_v1.trades SET details=$1 WHERE id=$2`, accepted.Trade.Details, f.Trade.Id); err != nil {
			t.Fatal(err)
		}

		transport := &pendingExecutionTransport{}
		transport.fail = true
		api.Offchain = transport
		wait := func() {
			t.Helper()
			taker.call(t, "command", complete, 409, &reason)
			if reason.Code != "pairing_unobserved" {
				t.Fatal(reason.Code)
			}
			maker.call(t, "receipt", command, 200, nil)
		}
		wait()
		wallet := &reader.coins[0]
		wallet.Spent, wallet.SpentBy = true, d.Locks[1].Txid
		wait()
		wallet.ArkTxid = f.Operation
		wait()
		wallet.ArkTxid = d.Locks[1].Txid // The other payment is not independently observed.
		wait()
		wallet.ArkTxid, wallet.SettledBy = "", d.Locks[1].Txid
		transport.final = "still pending"
		wait()
		transport.final = ""
		wallet.Amount++
		wait()
		wallet.Amount--
		transport.err = context.DeadlineExceeded
		wait()
		transport.err = nil
		writerKey := market.TradeWriterKey(maker.actor, peer.Id, d.Generation)
		otherKey := market.TradeWriterKey(maker.actor, peer.Id, "different-generation")
		for _, key := range []string{writerKey, otherKey} {
			if _, err := db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at)
				VALUES($1,'device',1,now())`, key); err != nil {
				t.Fatal(err)
			}
			if _, err := db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.writer_operations(key,account_key,operation_id,phase,digest,effect_started,effect_result,input_points)
				VALUES($1,$2,$3,'submit','digest',true,$4, ARRAY(SELECT point FROM arket_v1.trade_bitcoin_inputs WHERE operation_id=$3))`, key, maker.actor, f.Operation, []byte("provider reply")); err != nil {
				t.Fatal(err)
			}
		}
		wait()
		if _, err := db.Pool.Exec(t.Context(), `UPDATE arket_v1.writer_operations SET effect_result=NULL WHERE key=$1`, writerKey); err != nil {
			t.Fatal(err)
		}
		guard, err := db.Pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer guard.Rollback(context.Background())
		if _, err = guard.Exec(t.Context(), `SELECT pg_advisory_xact_lock(hashtextextended($1,1))`, writerKey); err != nil {
			t.Fatal(err)
		}
		wait()
		if err = guard.Rollback(t.Context()); err != nil {
			t.Fatal(err)
		}
		var reopened wire.Receipt
		taker.call(t, "command", complete, 200, &reopened)
		taker.call(t, "command", complete, 200, &reopened)
		restored, err := market.ReadDetails(reopened.Trade)
		if err != nil || !market.CanCloseMakerTimeout(reopened.Trade, restored, taker.actor, time.Now().Unix()) || restored.PairingConsent != nil || !slices.Equal(restored.Locks, d.Locks) {
			t.Fatal("conflicted sale did not restore the exact original timeout option", err)
		}
		for _, route := range []string{"receipt", "command"} {
			maker.call(t, route, command, 409, &reason)
			if reason.Code != "pairing_inputs" {
				t.Fatal("maker replay did not return the definitive refusal", reason.Code)
			}
		}
		var reserved int
		for _, key := range []string{writerKey, otherKey} {
			var completed bool
			if err := db.Pool.QueryRow(t.Context(), `SELECT completed FROM arket_v1.writer_operations WHERE key=$1 AND phase='submit'`, key).Scan(&completed); err != nil || completed != (key == writerKey) {
				t.Fatal("wrong writer retired", err)
			}
		}
		stale := wire.WriterCommand{Key: maker.actor, OperationId: f.Operation, Action: "dispatch", Phase: "submit", Scope: &struct {
			Actor      string `json:"actor"`
			Generation string `json:"generation"`
			TradeId    string `json:"trade_id"`
		}{maker.actor, d.Generation, peer.Id}}
		result, found, err := db.WriterResult(t.Context(), stale)
		if err != nil || !found || result.Status != 409 || json.Unmarshal(result.Body, &reason) != nil || reason.Code != "pairing_inputs" {
			t.Fatal("retired sale lost its exact dispatch refusal", err)
		}
		checkpoint, err := market.ParsePSBT(f.Payout.CheckpointTxs[0])
		if err != nil {
			t.Fatal(err)
		}
		point := checkpoint.UnsignedTx.TxIn[0].PreviousOutPoint.String()
		if late, err := db.ExecuteWriter(t.Context(), stale, fixtureDispatch(stale), nil, nil, point); err != nil || late.Status != 409 {
			t.Fatal("delayed writer re-armed retired sale", err, late.Status)
		}
		if err := db.Pool.QueryRow(t.Context(), `SELECT count(*) FROM arket_v1.trade_bitcoin_inputs WHERE operation_id=$1`, f.Operation).Scan(&reserved); err != nil || reserved != 0 {
			t.Fatal("unused inputs remained reserved", reserved, err)
		}
		return
	}
	reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: f.Operation}, Script: d.Locks[1].Script, Amount: 105000, ExpiresAt: time.Now().Add(20 * 24 * time.Hour)})
	var settled wire.Receipt
	taker.call(t, "command", complete, 200, &settled)
	paired, err := market.ReadDetails(settled.Trade)
	if err != nil || !market.FullySecuredMatch(settled.Trade, paired) || paired.Locks[0].Value != 105000 || paired.Locks[1] != d.Locks[1] || paired.Released != nil || paired.Locks[0].Txid != f.Operation {
		t.Fatalf("incomplete paired escrow: %v %+v", err, paired.Locks)
	}
}
