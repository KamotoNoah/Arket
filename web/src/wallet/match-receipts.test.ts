import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { DefaultContractHandler, identityDescriptor } from "@arkade-os/sdk";
import { sha256 } from "@noble/hashes/sha2.js";
import { earlyCancelFixture } from "../../test/early-cancel-fixture";
import { serviceUnit } from "../../test/service-unit";
import { hex, NETWORK, type Receipt } from "../protocol";
import { savedServiceAttempt } from "../service";
import { tradeCommandBytes, tradeCommandSlot } from "../trade/model";
import { read, retainMatchReceipts, writeCommand, writeMember } from "../trade/storage";
import { walletNetwork } from "./ark";
import { coordinatorRecovery, coordinatorRecoveryBytes, readTradeWithMatchReceipt } from "./coordinator-recovery";
import { FinancialJournal } from "./financial";
import { retainLiveMatchReceipt, takeDecisions, verifyMatchReceipt } from "./match-receipts";
import { recoveryBundle } from "./recovery";
import { tradeCommands, tradeSession, type SavedCommand } from "./trade-runtime";
import { RecoveryFailure } from "./types";

async function pendingMatch(t: TestContext, persist=true) {
  const f = await earlyCancelFixture("buyer","buyer");
  t.after(() => f.close());
  const { seller:keys, sellerMember:member, data } = f;
  const { command, signature } = data.takerConsent!;
  const bundle = recoveryBundle(keys.recovery,{
    domain:"arket.recovery.v2", network:NETWORK, entity:`command:${command.command_id}`, revision:1, parent:null,
    payload:{ protocol:"arket.market.v1", kind:"trade-command", member, signed:{command,signature} },
  });
  const recovery = coordinatorRecovery(keys,data.arbiter,{
    trade_id:member.id, generation:member.generation, operation_id:command.command_id,
    phase:"match", request_digest:hex(sha256(tradeCommandBytes(command))),
  },bundle);
  const storageProof = hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(recovery))));
  const saved:SavedCommand = {
    id:tradeCommandSlot(command), signed:{command,signature,recovery}, status:"pending",
  };
  if(persist)await writeCommand(saved,()=>{});
  const receipt:Receipt = { command_id:command.command_id, trade:f.initial };
  const response = (value:Receipt) => Response.json(value,{headers:{"Arket-Recovery-Receipt":storageProof}});
  return { f, saved, keys, member, receipt, response, load:()=>read<SavedCommand>("commands",saved.id) };
}

test("an exact live win is durable before the wallet skips the first status read",async t=>{
  const {member,saved,receipt,load}=await pendingMatch(t);
  const decisions=takeDecisions(()=>{});
  t.after(decisions.close);
  const retain=(value:Receipt,actor=member.actor,current=()=>{})=>
    retainLiveMatchReceipt(value,actor,current,decisions.observeMatchReceipt);
  assert.equal(await retain(receipt,"another persona"),false);
  assert.equal(await retain({...receipt,command_id:"another command"}),false);
  await assert.rejects(retain(receipt,member.actor,()=>{throw new Error("locked");}),/locked/);
  assert.equal((await load())?.status,"pending");
  assert.equal(await retain(receipt),true);
  assert.deepEqual((await load())?.receipt,receipt);
  assert.equal(await retain(receipt),false);
  const result=await decisions.status(saved,async()=>assert.fail("unexpected redundant status read"));
  assert.equal(result.state,"matched");
  assert.deepEqual(result.receipt,receipt);
});

test("live consent cannot create a missing journal command",async t=>{
  const {member,receipt,load}=await pendingMatch(t,false);
  assert.equal(await retainLiveMatchReceipt(receipt,member.actor,()=>{}),false);
  assert.equal(await load(),undefined);
});

for(const phase of ["before","reading","prepared","waiting","rechecking","recovery"])
test(`a retained Match cuts short only redundant status work (${phase})`,{timeout:10_000},async t=>{
  const {member,saved,receipt,load}=await pendingMatch(t);
  const decisions=takeDecisions(()=>{});
  t.after(decisions.close);
  const channel=serviceUnit(async()=>Response.json(receipt.trade));
  const details=()=>readTradeWithMatchReceipt(member.id,member.actor,async input=>{
    assert.deepEqual(input.match_receipts,[receipt.command_id]);
    return {...await channel.once("trade",input),matchReceipt:receipt};
  },()=>{},decisions.observeMatchReceipt);
  if(phase==="before")await details();
  let release!:()=>void,done=false;
  const writer=new Promise<void>(resolve=>{release=resolve;});
  const probes:AbortSignal[]=[];
  const shown:Receipt["trade"][]=[];
  const result=decisions.status(saved,async signal=>{
    probes.push(signal!);
    if(probes.length===1&&(phase==="prepared"||phase==="waiting"||phase==="rechecking"))
      return {state:"prepared",otherWinner:false,awaitingMatch:phase==="waiting"};
    return new Promise<never>((_,reject)=>signal!.addEventListener("abort",()=>reject(signal!.reason),{once:true}));
  },phase==="recovery"?undefined:writer,trade=>shown.push(trade)).then(status=>{done=true;return status;});
  if(phase==="waiting"||phase==="rechecking"){release();await setImmediate();}
  if(phase==="prepared"){await setImmediate();assert.equal(shown.length,0);}
  if(phase!=="before")await details();
  if(phase==="before"||phase==="reading"||phase==="prepared"){
    await setImmediate();
    assert.deepEqual(shown,[receipt.trade]);
    assert.deepEqual(await load(),{...saved,status:"done",receipt});
    assert.equal(done,false);
    release();
  }
  assert.deepEqual(await result,{state:"matched",otherWinner:false,receipt});
  assert.deepEqual(shown,[receipt.trade]);
  assert.equal(probes.length,phase==="before"?0:phase==="rechecking"?2:1);
  assert.ok(probes.every(signal=>signal.aborted));
  assert.deepEqual(await load(),{...saved,status:"done",receipt});
});

test("a committed status shows the match once before the writer finishes, even when reconciliation fails",{timeout:10_000},async t=>{
  const {saved,receipt,load}=await pendingMatch(t);
  const decisions=takeDecisions(()=>{});
  t.after(decisions.close);
  let fail!:(error:Error)=>void,display!:()=>void,done=false;
  const writer=new Promise<never>((_,reject)=>{fail=reject;});
  const displayed=new Promise<void>(resolve=>{display=resolve;});
  const shown:Receipt["trade"][]=[];
  const result=decisions.status(saved,async()=>({state:"matched",otherWinner:false,receipt}),writer,
    trade=>{shown.push(trade);display();}).finally(()=>{done=true;});
  await displayed;
  assert.deepEqual(await load(),{...saved,status:"done",receipt});
  decisions.observeMatchReceipt(verifyMatchReceipt(saved,receipt));
  assert.equal(done,false);
  fail(new Error("writer refused"));
  await assert.rejects(result,/writer refused/);
  assert.deepEqual(shown,[receipt.trade]);
});

test("one retained Match is scoped to the exact operation and session and cannot mask a writer failure",async t=>{
  const {saved,receipt}=await pendingMatch(t);
  const {signed}=saved;
  const decisions=takeDecisions(()=>{});
  const row=verifyMatchReceipt(saved,receipt);
  decisions.observeMatchReceipt(row);
  const refused={state:"refused",otherWinner:false} as const;
  const read=async()=>refused;
  for(const changed of [
    {...saved,id:crypto.randomUUID()},
    {...saved,signed:{...signed,signature:"00".repeat(64)}},
    {...saved,signed:{...signed,command:{...signed.command,command_id:crypto.randomUUID()}}},
    {...saved,signed:{...signed,command:{...signed.command,payload:"{}"}}},
    {...saved,signed:{...signed,recovery:{...signed.recovery!,digest:"00".repeat(32)}}},
  ])assert.deepEqual(await decisions.status(changed,read),refused);
  await assert.rejects(decisions.status(saved,async()=>assert.fail("unnecessary probe"),Promise.reject(new Error("writer refused"))),/writer refused/);
  assert.deepEqual(await decisions.status(saved,read),refused);
  decisions.observeMatchReceipt(row);
  decisions.close();
  decisions.observeMatchReceipt(row);
  assert.deepEqual(await decisions.status(saved,read),refused);
});

test("a trade update can wake a Take but cannot replace a verified receipt or a return decision",async t=>{
  const {saved,receipt,load}=await pendingMatch(t);
  const decisions=takeDecisions(()=>{});
  t.after(decisions.close);
  let reads=0;
  const status=decisions.status(saved,async()=>{
    if(++reads===1)return {state:"prepared",awaitingMatch:true,otherWinner:false};
    return {state:"return_authorized",otherWinner:true};
  },Promise.resolve(),()=>assert.fail("unverified trade update"));
  decisions.observeMatch(receipt.trade);
  assert.deepEqual(await status,{state:"return_authorized",otherWinner:true});
  assert.equal(reads,2);
  assert.deepEqual(await load(),saved);
  await assert.rejects(decisions.status(saved,async()=>({state:"matched",otherWinner:false,
    receipt:{...receipt,command_id:crypto.randomUUID()}}),undefined,()=>assert.fail("invalid receipt")),RecoveryFailure);
  assert.deepEqual(await load(),saved);
  await decisions.status(saved,async()=>({state:"matched",otherWinner:false,receipt}));
  assert.deepEqual(await load(),{...saved,status:"done",receipt});
});

test("later trade follow-up requires an exact Match receipt even with a valid recovery signature",async t=>{
  const {f,keys,member,receipt,response,saved,load} = await pendingMatch(t);
  const {arbiter,operator,feeAddress,delay} = f.data;
  const prior = {arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,feeAddress:walletNetwork.feeAddress};
  t.after(()=>{Object.assign(walletNetwork,prior);});
  Object.assign(walletNetwork,{arbiter,signer:"02"+operator,feeAddress});
  const operatorPubkey = await f.operator.xOnlyPublicKey();
  await writeMember({...member,descriptor:await identityDescriptor(keys.bitcoin),
    params:DefaultContractHandler.serializeParams({pubKey:await keys.bitcoin.xOnlyPublicKey(),
      serverPubKey:operatorPubkey,csvTimelock:{type:"seconds",value:BigInt(delay)}})});
  const wallet = {...f.wallet,identity:keys.bitcoin,operatorPubkey,
    async signerForDescriptor(){return keys.bitcoin;},
    async advanceSigningDescriptorWatermark(){},
    async getContractManager(){return {async createContract(contract:unknown){return contract;}};}};
  let reply:Receipt = {...receipt,command_id:crypto.randomUUID()};
  const channel = serviceUnit(async(operation,options)=>{
    assert.equal(operation,"receipt");
    assert.deepEqual(JSON.parse(options.body as string),saved.signed);
    return response(reply);
  });
  channel.grant=async()=>{};
  const session=tradeSession({keys,connection:{wallet},standing:{},access:async()=>channel,capture(){},
    journal:new FinancialJournal(keys.accountID,keys.recovery)} as unknown as Parameters<typeof tradeSession>[0]);
  t.after(()=>session.close());
  await assert.rejects(session.followTrade(f.cancelled),RecoveryFailure);
  assert.deepEqual(await load(),saved);
  reply=receipt;
  assert.deepEqual(await session.followTrade(f.cancelled),f.cancelled);
  assert.deepEqual(await load(),{...saved,status:"done",receipt});
});

test("dispatch rejects another signed consent before publishing or completing the Match",async t=>{
  const {keys,receipt,response,saved,load,f} = await pendingMatch(t);
  const other = f.signed("seller","match",JSON.parse(saved.signed.command.payload));
  const wrong = {...receipt,trade:{...receipt.trade,details:JSON.stringify({...f.data,takerConsent:other})}};
  const channel = serviceUnit(async operation=>{
    assert.equal(operation,"command");
    return response(wrong);
  });
  const commands = tradeCommands(keys,"01".repeat(32),{access:async()=>channel,onReceipt:()=>assert.fail("unverified progress")});
  await assert.rejects(commands.sendReceipt(saved,true),RecoveryFailure);
  const current = await load();
  assert.equal(current?.status,"pending");
  assert.ok(current.transport);
  assert.equal(current.receipt,undefined);
  await assert.rejects(writeCommand({...saved,status:"done",receipt},()=>{}),/verified command receipt/);
  assert.deepEqual(await load(),current);
});

for(const mismatch of [false,true])
test(`a delayed ${mismatch?"mismatched":"valid"} lookup preserves the transport and Match receipt accepted by a details read`,async t=>{
  const {keys,receipt,response,saved,load,member} = await pendingMatch(t);
  // Distinct JSON encodings of the same signed terms make any overwrite visible.
  const delayed=mismatch?{...receipt,command_id:crypto.randomUUID()}:
    {...receipt,trade:{...receipt.trade,details:receipt.trade.details+"\n"}};
  let release!:()=>void, entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const waiting=new Promise<void>(resolve=>{release=resolve;});
  const channel=serviceUnit(async operation=>{
    if(operation==="trade")return Response.json(receipt.trade);
    assert.equal(operation,"receipt");
    entered();await waiting;
    return response(delayed);
  });
  const commands=tradeCommands(keys,"01".repeat(32),{access:async()=>channel});
  const lookup=commands.lookupReceipt(saved);
  await started;
  let retained=0;
  const details=(matchReceipt:Receipt)=>readTradeWithMatchReceipt(member.id,member.actor,async input=>{
    assert.deepEqual(input.match_receipts,[receipt.command_id]);
    const trade=await channel.once("trade",input);
    return {...trade,matchReceipt};
  },()=>{},()=>{retained++;});
  const transport=savedServiceAttempt(channel.prepare("command",saved.signed));
  try{
    const invalid=await details({...receipt,trade:{...receipt.trade,taker:"00".repeat(32)}});
    assert.equal(invalid.status,200);
    assert.equal("matchReceipt" in invalid,false);
    assert.equal(retained,0);
    assert.deepEqual(await load(),saved);
    await writeCommand({...saved,transport},()=>{});
    await details(receipt);
    assert.equal(retained,1);
    assert.deepEqual(await load(),{...saved,transport,status:"done",receipt});
  }finally{release();}
  if(mismatch)await assert.rejects(lookup,RecoveryFailure);
  else assert.deepEqual(await lookup,delayed);
  await assert.rejects(writeCommand(saved,()=>{}),/already has a match receipt/);
  assert.deepEqual(await load(),{...saved,transport,status:"done",receipt});
});

test("a changed command with an unchanged signature and recovery digest aborts the whole Match receipt batch",async t=>{
  const first=await pendingMatch(t),second=await pendingMatch(t,false);
  const {signed}=second.saved;
  // The command ID is not part of the local slot. A conflicting row can have
  // the same slot and still carry stale signature and recovery metadata.
  const changed={...second.saved,signed:{...signed,command:{...signed.command,command_id:crypto.randomUUID()}}};
  assert.equal(tradeCommandSlot(changed.signed.command),second.saved.id);
  await writeCommand(changed,()=>{});
  const batch=[first,second].map(({saved,receipt})=>verifyMatchReceipt(saved,receipt));
  await assert.rejects(retainMatchReceipts(batch,()=>{}),/conflicts with the saved operation/);
  assert.deepEqual(await first.load(),first.saved);
  assert.deepEqual(await second.load(),changed);
});
