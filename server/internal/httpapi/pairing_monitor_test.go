package httpapi

import (
	"context"
	"encoding/json"
	"errors"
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

type interruptedPairing struct {
	executionTransport
	approval  market.Submission
	operation string
	operator  *market.Authority
	index     *tradeIndexer
	coin      types.Vtxo
	pending   bool
	lookups   int
}

func (p *interruptedPairing) PendingOffchainTx(ctx context.Context, operation, proof string) (string, []string, error) {
	p.lookups++
	if operation != p.operation || proof != p.approval.PendingProof {
		return "", nil, errors.New("pending lookup differed")
	}
	if !p.pending {
		return "", nil, nil
	}
	sign := p.operator.Identity.SignTransaction
	tx, err := sign(ctx, p.approval.SignedArkTx, nil)
	if err != nil {
		return "", nil, err
	}
	var checkpoints []string
	for _, encoded := range p.approval.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil {
			return "", nil, err
		}
		unsigned, err := market.UnsignedCheckpoint(cp)
		if err != nil {
			return "", nil, err
		}
		signed, err := sign(ctx, unsigned, nil)
		if err != nil {
			return "", nil, err
		}
		checkpoints = append(checkpoints, signed)
	}
	slices.Reverse(checkpoints)
	return tx, checkpoints, nil
}

func (p *interruptedPairing) FinalizeTx(_ context.Context, operation string, checkpoints []string) error {
	p.finalizes++
	if operation != p.operation || market.VerifyFinalCheckpoints(checkpoints, p.approval.CheckpointTxs) != nil {
		return errors.New("unexpected final checkpoints")
	}
	p.index.coins = append(p.index.coins, p.coin)
	return errors.New("dropped finalization reply")
}

func TestUnattendedPairing(t *testing.T) {
	for _, role := range []string{"seller", "buyer"} {
		t.Run(role, func(t *testing.T) { testUnattendedPairing(t, role) })
	}
}

func testUnattendedPairing(t *testing.T, role string) {
	ctx := t.Context()
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	operator, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(ctx, `
	import {unhex} from "./web/src/protocol.ts";
	import {tradeCryptoFixture} from "./web/test/trade-fixture.ts";
	import {sellerPairingFixture} from "./web/test/seller-pairing-fixture.ts";
	import {settlementPlan} from "./web/src/trade/model.ts";
	import {signPayout} from "./web/src/wallet/trade.ts";
	const [role,authority,provider]=process.argv.slice(1), operator={async xOnlyPublicKey(){return unhex(provider)}};
	const f=role==="seller"?await sellerPairingFixture(authority,undefined,operator):await tradeCryptoFixture("buyer",authority,undefined,undefined,false,operator);
	try{
		f.trade.state="matched";
		const payout=f.payout??await signPayout(f.wallet,f.buyer,f.buyerMember,settlementPlan(f.trade,{outcome:"pairing"}));
		process.stdout.write(JSON.stringify({trade:f.trade,coins:f.coins,payout,operation:f.operation,checkpoint:f.checkpointTapscript}));
	}finally{f.close()}`, role, authority.PublicKey, operator.PublicKey)
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("wallet fixture: %v %s", err, raw)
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
	transport := &interruptedPairing{operator: operator, index: reader}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, TradeAuthority: authority, Ark: &ark.Observer{Indexer: reader}, Offchain: transport, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
	server := httptest.NewServer(api.testHandler(nil))
	defer server.Close()
	maker, taker := newBrowser(t, server), newBrowser(t, server)
	f.Trade.Maker, f.Trade.Taker = maker.actor, &taker.actor
	d.Maker.Actor, d.Taker.Actor = maker.actor, taker.actor
	d.PaymentReadyAt, d.Deadline = 0, 0
	proof, err := authority.SignMatch(ctx, f.Trade.Id, d)
	if err != nil {
		t.Fatal(err)
	}
	d.MatchProof = &proof
	market.PutDetails(&f.Trade, d)
	_, err = db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,revision,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window) VALUES ($1,5,'matched',$2,$3,$4,100000,'USD',10000,$5,true,$6,100000,100000,10000,$7)`, f.Trade.Id, role, maker.actor, taker.actor, market.PolicyID, f.Trade.Details, *f.Trade.TradeWindow)
	if err != nil {
		t.Fatal(err)
	}
	for _, lock := range append(f.Coins, d.Locks...) {
		reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: lock.Txid, VOut: lock.Vout}, Script: lock.Script, Amount: uint64(lock.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)})
	}
	tick := func() {
		t.Helper()
		if after := api.advanceDueEscrows(ctx, ""); after != "" {
			t.Fatal("expected short monitor page")
		}
	}
	tick()
	if transport.lookups != 0 || reader.reads != 0 {
		t.Fatal("the monitor attempted to fund an unapproved sale")
	}
	p := market.TradePayload{Generation: d.Generation, Locks: d.Locks[:1], Payout: &f.Payout}
	if role == "seller" {
		p.SecurePrincipal = f.Trade.PrincipalSats
		receipt := tradeSigned(maker, f.Trade, "pair_bond", map[string]any{"generation": d.Generation, "locks": p.Locks, "operation": f.Operation, "securePrincipal": p.SecurePrincipal})
		receipt.Recovery = nil
		p.PairingConsent = &receipt
	}
	var accepted wire.Receipt
	maker.call(t, "command", tradeSigned(maker, f.Trade, "pair_bond", p), 200, &accepted)
	current := func() (wire.Trade, market.TradeDetails) {
		t.Helper()
		trade, err := db.PublicTrade(ctx, f.Trade.Id)
		if err != nil {
			t.Fatal(err)
		}
		terms, err := market.ReadDetails(trade)
		if err != nil {
			t.Fatal(err)
		}
		return trade, terms
	}
	trade, signed := current()
	lock, err := market.PairingLock(trade, signed)
	if err != nil {
		t.Fatal(err)
	}
	transport.approval, transport.operation = *signed.Released, lock.Txid
	transport.coin = types.Vtxo{Outpoint: types.Outpoint{Txid: lock.Txid}, Script: lock.Script, Amount: uint64(lock.Value)}
	authority.Identity = resumeOnlyIdentity{authority.Identity}
	tick()
	if transport.lookups != 0 {
		t.Fatal("did not give the wallet time to finish")
	}
	if _, err = db.Pool.Exec(ctx, `UPDATE arket_v1.events SET occurred_at=now()-interval '1 minute' WHERE trade_id=$1 AND action='pair_bond'`, trade.Id); err != nil {
		t.Fatal(err)
	}
	bad := signed
	bad.PairingConsent = nil
	if api.advanceSavedPairing(ctx, trade, bad) == nil {
		t.Fatal("accepted missing consent")
	}
	changed := *signed.PairingConsent
	changed.Signature = "invalid"
	bad.PairingConsent = &changed
	if api.advanceSavedPairing(ctx, trade, bad) == nil {
		t.Fatal("accepted changed consent")
	}
	bad = signed
	bad.Released = &f.Payout
	if api.advanceSavedPairing(ctx, trade, bad) == nil {
		t.Fatal("accepted a spend missing the coordinator's co-signature")
	}
	guard, err := db.Pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer guard.Rollback(context.Background())
	if _, err = guard.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,2))`, d.Locks[0].Txid+":0"); err != nil {
		t.Fatal(err)
	}
	tick()
	if transport.lookups != 0 {
		t.Fatal("the monitor competed with a wallet writer")
	}
	if err = guard.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	tick()
	if transport.lookups != 1 || transport.submits != 0 || transport.finalizes != 0 {
		t.Fatalf("expected pending lookup only, got %+v", transport.lookups)
	}
	wrong := transport.coin
	wrong.Amount++
	reader.coins = append(reader.coins, wrong)
	if api.advanceSavedPairing(ctx, trade, signed) == nil || transport.lookups != 1 {
		t.Fatal("wrong output treated as absent")
	}
	reader.coins = reader.coins[:len(reader.coins)-1]
	if role == "buyer" {
		api.FixtureOnlyClockOffset = signed.DirectFunding.FundingWindow + 5
		transport.fail = true
		tick()
		if transport.submits != 1 || transport.finalizes != 0 {
			t.Fatal("cutoff did not attempt the admitted transaction")
		}
	}
	transport.pending = true
	tick()
	got, terms := current()
	if got.Revision != "7" || !market.FullySecuredMatch(got, terms) || terms.Locks[0] != lock || terms.Locks[1] != d.Locks[1] ||
		terms.PaymentReadyAt != 0 || terms.Deadline != 0 || terms.Payout != nil || terms.Released != nil || terms.PairingConsent == nil || transport.finalizes != 1 {
		t.Fatalf("lost finalization reply was not independently observed. revision %s finalizes %d", got.Revision, transport.finalizes)
	}
	reads := reader.reads
	tick()
	if err := api.advanceSavedPairing(ctx, trade, signed); err != nil || reader.reads != reads || transport.finalizes != 1 {
		t.Fatal("stale monitor repeated pairing", err)
	}
	var events int
	if err = db.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.events WHERE trade_id=$1 AND action='complete' AND state='matched' AND actor=$2 AND command_id IS NULL AND audience @> ARRAY[$3::text]`, trade.Id, maker.actor, taker.actor).Scan(&events); err != nil || events != 1 {
		t.Fatal("expected exactly one private maker-funded notification", events, err)
	}
	// A wallet that was asleep during recovery can still have a stale
	// dispatch in its journal. The writer must ask it to observe the spend.
	device := newWriter(t, maker.key)
	device.scope = scopedCommand(wire.WriterCommand{Key: maker.actor}, trade.Id).Scope
	device.scope.Generation, device.authority = d.Generation, authority.PublicKey
	requireWriter(t, server, device.sign("claim", "0", "", "", ""), 200)
	submit := writerSubmission{SignedArkTx: signed.Released.SignedArkTx}
	for _, raw := range signed.Released.CheckpointTxs {
		cp, err := market.ParsePSBT(raw)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := market.UnsignedCheckpoint(cp)
		if err != nil {
			t.Fatal(err)
		}
		submit.CheckpointTxs = append(submit.CheckpointTxs, encoded)
	}
	body, err := json.Marshal(submit)
	if err != nil {
		t.Fatal(err)
	}
	before := transport.submits
	late := executionCommand(device, "1", lock.Txid, "submit", string(body))
	var failure wire.Failure
	if err := json.Unmarshal(executeCall(t, server, late, 409), &failure); err != nil || failure.Code != "financial_uncertain" || transport.submits != before {
		t.Fatal("a stale wallet must recover via observation", failure.Code, err)
	}
}
