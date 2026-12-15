import {test} from "node:test";
import assert from "node:assert/strict";
import {ArkAddress,OnchainWallet,SingleKey} from "@arkade-os/sdk";
import {encodeLnurl} from "@arkade-os/lnurl-client/arkade";
import {paymentDestinations} from "./destination";
import {arkOnly} from "./ark";
import {fixtureInvoice} from "../../test/lightning-fixture";
const owner=SingleKey.fromRandomBytes(),operator=SingleKey.fromRandomBytes();
const own=new ArkAddress(await operator.xOnlyPublicKey(),await owner.xOnlyPublicKey(),"tark").encode();
const bitcoin=(await OnchainWallet.create(owner,"mutinynet",arkOnly)).address;

test("one payment destination uses public parsers without effects",()=>{
  assert.deepEqual(paymentDestinations("ark:"+own,own),[{rail:"ark",address:own,amount:undefined}]);
  assert.throws(()=>paymentDestinations("ark:"+bitcoin,own));
  assert.throws(()=>paymentDestinations("ark:alice@example.org",own));
  assert.deepEqual(paymentDestinations(own,own),[{rail:"ark",address:own,amount:undefined}]);
  assert.deepEqual(paymentDestinations(bitcoin,own),[{rail:"bitcoin",address:bitcoin,amount:undefined}]);
  assert.deepEqual(paymentDestinations("hello@example.org",own),[{rail:"lightning",address:"hello@example.org",lnurl:true}]);
  assert.deepEqual(paymentDestinations("lightning:hello@example.org",own),[{rail:"lightning",address:"hello@example.org",lnurl:true}]);
  const invoice=fixtureInvoice("33".repeat(32),1000);
  assert.deepEqual(paymentDestinations("lightning:"+invoice,own),[{rail:"lightning",address:invoice,amount:"1000"}]);
  assert.deepEqual(paymentDestinations(`bitcoin:${bitcoin}?amount=0.00020000`,own),[{rail:"bitcoin",address:bitcoin,amount:"20000"}]);
});
test("an email address in a payment link does not turn the whole link into a Lightning address",()=>{
  assert.deepEqual(paymentDestinations(`bitcoin:${bitcoin}?lightning=hello@example.org`,own),[
    {rail:"bitcoin",address:bitcoin,amount:undefined},
    {rail:"lightning",address:"hello@example.org",lnurl:true},
  ]);
  assert.deepEqual(paymentDestinations(`bitcoin:${bitcoin}?amount=0.00001&label=hello@example.org`,own),
    [{rail:"bitcoin",address:bitcoin,amount:"1000"}]);
  assert.throws(()=>paymentDestinations(`bitcoin:${bitcoin}?amount=bad&lightning=hello@example.org`,own));
});
test("multi-method requests retain an explicit choice and exact amount",()=>{
  const invoice=fixtureInvoice("34".repeat(32),1000);
  const lnurl=encodeLnurl("https://example.org/lnurl/receiver");
  assert.deepEqual(paymentDestinations(`bitcoin:${bitcoin}?ark=${own}&lightning=${lnurl}`,own).at(-1),{rail:"lightning",address:lnurl,lnurl:true});
  const choices=paymentDestinations(`bitcoin:${bitcoin}?amount=0.00001&ark=${own}&lightning=${invoice}`,own);
  assert.deepEqual(choices.map(choice=>choice.rail),["bitcoin","ark","lightning"]);
  assert.deepEqual(choices.map(choice=>choice.amount),["1000","1000","1000"]);
});
test("a question mark in a note cannot hide an amount or a repeated option",()=>{
  const request=`bitcoin:${bitcoin}?message=Coffee?&amount=0.00001`;
  assert.equal(paymentDestinations(request,own)[0].amount,"1000");
  assert.throws(()=>paymentDestinations(request+"&amount=0.1",own));
  assert.throws(()=>paymentDestinations(`bitcoin:${bitcoin}?amount=0.00001?extra`,own));
});
test("each alternative must match its advertised payment method",()=>{
  assert.throws(()=>paymentDestinations(`bitcoin:${bitcoin}?lightning=${own}`,own));
  assert.throws(()=>paymentDestinations(`bitcoin:?ark=${own}&lightning=${bitcoin}`,own));
});
test("unsupported networks, expired invoices, ambiguous amounts and required options fail closed",async()=>{
  const mainnet=(await OnchainWallet.create(owner,"bitcoin",arkOnly)).address;
  for(const value of [mainnet,"tark1malformed","lnurl1example",fixtureInvoice("35".repeat(32),1000,1),
    `bitcoin:${bitcoin}?req-private=1`,`bitcoin:${bitcoin}?amount=oops`,`bitcoin:${bitcoin}?amount=0.000000001`,`bitcoin:${bitcoin}?amount=0.000000010000000001`,`bitcoin:${bitcoin}?ark=invalid`,`bitcoin:${bitcoin}?lightning=`,
    `bitcoin:${bitcoin}?amount=0.1&amount=0.2`,`bitcoin:${bitcoin}?amount=0.00001&lightning=${fixtureInvoice("36".repeat(32),2000)}`])
    assert.throws(()=>paymentDestinations(value,own));
});
