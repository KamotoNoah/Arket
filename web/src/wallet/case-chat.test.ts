import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {decrypt,encrypt,getConversationKey} from "nostr-tools/nip44";
import {sellerPairingFixture} from "../../test/seller-pairing-fixture";
import {renewalConsent,ruleFixture} from "../../test/trade-fixture";
import {returnContributions} from "../trade/terms";
import {COORDINATOR,NETWORK,hex,unhex} from "../protocol";
import type {ServiceAttempt,ServiceResponse} from "../service";
import {caseChat} from "./case-chat";
import {financialPSBT} from "./psbt";
import {signDisputeRefresh} from "./trade";

const domain="arket.case-chat.v1";
const time="2026-12-15T14:01:20.001301+01:00";
const response=(messages:unknown[],closed=false)=>({status:200,payload:JSON.stringify({messages,closed})}) as ServiceResponse;
const guard=()=>{};
const grant=async()=>{};

async function fixture(){
  const f=await sellerPairingFixture();
  const {trade,data:d,pairingConsent,released,operation}=f;
  const lock=financialPSBT(released.signedArkTx).getOutput(0);
  Object.assign(d.locks[0],{txid:operation,value:Number(lock.amount),script:hex(lock.script!)});
  d.makerBondPaired=true;d.pairingConsent=pairingConsent;
  trade.details=JSON.stringify(d);
  const refresh=await signDisputeRefresh(f.seller,f.sellerMember,trade);
  d.statementDeadline=Math.floor(Date.now()/1000)+86400;
  d.dispute=renewalConsent(f,"seller","dispute",{generation:d.generation,previousState:"matched",locks:d.locks,refresh});
  trade.state="disputed";trade.details=JSON.stringify(d);
  const command={method:"caseChat" as const,trade};
  const thread={trade:trade.id,dispute:d.dispute.command.command_id,participant:f.buyerMember.actor};
  const key=getConversationKey(unhex(f.arbiter.toHex()),d.taker!.chat);
  function signed(author:string,id:string,cipher:string){
    return new TextEncoder().encode([domain,NETWORK,COORDINATOR,thread.trade,thread.dispute,
      thread.participant,d.arbiter,author,id,cipher].join("\n"));
  }
  async function reply(overrides:object={}){
    const id=crypto.randomUUID(),author="arbiter";
    const cipher=encrypt(JSON.stringify({domain,...thread,author,id,text:"Do you have a reference?",...overrides})+"\n",key);
    const signature=hex(await f.arbiter.signMessage(sha256(signed(author,id,cipher))));
    return {id,author,cipher,signature,createdAt:time};
  }
  return {f,command,thread,key,signed,reply,close(){key.fill(0);f.close();}};
}

const noWrite={
  prepare():never{throw Error("Unexpected write");},
  async send():Promise<never>{throw Error("Unexpected write");},
};

test("a private case exchange authenticates both authors and exposes only ciphertext on the service",async t=>{
  const {f,command,thread,key,signed,reply,close}=await fixture();t.after(close);
  const after=crypto.randomUUID(),message={id:crypto.randomUUID(),text:"Please check this receipt.\nありがとうございます。"};
  const answer=await reply();
  const order:string[]=[];
  const page=await caseChat({
    prepare(operation,payload){
      order.push("prepare");
      assert.equal(operation,"case_chat");
      const {message:box,...address}=JSON.parse(JSON.stringify(payload));
      assert.deepEqual(address,{...thread,after});
      assert.deepEqual(Object.keys(box).sort(),["cipher","id","signature"]);
      assert.equal(box.id,message.id);
      assert(!JSON.stringify(payload).includes(message.text));
      assert(ed25519.verify(unhex(box.signature),signed("trader",box.id,box.cipher),unhex(thread.participant)));
      assert.deepEqual(JSON.parse(decrypt(box.cipher,key)),{domain,...thread,author:"trader",...message});
      return {request:{payload:JSON.stringify(box)}} as ServiceAttempt;
    },
    async send(attempt){
      order.push("send");
      return response([{...JSON.parse(attempt.request.payload),author:"trader",createdAt:time},answer]);
    },
    async read(){throw Error("Unexpected automatic replay");},
  },f.buyer,f.data.arbiter,{...command,after,message},async()=>{order.push("grant");},guard);
  assert.deepEqual(order,["grant","prepare","send"]);
  assert.deepEqual(page,{closed:false,messages:[
    {...message,author:"trader",createdAt:time},
    {id:answer.id,author:"arbiter",text:"Do you have a reference?",createdAt:time},
  ]});
});

test("case reads reject forged, replayed or cross-thread messages and stay read-only after a ruling",async t=>{
  const {f,command,thread,reply,close}=await fixture();t.after(close);
  const {arbiter}=f.data,answer=await reply(),after=crypto.randomUUID();
  function read(messages:unknown[],owner=f.buyer){
    return caseChat({...noWrite,async read(operation,payload,authorize){
      assert.equal(operation,"case_chat");
      if(owner===f.buyer)assert.deepEqual(payload,{...thread,after});
      await authorize();
      return response(messages);
    }},owner,arbiter,{...command,after},grant,guard);
  }
  assert.equal((await read([answer])).messages[0].author,"arbiter");
  for(const rows of [
    [{...answer,author:"trader"}],[{...answer,signature:"0".repeat(128)}],[{...answer,id:crypto.randomUUID()}],
    [answer,answer],[{...answer,createdAt:"yesterday"}],[{...answer,cipher:"A".repeat(8193)}],
    [await reply({domain:"arket.dispute-evidence.v3"})],[await reply({dispute:crypto.randomUUID()})],
    [await reply({participant:f.sellerMember.actor})],[await reply({author:"trader"})],[await reply({text:"\u0000"})],
  ])await assert.rejects(read(rows),/verify/);
  await assert.rejects(read([answer],f.seller),/verify/);
  await ruleFixture(f,returnContributions("seller"),"seller","seller");
  f.trade.state="adjudicating";f.trade.details=JSON.stringify(f.data);
  assert.equal((await read([answer])).closed,true);
  await assert.rejects(caseChat({...noWrite,async read(){throw Error("Unexpected read");}},
    f.buyer,arbiter,{...command,message:{id:crypto.randomUUID(),text:"new"}},grant,guard),/closed/);
});

test("case messages check UTF-8 bounds, dispute signatures, pinned authority, session and exact send confirmation",async t=>{
  const {f,command,close}=await fixture();t.after(close);
  const message={id:crypto.randomUUID(),text:"🐘".repeat(500)},arbiter=f.data.arbiter;
  const channel={...noWrite,async read(){throw Error("Unexpected read");}};
  for(const text of [" ",message.text+"!","\u0000","invalid\ud801"]){
    await assert.rejects(caseChat(channel,f.buyer,arbiter,{...command,message:{...message,text}},grant,guard),/2,000/);
  }
  await assert.rejects(caseChat(channel,f.buyer,"00".repeat(32),command,grant,guard),/arbiter/);
  const changed={...f.data,dispute:{...f.data.dispute!,signature:"00".repeat(64)}};
  await assert.rejects(caseChat(channel,f.buyer,arbiter,{...command,trade:{...f.trade,details:JSON.stringify(changed)}},grant,guard),/authorization/);
  let current=true;
  await assert.rejects(caseChat(channel,f.buyer,arbiter,{...command,message},async()=>{current=false;},
    ()=>{if(!current)throw Error("locked");}),/locked/);
  await assert.rejects(caseChat({...channel,prepare(){return {} as ServiceAttempt;},async send(){return response([]);}},
    f.buyer,arbiter,{...command,message},grant,guard),/unconfirmed/);
});
