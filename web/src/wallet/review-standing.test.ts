import "fake-indexeddb/auto";
// Ported reviewer counterexamples (saved review probes, 2026-11-08). Each
// failure the reviewer found is re-expressed against the one standing owner
// and stays here as regression coverage for the mandatory protocol.
import {test} from "node:test";
import assert from "node:assert/strict";
import {RSABSSA} from "@cloudflare/blindrsa-ts";
import {newPhrase,deriveKeys,signTrade} from "./keys";
import {standingOwner,type StandingOwner} from "./standing-store";
import {getSecret,putSecrets} from "./storage";
import {tradeCryptoFixture} from "../../test/trade-fixture";
import {verifyTradeConsent,tradeCommandBytes,type TradeCommand} from "../trade/model";
import {NETWORK,COORDINATOR,POLICY} from "../protocol";

const suite=RSABSSA.SHA384.PSS.Randomized();
const pair=await suite.generateKey({modulusLength:2048,publicExponent:new Uint8Array([1,0,1])});
const issuer=[{...await crypto.subtle.exportKey("jwk",pair.publicKey)}];
const hex=(v:Uint8Array)=>Buffer.from(v).toString("hex");
const unhex=(v:string)=>new Uint8Array(Buffer.from(v,"hex"));
const lose=async()=>{throw new Error("lost response");};
const actor="a1".repeat(32);
const ownerFor=(keys:ReturnType<typeof deriveKeys>)=>standingOwner(keys,keys.accountID,issuer,async()=>false);

// Earn the first pass exactly as the protocol does: join as New, let the
// accepted join consume, then claim the completed trade's replacement.
async function mint(keys:ReturnType<typeof deriveKeys>,id:string):Promise<{owner:StandingOwner,pass:NonNullable<unknown>}>{
  const owner=ownerFor(keys);
  await owner.admit({trade:id,role:"maker"});
  await owner.settle({trade:id,role:"maker"});
  const pass=await owner.claim(id,"completed",actor,async p=>({
    standing:{count:p.count,signature:hex(await suite.blindSign(pair.privateKey,unhex(p.blinded)))}
  }));
  assert.ok(pass);
  return {owner,pass};
}
async function signedTrade(){
 const f=await tradeCryptoFixture();
 for(const [person,action,keys] of [[f.data.maker,"draft",f.buyer],[f.data.taker!,"match",f.seller]] as const){
  const command:TradeCommand={command_id:crypto.randomUUID(),actor:person.actor,trade_id:f.trade.id,expected_revision:"0",network:NETWORK,coordinator:COORDINATOR,action,
   payload:JSON.stringify({person,policy:POLICY,currency:"USD",paymentMethods:["ach"],paymentOptions:[{method:"ach",class:"regular",seconds:86400}],publicDuration:86400,paymentMethod:"ach",principal:"100000",fiat:"10000",rate:f.data.rate,window:f.data.window,
   ...(action==="draft"?{minimum:"100000",minimumFiat:"10000",generation:f.data.generation,makerRole:"buyer"}:{})})};
  const signed={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};
  if(action==="draft")f.data.makerConsent=signed;else f.data.takerConsent=signed;
 }
 f.trade.details=JSON.stringify(f.data);verifyTradeConsent(f.trade);return f;
}
test("review: independent deadline modification is now rejected",async()=>{
 const f=await signedTrade();try{
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,deadline:f.data.deadline!+3600})}));
 }finally{f.close();}
});
test("review: matched time and deadline cannot both move without new authentication",async()=>{
 const f=await signedTrade();try{
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchedAt:f.data.matchedAt!+3600,deadline:f.data.deadline!+3600})}));
 }finally{f.close();}
});
test("review: current matched trade requires its advertised window",async()=>{
 const f=await signedTrade();try{
  const t={...f.trade};delete t.trade_window;assert.throws(()=>verifyTradeConsent(t));
 }finally{f.close();}
});
test("review: claimed standing pass is encrypted and decrypts on reopen",async()=>{
 const keys=deriveKeys(newPhrase());
 const {pass}=await mint(keys,crypto.randomUUID());
 const ciphertext=await getSecret(keys.accountID,"standing:pass");assert.ok(ciphertext);
 assert.equal(new TextDecoder().decode(ciphertext).includes((pass as {serial:string}).serial),false);
 // A reopened session presents the same pass for its next join.
 const reopened=ownerFor(keys);
 const trade=crypto.randomUUID();
 const declared=await reopened.admit({trade,role:"maker"});
 assert.deepEqual(declared,pass);
});
test("review: pending blind survives ordinary lost-response retry",async()=>{
 const keys=deriveKeys(newPhrase()),trade=crypto.randomUUID(),requests:string[]=[];
 const owner=ownerFor(keys);
 await owner.admit({trade,role:"maker"});
 await owner.settle({trade,role:"maker"});
 const command=async(p:{count:number;blinded:string})=>{requests.push(p.blinded);return lose();};
 await owner.claim(trade,"completed",actor,command).catch(()=>{});
 await owner.claim(trade,"completed",actor,command).catch(()=>{});
 assert.equal(requests.length,2);assert.equal(requests[0],requests[1]);
});
test("review: a consumed standing pass is not presented to another trade",async()=>{
 const keys=deriveKeys(newPhrase()),earned=crypto.randomUUID();
 const {owner,pass}=await mint(keys,earned);
 // Present it on a new join and let that join's accepted command consume it.
 const joinedTrade=crypto.randomUUID();
 const joined=await owner.admit({trade:joinedTrade,role:"maker"});
 assert.deepEqual(joined,pass);
 await owner.settle({trade:joinedTrade,role:"maker"});
 // The next trade cannot be handed the spent serial; only New remains.
 await assert.rejects(owner.admit({trade:crypto.randomUUID(),role:"taker"}),{code:"standing_pending"});
});
test("review: ciphertext moved between trade rows cannot be admitted",async()=>{
 const keys=deriveKeys(newPhrase()),first=crypto.randomUUID(),second=crypto.randomUUID();
 const owner=ownerFor(keys);
 await owner.admit({trade:first,role:"maker"});await owner.settle({trade:first,role:"maker"});
 let a="",b="";
 await owner.claim(first,"completed",actor,async p=>{a=p.blinded;return lose();}).catch(()=>{});
 const moved=await getSecret(keys.accountID,"standing:pending:"+first);assert.ok(moved);
 await putSecrets(keys.accountID,[["standing:pending:"+second,moved!]],[]);
 // The copy cannot decrypt under the second row's context, so the second
 // trade's claim stays non-executable and never dispatches the first blind.
 await owner.claim(second,"completed",actor,async p=>{b=p.blinded;return lose();}).catch(()=>{});
 assert.notEqual(b,a,"a pending blind from another trade was sent");
 assert.equal(b,"");
});
test("review: unreadable pending state must not generate a replacement request",async()=>{
 const keys=deriveKeys(newPhrase()),trade=crypto.randomUUID(),requests:string[]=[];
 const owner=ownerFor(keys);
 await owner.admit({trade,role:"maker"});await owner.settle({trade,role:"maker"});
 const command=async(p:{count:number;blinded:string})=>{requests.push(p.blinded);return lose();};
 await owner.claim(trade,"completed",actor,command).catch(()=>{});
 const name="standing:pending:"+trade,raw=await getSecret(keys.accountID,name);assert.ok(raw);raw[0]^=1;
 await putSecrets(keys.accountID,[[name,raw]],[]);
 await owner.claim(trade,"completed",actor,command).catch(()=>{});
 assert.equal(requests.length,1);
});
test("review: definitive standing forfeiture stops repeated claim traffic",async()=>{
 const keys=deriveKeys(newPhrase()),earned=crypto.randomUUID();
 const {owner,pass}=await mint(keys,earned);
 const trade=crypto.randomUUID();
 await owner.admit({trade,role:"maker"});  // presents the earned pass
 await owner.settle({trade,role:"maker"}); // its serial is consumed by the accepted join
 void pass;
 let calls=0;const command=async()=>{calls++;throw Object.assign(new Error("forfeited"),{code:"standing_forfeit"});};
 await owner.claim(trade,"resolved",actor,command);
 await owner.claim(trade,"resolved",actor,command);
 assert.equal(calls,1);
});
