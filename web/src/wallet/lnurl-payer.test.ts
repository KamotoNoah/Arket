import assert from "node:assert/strict";
import {test} from "node:test";
import {bech32} from "@scure/base";
import {sha256} from "@noble/hashes/sha2.js";
import {fixtureInvoice} from "../../test/lightning-fixture";
import {lightningRange,payer,recipientInvoice} from "./lnurl-payer";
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
