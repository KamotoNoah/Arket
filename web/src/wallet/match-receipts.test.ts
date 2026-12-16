import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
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
import { verifyMatchReceipt } from "./match-receipts";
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
    journal:new FinancialJournal(keys.accountID,keys.recovery,undefined)} as unknown as Parameters<typeof tradeSession>[0]);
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
  const commands = tradeCommands(keys,"01".repeat(32),undefined,async()=>channel,()=>assert.fail("unverified progress"));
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
  const commands=tradeCommands(keys,"01".repeat(32),undefined,async()=>channel);
  const lookup=commands.lookupReceipt(saved);
  await started;
  const details=(matchReceipt:Receipt)=>readTradeWithMatchReceipt(member.id,member.actor,async input=>{
    assert.deepEqual(input.match_receipts,[receipt.command_id]);
    const trade=await channel.send(channel.prepare("trade",input));
    return {...trade,matchReceipt};
  },()=>{});
  const transport=savedServiceAttempt(channel.prepare("command",saved.signed));
  try{
    const invalid=await details({...receipt,trade:{...receipt.trade,taker:"00".repeat(32)}});
    assert.equal(invalid.status,200);
    assert.equal("matchReceipt" in invalid,false);
    assert.deepEqual(await load(),saved);
    await writeCommand({...saved,transport},()=>{});
    await details(receipt);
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
