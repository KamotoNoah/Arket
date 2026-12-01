package httpapi

import (
	"arket/server/internal/bitcoin"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os/exec"
	"strings"
	"testing"
)

type disputeBitcoinReader struct {
	values  map[string]bitcoin.TransactionObservation
	reads   int
	offline bool
}

func (r *disputeBitcoinReader) Transaction(_ context.Context, id string) (bitcoin.TransactionObservation, error) {
	r.reads++
	if r.offline {
		return bitcoin.TransactionObservation{}, errors.New("fixture outage")
	}
	value, ok := r.values[id]
	if !ok {
		return value, errors.New("fixture missing")
	}
	return value, nil
}

func TestBitcoinDisputeExactAuthorityReceiptAndIndependentCompletion(t *testing.T) {
	db, _ := setup(t)
	// Only ephemeral fixture keys/material travel through this private pipe.
	// The real TS command/encrypted recovery goes through Go's normal admission.
	command := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", `
 import 'fake-indexeddb/auto';
 import {bitcoinDisputeFixture} from './web/test/bitcoin-dispute-fixture.ts';
 import {bitcoinDisputeTemplate} from './web/src/wallet/bitcoin-dispute.ts';
 import {escrowKey,signTrade} from './web/src/wallet/keys.ts';
 import {SingleKey,Transaction} from '@arkade-os/sdk';
 import {psbtString} from './web/src/wallet/trade.ts';
 import {tradeCommandBytes} from './web/src/trade/model.ts';
 import {queueRecovery} from './web/src/wallet/recovery-store.ts';
 import {coordinatorRecovery} from './web/src/wallet/coordinator-recovery.ts';
 import {hex,NETWORK,COORDINATOR} from './web/src/protocol.ts';
 import {sha256} from '@noble/hashes/sha2.js';
 const f=await bitcoinDisputeFixture();
 try{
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
 const finish={...command,command_id:crypto.randomUUID(),expected_revision:String(Number(f.trade.revision)+1),action:'complete',payload:JSON.stringify({operation:f.parent.id,bitcoinParent:f.value.parent})};
 process.stdout.write(JSON.stringify({trade:f.trade,signed,weak:weakSigned.hex,finish:{command:finish,signature:signTrade(tradeCommandBytes(finish),f.buyer,f.trade.id)},parent:f.value.parent,secret:hex(f.arbiterSecret),checkpoint:f.checkpointTapscript,roots:{[f.root.id]:f.root.hex,[f.coin.id]:f.coin.hex}}));
 }finally{f.close();}`)
	command.Dir = "../../.."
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
	api := &API{Store: db, Hub: &Hub{}, Fixture: true, TradeAuthority: authority, WalletNetwork: &WalletNetwork{Signer: "02" + d.Operator}, Bitcoin: reader}
	session := authSession{Actors: []string{f.Signed.Command.Actor}}
	var payload market.TradePayload
	if json.Unmarshal([]byte(f.Signed.Command.Payload), &payload) != nil {
		t.Fatal("invalid proposal")
	}
	weak := *payload.Bitcoin
	weak.Child = f.Weak
	weak.FeeSats += 10
	roots := make(map[string]string)
	for id, raw := range f.Roots {
		roots[id] = raw
	}
	parent, _ := market.BitcoinTransaction(f.Parent)
	roots[parent.TxHash().String()] = f.Parent
	if bitcoin.VerifyTransaction(f.Weak, roots) != nil {
		t.Fatal("weakened SDK fee fixture must remain VM-valid")
	}
	if market.ValidateBitcoinSettlement(f.Trade, d, weak) == nil {
		t.Fatal("fee authorization admitted an input-unbound signature")
	}
	if _, failure := api.applyTradeCall(context.Background(), session, f.Signed); failure == nil || failure.Code != "trade_state" {
		t.Fatal("Bitcoin activation was permitted without the isolated capability")
	}
	api.BitcoinDisputesAcceptance = true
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
	if replay, failure := api.applyTradeCall(context.Background(), session, f.Signed); failure != nil || string(replay.Body) != string(result.Body) {
		t.Fatal("exact signing replay lost its original SQL receipt")
	}
	var reservations int
	if err = db.Pool.QueryRow(context.Background(), `SELECT count(*) FROM arket_v1.trade_bitcoin_inputs WHERE trade_id=$1`, f.Trade.Id).Scan(&reservations); err != nil || reservations != 4 {
		t.Fatal("exact escrow and fee inputs were not reserved")
	}
	packet, _ := market.ParsePSBT(signed.Bitcoin.Parent)
	if market.VerifySignatures(packet) != nil {
		t.Fatal("native SDK arbiter share does not verify")
	}
	tx, err := market.BitcoinTransaction(f.Parent)
	if err != nil {
		t.Fatal(err)
	}
	encoded := f.Parent
	child, _ := market.BitcoinTransaction(signed.Bitcoin.Child)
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
	observations, err := api.observeBitcoinSettlement(context.Background(), receipt.Trade, signed, encoded)
	if err != nil || len(observations) != 2 {
		t.Fatalf("independent Bitcoin completion failed: %v", err)
	}
	if reader.reads < 4 {
		t.Fatal("completion did not use the independent Bitcoin reader")
	}
	completion, failure := api.applyTradeCall(context.Background(), session, f.Finish)
	if failure != nil || completion.Status != 200 {
		t.Fatalf("market completion failed: status=%d failure=%v", completion.Status, failure)
	}
	if json.Unmarshal(completion.Body, &receipt) != nil || receipt.Trade.State != "resolved" {
		t.Fatal("verified Bitcoin payout did not resolve the market trade")
	}
	reads := reader.reads
	reader.offline = true
	replay, failure := api.applyTradeCall(context.Background(), session, f.Finish)
	if failure != nil || string(replay.Body) != string(completion.Body) || reader.reads != reads {
		t.Fatal("terminal receipt retry repeated observation or changed outcome")
	}
}
