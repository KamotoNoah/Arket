import assert from "node:assert/strict";
import {test} from "node:test";
import {TradeValidationError,type Trade} from "../protocol";
import {details} from "../trade/model";
import type {FinancialJournal,FinancialOperation} from "./financial";
import {tradeFees} from "./trade-fees";

const receiver={feeIndex:0,feeKey:"key",feeAddress:"platform"};
function offer(fields:Partial<typeof receiver>={feeAddress:"default"},generation="first",id="trade"){
  return {id,details:JSON.stringify({generation,...fields})} as Trade;
}
const noRead=async()=>assert.fail("A known receiver needs no extra request");

test("authenticated reads bind the index, key and address to one offer generation",async()=>{
  const fees=tradeFees(),original=offer(receiver);
  fees.observe(original);
  await fees.confirm(original,details(original),noRead);
  for(const altered of [offer(),offer({...receiver,feeIndex:1}),offer({...receiver,feeKey:"other"}),offer({...receiver,feeAddress:"other"})]){
    await assert.rejects(fees.confirm(altered,details(altered),noRead),TradeValidationError);
    assert.throws(()=>fees.observe(altered),TradeValidationError);
  }
  fees.observe(offer({feeAddress:"default"},"renewed"));
  fees.observe(offer({feeAddress:"default"},"first","another"));
  assert.ok(fees.check(original.id,details(original)));
});

test("cold indexed review needs the same authenticated offer, not a cached destination",async()=>{
  const fees=tradeFees(),review=offer(receiver);
  for(const other of [offer(receiver,"renewed"),offer(receiver,"first","another")])
    await assert.rejects(fees.confirm(review,details(review),async()=>other),TradeValidationError);
  const actual=offer({...receiver,feeIndex:1});
  await assert.rejects(fees.confirm(review,details(review),async()=>actual),TradeValidationError);
  await fees.confirm(actual,details(actual),noRead);
  const restored=tradeFees();
  await restored.confirm(review,details(review),async()=>review);
  await restored.confirm(review,details(review),noRead);
  await tradeFees().confirm(offer(),details(offer()),noRead);
});

test("funding and payment approvals bind both routes across restart and late recovery",async()=>{
  const operations=new Map<string,FinancialOperation>();
  const journal={operations} as FinancialJournal;
  const active=tradeFees(journal),indexed=offer(receiver),standard=offer();
  await active.confirm(standard,details(standard),noRead);
  function restore(id:string,kind:"funding"|"payment",snapshot:Trade){
    const submit={stage:"submit",[kind]:{snapshot}};
    operations.set(id,{stages:new Map([["submit",submit]])} as unknown as FinancialOperation);
  }
  restore("funding","funding",indexed);
  const renewed=offer({feeAddress:"default"},"renewed");
  restore("payment","payment",renewed);
  for(const fees of [active,tradeFees(journal)]){
    await fees.confirm(indexed,details(indexed),noRead);
    await assert.rejects(fees.confirm(standard,details(standard),noRead),TradeValidationError);
    assert.throws(()=>fees.observe(offer(receiver,"renewed")),TradeValidationError);
  }
  restore("conflict","payment",standard);
  assert.throws(()=>active.observe(indexed),TradeValidationError);
  assert.ok(active.check(renewed.id,details(renewed)));
});
