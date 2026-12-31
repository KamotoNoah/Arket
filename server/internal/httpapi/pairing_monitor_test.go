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
	"arket/server/internal/store"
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
	indexLag  bool
	lookupErr error
	lookups   int

	submitDeadline, finalizeDeadline time.Time
}

func (p *interruptedPairing) PendingOffchainTx(ctx context.Context, operation, proof string) (string, []string, error) {
	p.lookups++
	if operation != p.operation || proof != p.approval.PendingProof {
		return "", nil, errors.New("pending lookup differed")
	}
	if !p.pending {
		return "", nil, p.lookupErr
	}
	return p.operatorReply(ctx)
}

func (p *interruptedPairing) SubmitTx(ctx context.Context, tx string, checkpoints []string) (string, string, []string, error) {
	p.submitDeadline, _ = ctx.Deadline()
	p.submits++
	if p.pending || tx != p.approval.SignedArkTx || len(checkpoints) != len(p.approval.CheckpointTxs) {
		return "", "", nil, errors.New("unexpected pairing submission")
	}
	for i, encoded := range p.approval.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil {
			return "", "", nil, err
		}
		unsigned, err := market.UnsignedCheckpoint(cp)
		if err != nil || checkpoints[i] != unsigned {
			return "", "", nil, errors.New("unexpected pairing checkpoint or early signature")
		}
	}
	p.pending = true
	if p.fail {
		return "", "", nil, errors.New("dropped pairing submission reply")
	}
	final, signed, err := p.operatorReply(ctx)
	return p.operation, final, signed, err
}

func (p *interruptedPairing) operatorReply(ctx context.Context) (string, []string, error) {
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

func (p *interruptedPairing) FinalizeTx(ctx context.Context, operation string, checkpoints []string) error {
	p.finalizeDeadline, _ = ctx.Deadline()
	p.finalizes++
	if operation != p.operation || market.VerifyFinalCheckpoints(checkpoints, p.approval.CheckpointTxs) != nil {
		return errors.New("unexpected final checkpoints")
	}
	if p.indexLag {
		p.pending = false
		return nil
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
	api.Service.approvedSpends = make(chan string, 1)
	api.Service.pairingChecks = make(chan *pairingCheck, 2)
	api.Service.watches = make(chan scriptWatch, 1)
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
		lookups := transport.lookups
		if after := api.advanceDueEscrows(ctx, ""); after != "" {
			t.Fatal("expected short monitor page")
		}
		if transport.lookups != lookups {
			t.Fatal("the sweep ran Ark recovery inline")
		}
		if work := api.Service.approvedSpends; len(work) > 0 {
			close(work)
			api.runApprovedSpends(ctx, work)
			api.Service.approvedSpends = make(chan string, 1)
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
	var cursor wire.Snapshot
	var accepted wire.Receipt
	approval := tradeSigned(maker, f.Trade, "pair_bond", p)
	maker.call(t, "command", approval, 200, &accepted)
	select {
	case id := <-api.Service.approvedSpends:
		if id != f.Trade.Id {
			t.Fatal("wrong approved pairing scheduled")
		}
	default:
		t.Fatal("the committed approval did not wake the pairing worker")
	}
	maker.call(t, "command", approval, 200, &accepted)
	if len(api.Service.approvedSpends) != 0 {
		t.Fatal("replaying the receipt scheduled another submission")
	}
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
	maker.call(t, "snapshot", map[string]bool{"listed": true}, 200, &cursor)
	lock, err := market.PairingLock(trade, signed)
	if err != nil {
		t.Fatal(err)
	}
	transport.approval, transport.operation = *signed.Released, lock.Txid
	transport.coin = types.Vtxo{Outpoint: types.Outpoint{Txid: lock.Txid}, Script: lock.Script, Amount: uint64(lock.Value)}
	authority.Identity = resumeOnlyIdentity{authority.Identity}
	tick()
	if transport.lookups != 0 {
		t.Fatal("the recovery sweep ran before the immediate worker had time to finish")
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
	// Simulate a wallet that finalized before the indexer reflected either
	// side of the spend. An acknowledged effect permits observation only.
	if _, err := db.Pool.Exec(ctx, `WITH w AS (
		INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at)
		VALUES ('finalized','device',1,now()) RETURNING key)
		INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,account_key,input_points,effect_started,effect_result)
		SELECT key,$1,'finalize','digest',$2,ARRAY[$3::text],true,$4 FROM w`,
		lock.Txid, maker.actor, d.Locks[0].Txid+":0", []byte("{}")); err != nil {
		t.Fatal(err)
	}
	tick()
	if transport.lookups != 0 || transport.submits != 0 || transport.finalizes != 0 {
		t.Fatal("repeated an acknowledged finalization while the indexer was behind")
	}
	if _, err := db.Pool.Exec(ctx, `DELETE FROM arket_v1.writer_operations WHERE key='finalized'`); err != nil {
		t.Fatal(err)
	}
	transport.lookupErr = context.DeadlineExceeded
	tick()
	if transport.lookups != 1 || transport.submits != 0 || transport.finalizes != 0 {
		t.Fatal("an interrupted lookup must not authorize a submission")
	}
	transport.lookupErr = nil
	wrong := transport.coin
	wrong.Amount++
	reader.coins = append(reader.coins, wrong)
	if api.advanceSavedPairing(ctx, trade, signed) == nil || transport.lookups != 1 {
		t.Fatal("wrong output treated as absent")
	}
	reader.coins = reader.coins[:len(reader.coins)-1]
	// The maker closed after approving but before submitting to Ark. The
	// worker and recovery monitor must finish both roles before cutoff.
	if api.now() >= signed.FundingDeadline {
		t.Fatal("expected a live funding window")
	}
	transport.fail = role == "seller"
	transport.indexLag = role == "buyer"
	started := time.Now()
	tick()
	checkDeadline := func(phase string, deadline time.Time) {
		t.Helper()
		if deadline.Before(started.Add(pairingAttemptTimeout)) || deadline.After(time.Now().Add(pairingAttemptTimeout)) {
			t.Fatalf("%s did not receive the pairing attempt budget: %v", phase, deadline)
		}
	}
	checkDeadline("submit", transport.submitDeadline)
	if transport.fail {
		if !transport.pending || transport.submits != 1 || transport.finalizes != 0 {
			t.Fatal("expected one interrupted submission before cutoff")
		}
		tick()
	} else if !transport.submitDeadline.Equal(transport.finalizeDeadline) {
		t.Fatal("the two Ark calls must share one bounded attempt")
	}
	checkDeadline("finalize", transport.finalizeDeadline)
	if transport.indexLag {
		// The provider acknowledged finalization and dropped its pending
		// result. The indexer still shows the original inputs as spendable.
		lookups := transport.lookups
		tick()
		got, terms := current()
		if got.Revision != trade.Revision || terms.MakerBondPaired || transport.lookups != lookups || transport.submits != 1 || transport.finalizes != 1 {
			t.Fatal("acknowledged recovery must wait only for observation")
		}
		if len(api.Service.pairingChecks) != 1 {
			t.Fatal("a newly acknowledged, unindexed pairing needs exactly one prompt check")
		}
		wrong := lock
		wrong.Value++
		if db.RecordFinalizedPairing(ctx, trade.Id, trade.Revision, wrong) == nil {
			t.Fatal("accepted a different output for the acknowledged transaction")
		}
	} else if len(api.Service.pairingChecks) != 0 {
		t.Fatal("an already observed pairing needs no further check")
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
	expected := "financial_uncertain"
	if transport.indexLag {
		expected = "trade_state"
	}
	if err := json.Unmarshal(executeCall(t, server, late, 409), &failure); err != nil || string(failure.Code) != expected || transport.submits != before {
		t.Fatal("a stale wallet must recover via observation", failure.Code, err)
	}
	if transport.indexLag {
		// A prompt read must finish even while another writer holds the
		// original bond lock. It cannot enter spend recovery or wait for it.
		guard, err := db.Pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer guard.Rollback(context.Background())
		if _, err = guard.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,2))`, d.Locks[0].Txid+":0"); err != nil {
			t.Fatal(err)
		}
		close(api.Service.pairingChecks)
		api.runPairingChecks(ctx, api.Service.pairingChecks)
		api.Service.pairingChecks = make(chan *pairingCheck, 1)
		select {
		case watch := <-api.Service.watches:
			if watch.operation != lock.Txid || watch.script != lock.Script || watch.pairing == nil || watch.pairing.revision != trade.Revision {
				t.Fatal("late observation must identify the exact acknowledged pairing")
			}
			api.observationHint(ctx, watch)
		default:
			t.Fatal("the still unindexed pairing needs a watch")
		}
		reader.coins = append(reader.coins, transport.coin)
		reads, lookups := reader.reads, transport.lookups
		close(api.Service.pairingChecks)
		api.runPairingChecks(ctx, api.Service.pairingChecks)
		if reader.reads != reads+1 || transport.lookups != lookups {
			t.Fatal("expected one read of the indexed output only")
		}
		if err := guard.Rollback(ctx); err != nil {
			t.Fatal(err)
		}
	}
	got, terms := current()
	if got.Revision != "7" || !market.FullySecuredMatch(got, terms) || terms.Locks[0] != lock || terms.Locks[1] != d.Locks[1] ||
		terms.PaymentReadyAt != 0 || terms.Deadline != 0 || terms.Payout != nil || terms.Released != nil || terms.PairingConsent == nil || transport.submits != 1 || transport.finalizes != 1 {
		t.Fatalf("pairing was not independently observed. revision %s finalizes %d", got.Revision, transport.finalizes)
	}
	if len(terms.PairingSignatures) != 0 {
		t.Fatal("operator evidence was persisted in the shared trade")
	}
	for actor, want := range map[string]int{maker.actor: len(signed.Released.CheckpointTxs) * 128, taker.actor: 0} {
		view, err := db.Trade(ctx, []string{actor}, trade.Id, false)
		if err != nil {
			t.Fatal(err)
		}
		private, err := market.ReadDetails(view)
		if err != nil || len(private.PairingSignatures) != want {
			t.Fatal("wrong operator evidence in participant view", len(private.PairingSignatures), want, err)
		}
	}
	var page struct{ Events []store.Event }
	maker.call(t, "changes", map[string]string{"after": cursor.Cursor}, 200, &page)
	if len(page.Events) != 1 || page.Events[0].Change.Detail == nil || page.Events[0].Change.Detail.Revision != got.Revision {
		t.Fatal("maker did not receive the coordinator's observed pairing with its live update")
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
}
