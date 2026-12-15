package market

import (
	"encoding/hex"
	"encoding/json"
	"slices"
	"testing"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
)

// Exercise the real SDK receiving scripts, including the third leaf in a
// delegated wallet and the distinct public key of a derived fee address.
func TestSignerRotationPreservesReceivers(t *testing.T) {
	cmd := walletfixture.Command(t.Context(), `
import {SingleKey} from "@arkade-os/sdk";
import {tradeCryptoFixture} from "./web/test/trade-fixture.ts";
import {CHAIN} from "./web/src/deployment.ts";
import {hex,unhex} from "./web/src/protocol.ts";
import {receivingAddress,renewalLocks,payouts} from "./web/src/trade/model.ts";
const retired=CHAIN.retiredSigners.at(-1).slice(2),active=CHAIN.signer.slice(2);
const f=await tradeCryptoFixture("buyer",undefined,undefined,undefined,true,{async xOnlyPublicKey(){return unhex(retired)}});
try{
 const {trade,data:d}=f;
 d.maker.payoutDelegate=hex(await SingleKey.fromRandomBytes().xOnlyPublicKey());
 d.maker.address=receivingAddress(d.maker.payoutKey,retired,d.maker.payoutDelegate);
 d.feeIndex=1;
 d.feeKey=hex(await SingleKey.fromRandomBytes().xOnlyPublicKey());
 d.feeAddress=receivingAddress(d.feeKey,retired);
 trade.details=JSON.stringify(d);
 const locks=renewalLocks(trade,d,active);
 const recipients=payouts(trade,{...d,locks}).map(({amount,script})=>({sats:Number(amount),script:hex(script)}));
 console.log(JSON.stringify({trade,locks,recipients}));
}finally{f.close()}`)
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("SDK fixture: %v %s", err, raw)
	}
	var f struct {
		Trade      wire.Trade
		Locks      []Lock
		Recipients []struct {
			Sats   int64
			Script string
		}
	}
	if err = json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	d, err := ReadDetails(f.Trade)
	if err != nil || !ValidPerson(d.Maker, d.Operator) {
		t.Fatal("original delegated receiver", err)
	}
	active := deployment.Signer[2:]
	next, err := RenewalLocks(f.Trade, d, active)
	if err != nil || len(next) != 2 || !slices.Equal(next, f.Locks) {
		t.Fatal("wallet and coordinator disagree on the rotated contract", err)
	}
	moved := d
	moved.Locks = next
	outputs, err := PayoutOutputs(f.Trade, moved)
	if err != nil || len(outputs) != 3 || len(outputs) != len(f.Recipients) {
		t.Fatal("missing settlement recipients", err)
	}
	for i, out := range outputs {
		if out.Value != f.Recipients[i].Sats || hex.EncodeToString(out.PkScript) != f.Recipients[i].Script {
			t.Fatalf("rotated beneficiary %d differs from the SDK", i)
		}
	}
	if _, err = RenewalLocks(f.Trade, moved, d.Operator); err == nil {
		t.Fatal("reversed key order")
	}
	for _, change := range []func(*TradeDetails){
		func(d *TradeDetails) { d.Maker.PayoutDelegate = "" },
		func(d *TradeDetails) { d.Maker.PayoutKey = d.Taker.PayoutKey },
		func(d *TradeDetails) { d.FeeKey = d.Arbiter },
		func(d *TradeDetails) { d.FeeIndex = nil },
	} {
		altered := d
		change(&altered)
		if _, err = RenewalLocks(f.Trade, altered, active); err == nil {
			t.Fatal("accepted a changed payout contract")
		}
	}
}
