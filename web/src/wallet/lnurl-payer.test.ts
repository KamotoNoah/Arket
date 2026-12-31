import assert from "node:assert/strict";
import {test} from "node:test";
import {bech32} from "@scure/base";
import {sha256} from "@noble/hashes/sha2.js";
import {fixtureInvoice} from "../../test/lightning-fixture";
import {lightningRange,paymentRanges,payer,recipientArk,recipientInvoice} from "./lnurl-payer";
import type {PayRequest} from "@arkade-os/lnurl-client";

const request:PayRequest={tag:"payRequest",callback:"https://example.org/callback",minSendable:1000,maxSendable:10000000,
  metadata:'[["text/plain","Donation"]]',source:{surface:"address",url:"https://example.org/.well-known/lnurlp/donate"}};
test("Lightning limits use the advertised Lightning option and whole sats",()=>{
  assert.deepEqual(lightningRange({...request,paymentOptions:[{type:"lightning",id:"ln",minSendable:500001,maxSendable:2000999}]}),{min:501,max:2000,option:"ln"});
  assert.throws(()=>lightningRange({...request,paymentOptions:[{type:"arkade",id:"ark"}]}));
});
test("callback binds the exact amount and recipient metadata before quoting",async t=>{
  const original=bech32.decode(fixtureInvoice("12".repeat(32),2000) as `${string}1${string}`,20000);
  const hash=bech32.toWords(sha256(new TextEncoder().encode(request.metadata)));
  const pr=bech32.encode(original.prefix,[...original.words.slice(0,-104),23,1,20,...hash,...original.words.slice(-104)],20000);
  t.mock.method(payer,"requestInvoice",async()=>({kind:"bolt11",pr}));
  assert.equal(await recipientInvoice(request,2000),pr);
  await assert.rejects(recipientInvoice(request,2001),/differs/);
  await assert.rejects(recipientInvoice({...request,metadata:"[]"},2000),/metadata/);
});

const ark={type:"arkade",id:"fast",minSendable:400001,maxSendable:5000999,caip19Id:"arkade:mutinynet/slip44:1"};
const ln={type:"lightning",id:"ln"};
test("direct Ark requires an unambiguous available BTC option on the current network",()=>{
  const direct={...request,paymentOptions:[ark]};
  assert.deepEqual(paymentRanges(direct,true),{ark:{min:401,max:5000,option:"fast"},lightning:undefined});
  assert.throws(()=>paymentRanges(direct,false));
  for(const option of [{...ark,available:false},{...ark,provider:"exchange"},{...ark,asset:"token"},
    {...ark,unit:"USD"},{...ark,caip19Id:"arkade:bitcoin/slip44:0"},{...ark,id:""},{...ark,minSendable:6000000}]){
    const result=paymentRanges({...request,paymentOptions:[option,ln]},true);
    assert.equal(result.ark,undefined);assert.equal(result.lightning?.option,"ln");
  }
  assert.throws(()=>paymentRanges({...request,paymentOptions:[ark,ark]},true));
  assert.equal(paymentRanges(request,true).ark,undefined);
  assert.equal(paymentRanges({...request,paymentOptions:[ark,ln]},false).ark,undefined);
});

test("an Ark callback cannot switch rail, substitute a quote or add a memo",async t=>{
  const offer={...request,paymentOptions:[ark,ln]};
  const direct={kind:"destination",paymentOption:ark.id,paymentDestination:"address",paymentURI:"uri",expiresAt:Math.ceil(Date.now()/1000)+3600};
  let response:unknown=direct;
  const calls=t.mock.method(payer,"requestInvoice",async()=>response);
  for(const value of [NaN,1000.5,400,5001])await assert.rejects(recipientArk(offer,value),/range/);
  for(const suffix of ["?amount=10","?paymentOption=ln","#other"])
    await assert.rejects(recipientArk({...offer,callback:offer.callback+suffix},1000),/Ambiguous/);
  assert.equal(calls.mock.callCount(),0);
  assert.deepEqual(await recipientArk(offer,1000),{address:"address",amount:"1000",uri:"uri",expiresAt:direct.expiresAt});
  assert.deepEqual(calls.mock.calls[0].arguments,[offer,{amountSat:1000,paymentOption:"fast"}]);
  for(const change of [{kind:"bolt11"},{paymentOption:"ln"},{paymentDestination:""},{paymentDestinationTag:"tag"},
    {paymentQuote:{}},{provider:"other"},{expiresAt:1},{expiresAt:NaN}]){
    response={...direct,...change};
    await assert.rejects(recipientArk(offer,1000),/Invalid direct/);
  }
});
