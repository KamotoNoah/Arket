package httpapi

import (
	"arket/server/internal/bitcoin"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type delayedChainReader struct{}

func (delayedChainReader) Transaction(ctx context.Context, id string) (bitcoin.TransactionObservation, error) {
	if id == "absent" {
		return bitcoin.TransactionObservation{}, bitcoin.ErrAbsent
	}
	select {
	case <-ctx.Done():
		return bitcoin.TransactionObservation{}, ctx.Err()
	case <-time.After(time.Second):
		return bitcoin.TransactionObservation{Raw: id, Confirmed: true, Height: 1, BlockHash: strings.Repeat("a", 64)}, nil
	}
}

func TestConfirmedTransactionsBoundConcurrencyAndCancelSiblings(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		api := API{Bitcoin: delayedChainReader{}}
		ids := []string{"00", "01", "02", "03", "04", "05", "06", "07", "08"}
		begin := time.Now()
		result, err := api.confirmedTransactions(t.Context(), ids)
		if err != nil || len(result) != len(ids) || time.Since(begin) != 3*time.Second {
			t.Fatalf("expected three batches, got %v, %v", time.Since(begin), err)
		}
		for i, value := range result {
			if value.Raw != ids[i] {
				t.Fatal("changed observation order")
			}
		}
		ids[1] = "absent"
		begin = time.Now()
		result, err = api.confirmedTransactions(t.Context(), ids)
		if err == nil || result != nil || time.Since(begin) != 0 {
			t.Fatal("retained partial confirmations or waited for unrelated reads")
		}
	})
}

type disputeBitcoinReader struct {
	values         map[string]bitcoin.TransactionObservation
	reads          atomic.Int32
	offline        bool
	submissions    int
	maturityChecks int
}

func (r *disputeBitcoinReader) Transaction(_ context.Context, id string) (bitcoin.TransactionObservation, error) {
	r.reads.Add(1)
	if r.offline {
		return bitcoin.TransactionObservation{}, errors.New("fixture outage")
	}
	value, ok := r.values[id]
	if !ok {
		return value, bitcoin.ErrAbsent
	}
	return value, nil
}

func TestBitcoinDisputeExactAuthorityReceiptAndIndependentCompletion(t *testing.T) {
	db, _ := setup(t)
	// Only ephemeral fixture keys/material travel through this private pipe.
	// The real TS command/encrypted recovery goes through Go's normal admission.
	command := walletfixture.Command(t.Context(), `
 import 'fake-indexeddb/auto';
 import {bitcoinDisputeFixture} from './web/test/bitcoin-dispute-fixture.ts';
 import {bitcoinDisputeTemplate} from './web/src/wallet/bitcoin-dispute.ts';
 import {escrowKey,signTrade} from './web/src/wallet/keys.ts';
 import {SingleKey,Transaction} from '@arkade-os/sdk';
 import {psbtString} from './web/src/wallet/psbt.ts';
 import {tradeCommandBytes} from './web/src/trade/model.ts';
 import {queueRecovery} from './web/src/wallet/recovery-store.ts';
 import {coordinatorRecovery} from './web/src/wallet/coordinator-recovery.ts';
 import {hex,NETWORK,COORDINATOR} from './web/src/protocol.ts';
 import {sha256} from '@noble/hashes/sha2.js';
 const arbiterSecret=crypto.getRandomValues(new Uint8Array(32));
 const f=await bitcoinDisputeFixture("buyer","buyer",undefined,0,arbiterSecret);
 try{
 f.data.bitcoinRecoveryRuling=f.data.ruling.command.command_id; f.trade.details=JSON.stringify(f.data);
 const secret=escrowKey(f.buyer,f.trade.id,f.data.generation);
 const parent=await SingleKey.fromPrivateKey(secret).sign(bitcoinDisputeTemplate(f.trade));secret.fill(0);
 const proposal={generation:f.data.generation,ruling:f.value.ruling,parent:psbtString(parent),child:f.value.child,feeSats:f.value.feeSats,feeRate:1,feeAddress:f.value.feeAddress,feeRoots:f.value.feeRoots,ancestors:{feeSats:0,children:[],budget:{id:'01'.repeat(32),limit:100000}}};
 const command={command_id:crypto.randomUUID(),actor:f.buyerMember.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,action:'bitcoin',payload:JSON.stringify({bitcoin:proposal}),network:NETWORK,coordinator:COORDINATOR};
 const signed={command,signature:signTrade(tradeCommandBytes(command),f.buyer,f.trade.id)};
 const weak=Transaction.fromRaw(f.child.unsignedTx);
 weak.updateInput(0,{witnessUtxo:f.parent.getOutput(f.parent.outputsLength-1)});
 weak.updateInput(1,{witnessUtxo:f.coin.getOutput(0),tapInternalKey:await f.buyer.bitcoin.xOnlyPublicKey(),sighashType:0x81});
 weak.updateOutput(0,{amount:weak.getOutput(0).amount-10n});
 const weakSigned=await f.buyer.bitcoin.sign(weak);weakSigned.finalizeIdx(1);
 const saved=await queueRecovery(f.buyer.accountID,f.buyer.recovery,'command:'+command.command_id,{protocol:'arket.market.v1',kind:'trade-command',member:f.buyerMember,signed});
 signed.recovery=coordinatorRecovery(f.buyer,f.data.arbiter,{trade_id:f.trade.id,generation:f.data.generation,operation_id:command.command_id,phase:'bitcoin',request_digest:hex(sha256(tradeCommandBytes(command)))},saved);
 const finish={...command,command_id:crypto.randomUUID(),expected_revision:String(Number(f.trade.revision)+1),action:'handoff_bitcoin',payload:JSON.stringify({bitcoinHandoff:{operation:f.parent.id,groups:[{parent:f.value.parent,child:f.child.hex}]}})};
 process.stdout.write(JSON.stringify({trade:f.trade,signed,weak:weakSigned.hex,finish:{command:finish,signature:signTrade(tradeCommandBytes(finish),f.buyer,f.trade.id)},parent:f.value.parent,secret:hex(arbiterSecret),checkpoint:f.checkpointTapscript,roots:{[f.root.id]:f.root.hex,[f.coin.id]:f.coin.hex}}));
 }finally{f.close();}`)
	raw, err := command.Output()
	if err != nil {
		t.Fatal("SDK Bitcoin fixture failed")
	}
	var f struct {
		Trade                            wire.Trade
		Signed, Finish                   wire.SignedTradeCommand
		Parent, Weak, Secret, Checkpoint string
		Roots                            map[string]string
	}
	if json.Unmarshal(raw, &f) != nil {
		t.Fatal("invalid Bitcoin fixture")
	}
	clear(raw)
	secret, err := hex.DecodeString(f.Secret)
	if err != nil {
		t.Fatal(err)
	}
	f.Secret = ""
	authority, err := market.AuthorityFromKey(secret)
	clear(secret)
	if err != nil {
		t.Fatal(err)
	}
	authority.CheckpointScript = f.Checkpoint
	d, err := market.ReadDetails(f.Trade)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Pool.Exec(context.Background(), `INSERT INTO arket_v1.trades(id,revision,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window) VALUES($1,5,'disputed',$2,$3,$4,100000,'USD',10000,$5,true,$6,100000,100000,10000,$7)`, f.Trade.Id, f.Trade.MakerRole, f.Trade.Maker, *f.Trade.Taker, market.PolicyID, *f.Trade.Details, *f.Trade.TradeWindow)
	if err != nil {
		t.Fatal(err)
	}
	reader := &disputeBitcoinReader{values: make(map[string]bitcoin.TransactionObservation)}
	api := &API{Store: db, Hub: &Hub{}, Fixture: true, TradeAuthority: authority, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}, Bitcoin: reader}
	session := authSession{Actors: []string{f.Signed.Command.Actor}}
	var payload market.TradePayload
	if json.Unmarshal([]byte(f.Signed.Command.Payload), &payload) != nil {
		t.Fatal("invalid proposal")
	}
	capped := *payload.Bitcoin
	ancestors := *capped.Ancestors
	capped.Ancestors = &ancestors
	ancestors.FeeSats = 100_000 - capped.FeeSats
	sign, err := authority.PrepareBitcoinSettlement(t.Context(), f.Trade, d, &capped)
	if err != nil {
		t.Fatal("exact combined fee limit rejected", err)
	}
	replaced := capped
	replaced.Parent += "\n"
	if err := sign(&market.TradeDetails{Bitcoin: &replaced}); err == nil {
		t.Fatal("signed a different parent after approval")
	}
	uninvited := d
	uninvited.BitcoinRecoveryRuling = ""
	if _, err := authority.PrepareBitcoinSettlement(t.Context(), f.Trade, uninvited, &capped); err == nil {
		t.Fatal("accepted Bitcoin settlement without an invitation for the selected ruling")
	}
	ancestors.FeeSats++
	if _, err := authority.PrepareBitcoinSettlement(t.Context(), f.Trade, d, &capped); err == nil {
		t.Fatal("combined fees above the exit limit accepted")
	}
	changed := *payload.Bitcoin
	changedParent, err := market.ParsePSBT(changed.Parent)
	if err != nil {
		t.Fatal(err)
	}
	changedParent.Inputs[0].TaprootLeafScript[0].LeafVersion += 2
	changed.Parent, err = changedParent.B64Encode()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := authority.PrepareBitcoinSettlement(t.Context(), f.Trade, d, &changed); err == nil {
		t.Fatal("changed Bitcoin settlement leaf version accepted")
	}
	weak := *payload.Bitcoin
	weak.Child = f.Weak
	weak.FeeSats += 10
	roots := make(map[string]string)
	for id, raw := range f.Roots {
		roots[id] = raw
	}
	parent, _ := bitcoin.DecodeTransaction(f.Parent)
	roots[parent.TxHash().String()] = f.Parent
	if bitcoin.VerifyTransaction(f.Weak, roots) != nil {
		t.Fatal("weakened SDK fee fixture must remain VM-valid")
	}
	if _, err := authority.PrepareBitcoinSettlement(t.Context(), f.Trade, d, &weak); err == nil {
		t.Fatal("fee authorization admitted an input-unbound signature")
	}
	if _, failure := api.applyTradeCall(context.Background(), session, f.Signed); failure == nil || failure.Code != "trade_state" {
		t.Fatal("Bitcoin activation was permitted without the isolated capability")
	}
	api.BitcoinDisputesAcceptance = true
	// An overlapping Bitcoin authorization can be retried once the competing
	// reservation clears. A storage fault must stay distinguishable from it.
	release := holdTradeInput(t, db, f.Trade.Id, parent.TxIn[0].PreviousOutPoint.String())
	blocked, failure := api.applyTradeCall(t.Context(), session, f.Signed)
	release()
	var reason wire.Failure
	if failure != nil || blocked.Status != 409 || json.Unmarshal(blocked.Body, &reason) != nil || reason.Code != "financial_inputs_reserved" {
		t.Fatalf("Bitcoin input conflict: status=%d code=%s failure=%v", blocked.Status, reason.Code, failure)
	}
	restore := failTradeInputWrites(t, db)
	_, failure = api.applyTradeCall(t.Context(), session, f.Signed)
	restore()
	if failure == nil || failure.Status != 503 || failure.Code != "unavailable" {
		t.Fatalf("expected retryable Bitcoin reservation failure, got %v", failure)
	}
	if _, failure := api.commandReceiptCall(t.Context(), session, f.Signed); failure == nil || failure.Code != "receipt_pending" {
		t.Fatal("failed Bitcoin reservation recorded a command result", failure)
	}
	result, failure := api.applyTradeCall(context.Background(), session, f.Signed)
	if failure != nil || result.Status != 200 {
		t.Fatalf("Bitcoin command failed: status=%d failure=%v", result.Status, failure)
	}
	var receipt wire.Receipt
	if json.Unmarshal(result.Body, &receipt) != nil {
		t.Fatal("invalid receipt")
	}
	signed, _ := market.ReadDetails(receipt.Trade)
	if signed.Bitcoin == nil || signed.Bitcoin.Parent == payload.Bitcoin.Parent || receipt.Trade.State != "adjudicating" {
		t.Fatal("arbiter share was not committed")
	}
	publicSettlement, err := json.Marshal(signed.Bitcoin)
	if err != nil || bytes.Contains(publicSettlement, []byte(f.Signed.Recovery.Account)) {
		t.Fatal("Bitcoin settlement exposed the recovery account", err)
	}
	if replay, failure := api.applyTradeCall(context.Background(), session, f.Signed); failure != nil || string(replay.Body) != string(result.Body) {
		t.Fatal("exact signing replay lost its original SQL receipt")
	}
	var reservations int
	if err = db.Pool.QueryRow(context.Background(), `SELECT count(*) FROM arket_v1.trade_bitcoin_inputs WHERE trade_id=$1`, f.Trade.Id).Scan(&reservations); err != nil || reservations != market.EscrowLockCount+1 {
		t.Fatal("exact escrow and fee inputs were not reserved")
	}
	packet, _ := market.ParsePSBT(signed.Bitcoin.Parent)
	if market.VerifySignatures(packet) != nil {
		t.Fatal("native SDK arbiter share does not verify")
	}
	tx, err := bitcoin.DecodeTransaction(f.Parent)
	if err != nil {
		t.Fatal(err)
	}
	encoded := f.Parent
	child, _ := bitcoin.DecodeTransaction(signed.Bitcoin.Child)
	for id, raw := range f.Roots {
		reader.values[id] = bitcoin.TransactionObservation{Raw: raw, Confirmed: true, Height: 100, BlockHash: strings.Repeat("01", 32)}
	}
	reader.values[tx.TxHash().String()] = bitcoin.TransactionObservation{Raw: encoded, Confirmed: true, Height: 200, BlockHash: strings.Repeat("02", 32)}
	reader.values[child.TxHash().String()] = bitcoin.TransactionObservation{Raw: signed.Bitcoin.Child, Confirmed: false}
	if _, err = api.observeBitcoinSettlement(context.Background(), receipt.Trade, signed, encoded); err == nil {
		t.Fatal("unconfirmed fee child established completion")
	}
	observed := reader.values[child.TxHash().String()]
	observed.Confirmed = true
	observed.Height = 200
	observed.BlockHash = strings.Repeat("02", 32)
	reader.values[child.TxHash().String()] = observed
	reader.offline = true
	if _, err = api.observeBitcoinSettlement(context.Background(), receipt.Trade, signed, encoded); err == nil {
		t.Fatal("provider outage established completion")
	}
	reader.offline = false
	broken := signed
	broken.Locks = nil
	if _, err := api.observeBitcoinSettlement(t.Context(), receipt.Trade, broken, encoded); err == nil {
		t.Fatal("accepted a settlement with missing locks")
	}
	broken.Locks = append([]market.Lock(nil), signed.Locks...)
	broken.Locks[0].Vout++
	if _, err := api.observeBitcoinSettlement(t.Context(), receipt.Trade, broken, encoded); err == nil {
		t.Fatal("accepted a settlement for a different outpoint")
	}
	observations, err := api.observeBitcoinSettlement(context.Background(), receipt.Trade, signed, encoded)
	if err != nil || len(observations) != 2 {
		t.Fatalf("independent Bitcoin completion failed: %v", err)
	}
	if reader.reads.Load() < 4 {
		t.Fatal("completion did not use the independent Bitcoin reader")
	}
	ctx := context.Background()
	handoff, failure := api.applyTradeCall(ctx, session, f.Finish)
	if failure != nil || handoff.Status != 200 {
		t.Fatalf("handoff rejected: %+v %s", failure, handoff.Body)
	}
	replay, failure := api.applyTradeCall(ctx, session, f.Finish)
	if failure != nil || string(replay.Body) != string(handoff.Body) {
		t.Fatal("handoff replay changed receipt")
	}
	var data []byte
	if err := db.Pool.QueryRow(ctx, "SELECT package FROM arket_v1.bitcoin_handoffs WHERE trade_id=$1", f.Trade.Id).Scan(&data); err != nil {
		t.Fatal(err)
	}
	var plan market.BitcoinHandoff
	if err := json.Unmarshal(data, &plan); err != nil {
		t.Fatal(err)
	}
	last := plan.Groups[len(plan.Groups)-1]
	for name, invalid := range map[string]market.BitcoinHandoff{
		"different operation": {Operation: child.TxHash().String(), Groups: plan.Groups},
		"missing fee child":   {Operation: plan.Operation, Groups: []market.BitcoinBroadcastGroup{{Parent: last.Parent}}},
		"repeated payment":    {Operation: plan.Operation, Groups: []market.BitcoinBroadcastGroup{last, last}},
	} {
		t.Run(name, func(t *testing.T) {
			if invalid.Validate(ctx, signed.Bitcoin, reader.Transaction) == nil {
				t.Fatal("altered handoff accepted")
			}
		})
	}
	delete(reader.values, tx.TxHash().String())
	delete(reader.values, child.TxHash().String())
	if err := api.advanceHandoff(ctx, f.Trade.Id, plan, reader); err == nil || reader.submissions != 1 {
		t.Fatal("expected a lost acknowledgement after one accepted package", err)
	}
	if reader.maturityChecks != 1 {
		t.Errorf("locks in the same block required %d maturity checks", reader.maturityChecks)
	}
	restarted := &API{Store: db, Bitcoin: reader}
	if err := restarted.advanceHandoff(ctx, f.Trade.Id, plan, reader); err != nil || reader.submissions != 1 {
		t.Fatal("restart did not recognize the submitted package", err)
	}
	pending, err := db.PublicTrade(ctx, f.Trade.Id)
	if err != nil || pending.State != "adjudicating" {
		t.Fatal("unconfirmed payout completed the trade", err)
	}
	for _, id := range []string{tx.TxHash().String(), child.TxHash().String()} {
		seen := reader.values[id]
		seen.Confirmed = true
		seen.Height = 200
		seen.BlockHash = strings.Repeat("02", 32)
		reader.values[id] = seen
	}
	if err := restarted.advanceHandoff(ctx, f.Trade.Id, plan, reader); err != nil {
		t.Fatal(err)
	}
	final, err := db.PublicTrade(ctx, f.Trade.Id)
	if err != nil || final.State != "resolved" {
		t.Fatalf("offline completion failed: %v %s", err, final.State)
	}
}
func (r *disputeBitcoinReader) Status(ctx context.Context, id string) (bitcoin.TransactionObservation, error) {
	return r.Transaction(ctx, id)
}
func (r *disputeBitcoinReader) Mature(context.Context, uint32, int64) (bool, error) {
	r.maturityChecks++
	return true, nil
}
func (r *disputeBitcoinReader) Submit(_ context.Context, group []string) error {
	r.submissions++
	for _, raw := range group {
		tx, err := bitcoin.DecodeTransaction(raw)
		if err != nil {
			return err
		}
		r.values[tx.TxHash().String()] = bitcoin.TransactionObservation{Raw: raw}
	}
	return errors.New("lost submit reply")
}

func (r *disputeBitcoinReader) FeeRate(context.Context) (float64, error) { return 1, nil }
func (r *disputeBitcoinReader) Outspends(_ context.Context, id string) ([]bitcoin.Outspend, error) {
	tx, err := bitcoin.DecodeTransaction(r.values[id].Raw)
	if err != nil {
		return nil, err
	}
	spends := make([]bitcoin.Outspend, len(tx.TxOut))
	for i := range spends {
		spent := false
		spends[i].Spent = &spent
	}
	return spends, nil
}
