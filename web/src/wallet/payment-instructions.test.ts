import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import {test} from "node:test";
import type {Trade} from "../protocol";
import type {TradeDetails} from "../trade/model";
import {deriveKeys,newPhrase} from "./keys";
import {getSecret} from "./storage";
import {checkInstructions,instructionsReady,paymentInstructions} from "./payment-instructions";
import {WalletRefusal} from "./types";

const text="Private reference for this order";
function example(maker_role:"buyer"|"seller"){
  const now=Math.floor(Date.now()/1000);
  const approval=crypto.randomUUID();
  const d={generation:"original",paymentMethod:"wise",reserve:3600,directFunding:{fundingWindow:1800},
    paymentOptions:[{method:"wise",seconds:14400,chatSeconds:7200}],timingProof:{},payout:{},
    paymentReadyAt:now,deadline:now+14400,[maker_role==="seller"?"pairingConsent":"takerConsent"]:{command:{command_id:approval}}} as unknown as TradeDetails;
  const trade={id:crypto.randomUUID(),state:"funded",fiat_currency:"EUR",maker_role,details:JSON.stringify(d)} as Trade;
  return {trade,approval,d};
}

test("private payment templates are device-encrypted and never authorize a later trade",async()=>{
  const phrase=newPhrase(),keys=deriveKeys(phrase);
  let locked=false;
  const wallet=paymentInstructions(keys,()=>{if(locked)throw new Error("locked");});
  const {trade,approval}=example("seller");
  await wallet.open();
  await wallet.stage(trade,approval,{text,remember:true});
  const raw=await getSecret(keys.accountID,"settings:payment-instructions");
  assert.ok(raw&&!new TextDecoder().decode(raw).includes(text));
  locked=true;
  await assert.rejects(wallet.clear(wallet.get(trade.id)!),/locked/);
  const reopened=paymentInstructions(deriveKeys(phrase),()=>{});
  await reopened.open();
  assert.equal(reopened.get(trade.id)?.text,text);
  assert.equal(await reopened.template("wise","EUR"),text);
  assert.equal(await reopened.template("wise","USD"),"");
  assert.equal(await reopened.template("ach","EUR"),"");
  assert.equal(await paymentInstructions(deriveKeys(newPhrase()),()=>{}).template("wise","EUR"),"");
  const old=reopened.get(trade.id)!;
  await reopened.clear(old);
  await reopened.open();
  assert.equal(reopened.get(trade.id),undefined);
  assert.equal(await reopened.template("wise","EUR"),text);
  await reopened.stage(trade,"next",{text:"Changed",remember:false});
  await reopened.clear(old);
  assert.equal(reopened.get(trade.id)?.text,"Changed");
  assert.equal(await reopened.template("wise","EUR"),"");
});

for(const role of ["buyer","seller"] as const)test(`seller instructions require exact live funded consent with ${role} maker`,async()=>{
  const {trade,approval,d}=example(role);
  const wallet=paymentInstructions(deriveKeys(newPhrase()),()=>{});
  await wallet.stage(trade,approval,{text,remember:false});
  const note=wallet.get(trade.id)!;
  assert.ok(instructionsReady(note,trade,d));
  for(const state of ["matched","payment_sent","cancelling","disputed","completed"] as const)
    assert.equal(instructionsReady(note,{...trade,state},d),false);
  for(const changed of [{approval:"another"},{id:"new"},{currency:"USD"},{method:"ach"},{generation:"renewed"},{expires:1}])
    assert.equal(instructionsReady({...note,...changed},trade,d),false);
  for(const changed of [{deadline:1},{paymentReadyAt:1},{timingProof:undefined},{payout:undefined},{paymentReport:{}},{dispute:{}},{cancellation:{}}])
    assert.equal(instructionsReady(note,trade,{...d,...changed} as TradeDetails),false);
});

test("blank and oversize instructions are refused before funding",()=>{
  for(const text of ["  ","x".repeat(1001)])assert.throws(()=>checkInstructions({text,remember:false}),WalletRefusal);
});
