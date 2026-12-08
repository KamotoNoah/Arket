import "fake-indexeddb/auto";
import {IDBFactory} from "fake-indexeddb";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {InMemoryIntentRepository,OnchainWallet,Transaction,SingleKey,VtxoScript,
 MultisigTapscript,CSVMultisigTapscript,buildOffchainTx,timelockToSequence,type OnchainProvider} from "@arkade-os/sdk";
import {bitcoinCoreFixture} from "./bitcoin-core-fixture";
import {bitcoinDisputeFixture} from "./bitcoin-dispute-fixture";
import {arkOnly} from "../src/wallet/ark";
import {deriveKeys} from "../src/wallet/keys";
import {hex} from "../src/protocol";
import {participant,checkpointTrade} from "../src/trade/model";
import type {Trade} from "../src/protocol";
import {sealBitcoinDispute,retainBitcoinDispute} from "../src/wallet/bitcoin-dispute";
import {executeBitcoinDispute} from "../src/wallet/bitcoin-dispute-execution";
import {RecoveryReplicas,decodeRecovery,terminalRecoveryRecord} from "../src/wallet/recovery";
import {queueRecovery,recoveryDigest,recoveryRecord,saveRecovery} from "../src/wallet/recovery-store";
import {localFinancialReservations} from "../src/wallet/financial";
import {financialPSBT} from "../src/wallet/psbt";
import {relayFixture} from "./relay-fixture";
import {offchainFixture} from "./offchain-fixture";

await import(new URL("../public/wasm_exec.js",import.meta.url).href);
const go=new (globalThis as any).Go();
void go.run((await WebAssembly.instantiate(await readFile(new URL("../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);
const bytes=(value:string)=>Uint8Array.from(Buffer.from(value,"hex"));
const gate=()=>{let resolve!:()=>void;return {promise:new Promise<void>(done=>resolve=done),resolve:()=>resolve()};};

test("isolated Bitcoin dispute: exact settlement, lost reply, fresh relay restore and direct onchain spend",{timeout:120000},async t=>{
 const node=await bitcoinCoreFixture();if(!node){t.skip("Set ARKET_BITCOIND to the pinned isolated Bitcoin Core 29.2 binary.");return;}
 const a=await relayFixture(),b=await relayFixture(),replicas=new RecoveryReplicas([a.url,b.url]);
 const previousDB=indexedDB,previousFetch=fetch;let restored:ReturnType<typeof deriveKeys>|undefined;
 let payoutAbort=new AbortController();
 let intents=new InMemoryIntentRepository();
 let fixture:Awaited<ReturnType<typeof bitcoinDisputeFixture>>|undefined;
 globalThis.fetch=async()=>{throw new Error("External transport disabled in isolated Bitcoin settlement acceptance.");};
 try{
  fixture=await bitcoinDisputeFixture("buyer","buyer",undefined,0,undefined,100000,false,undefined,async outputs=>{
   const [coin]=await node.rpc("listunspent",101),tx=new Transaction({version:3});
   tx.addInput({txid:coin.txid,index:coin.vout});for(const output of outputs)tx.addOutput(output);
   const funded=await node.rpc("fundrawtransaction",tx.hex,{fee_rate:1});
   const signed=await node.rpc("signrawtransactionwithwallet",funded.hex);assert.equal(signed.complete,true);
   await node.rpc("sendrawtransaction",signed.hex);await node.rpc("generatetoaddress",1,node.miner);
   return Transaction.fromRaw(bytes(signed.hex));
  });
  const f=fixture,value=structuredClone(f.value),phrase=f.phrases.buyer;let trade=structuredClone(f.trade);
  const entity=`bitcoin-outcome:${trade.id}:${recoveryDigest(value)}`,delivery=await sealBitcoinDispute(trade,value,f.arbiterSecret,"buyer");
  const unrelated=await offchainFixture(undefined,false,false,f.buyer.bitcoin),request=unrelated.request,pending=`financial:${financialPSBT(request.signedArkTx).id}:submit`;
  await queueRecovery(f.buyer.accountID,f.buyer.recovery,pending,{stage:"submit",request});
  await retainBitcoinDispute(trade,delivery,f.buyer,()=>{});
  const saved=(await recoveryRecord(f.buyer.accountID,entity))!,originalPending=(await recoveryRecord(f.buyer.accountID,pending))!;
  const context=await queueRecovery(f.buyer.accountID,f.buyer.recovery,`trade-context:${trade.id}`,{kind:"trade-context",trade:checkpointTrade(trade)},false);
  await replicas.checkpoint(context.event,context.parts);
  await replicas.checkpoint(originalPending.event,originalPending.parts);
  const before=await localFinancialReservations(f.buyer.accountID,f.buyer.recovery);
  assert.equal(before.length,1);assert.equal(terminalRecoveryRecord(decodeRecovery(f.buyer.recovery,saved.event,saved.parts)),false);
  const candidates=new Set([f.parent.id,f.child.id]),broadcasts:string[][]=[];
  let loseReply=true,recovering=false;const observedPending=gate();
  const read=async(id:string)=>{
   try{return await node.rpc("getrawtransaction",id,true);}
   catch(error){if(/No such mempool or blockchain transaction/.test(String(error)))throw Object.assign(Error("Missing fixture transaction"),{status:404});throw error;}
  };
  const provider:OnchainProvider={...arkOnly,async getCoins(){return [];},async getFeeRate(){return 1;},
   async getChainTip(){const tip=await node.rpc("getblockchaininfo");return {height:tip.blocks,time:tip.mediantime,hash:tip.bestblockhash};},
   async getRawTransaction(id){return bytes((await read(id)).hex);},
   async getTxStatus(id){const tx=await read(id);if(!tx.confirmations){if(recovering&&id===f.parent.id)observedPending.resolve();return {confirmed:false};}
    const block=await node.rpc("getblockheader",tx.blockhash),previous=await node.rpc("getblockheader",block.previousblockhash);
    return {confirmed:true,blockHeight:block.height,blockTime:previous.mediantime};},
   async getTxOutspends(id){
    const tx=await read(id),observed=await Promise.all([...candidates].map(async point=>{try{return await read(point);}catch(error){if((error as {status?:number}).status===404)return;throw error;}}));
    return Promise.all(tx.vout.map(async(_:unknown,index:number)=>{
     if(await node.rpc("gettxout",id,index,true))return {spent:false};
     const spender=observed.find(value=>value?.vin.some((input:any)=>input.txid===id&&input.vout===index));
     if(!spender)throw Error("Fixture cannot identify an actually spent output.");
     return {spent:true,txid:spender.txid,vin:spender.vin.findIndex((input:any)=>input.txid===id&&input.vout===index),status:{confirmed:!!spender.confirmations}};
    }));
   },
   async broadcastTransaction(...raws){
    broadcasts.push(raws);const result=raws.length===2?await node.rpc("submitpackage",raws):await node.rpc("sendrawtransaction",raws[0]);
    if(raws.length===2){assert.equal(result.package_msg,"success",JSON.stringify(result));if(loseReply){loseReply=false;throw Error("Accepted Bitcoin package reply lost");}}

    return Transaction.fromRaw(bytes(raws[0])).id;
   },
  };
  let interruptMaturity=true;
  const execute=(keys:typeof f.buyer)=>executeBitcoinDispute({keys,trade,packageID:recoveryDigest(value),replicas,intents,provider,abort:payoutAbort,current:()=>{},progress:event=>{if(interruptMaturity&&event.status==="waiting_csv")payoutAbort.abort(Error("maturity wait interrupted"));}});
  await assert.rejects(execute(f.buyer),/maturity wait interrupted/);assert.equal(broadcasts.length,0);payoutAbort=new AbortController();interruptMaturity=false;
  const mature=async()=>{let time=(await node.rpc("getblockchaininfo")).mediantime;for(let i=0;i<12;i++){time+=512;await node.rpc("setmocktime",time+7200);await node.rpc("generatetoaddress",1,node.miner);}};
  await mature();await assert.rejects(execute(f.buyer),/reply lost/);
  assert.deepEqual((await node.rpc("getrawmempool")).sort(),[f.parent.id,f.child.id].sort());
  assert.equal(broadcasts.length,1);assert.deepEqual(broadcasts[0],[value.parent,value.child]);
  f.close();fixture=undefined;
  globalThis.indexedDB=new IDBFactory();restored=deriveKeys(phrase);intents=new InMemoryIntentRepository();
  const heads=await replicas.restore(restored.recovery);assert.ok(heads.has(entity));assert.ok(heads.has(pending));
  const recoveredContext=heads.get(`trade-context:${trade.id}`)!;
  assert.equal(recoveredContext.event.id,context.event.id);trade=recoveredContext.record.payload.trade as Trade;
  for(const [entity,head]of heads)await saveRecovery(restored.accountID,{entity,event:head.event,parts:head.parts,digest:recoveryDigest(head.record.payload),pending:0});
  assert.deepEqual(await localFinancialReservations(restored.accountID,restored.recovery),before);
  assert.equal((await recoveryRecord(restored.accountID,entity))!.event.id,saved.event.id);
  recovering=true;let complete=false;
  const completion=execute(restored).then(result=>{complete=true;return result;});
  await Promise.race([observedPending.promise,completion.then(()=>{throw Error("Payout completed before observing its pending transaction.");})]);
  assert.equal(complete,false,"an accepted reply or mempool presence is not confirmation");
  await node.rpc("generatetoaddress",1,node.miner);
  const result=await completion;assert.equal(result.observation.state,"confirmed");assert.equal(broadcasts.length,1,"restart observes the exact accepted package without another submission");
  assert.deepEqual(result.summary.awards,[{owner:"buyer",sats:66000},{owner:"seller",sats:33000},{owner:"arbiter",sats:11000}]);
  for(const [index,award]of result.summary.awards.entries())assert.equal(Math.round((await node.rpc("gettxout",result.summary.parent,index)).value*1e8),award.sats);
  assert.equal(trade.state,"disputed");assert.deepEqual(await localFinancialReservations(restored.accountID,restored.recovery),before);

  // Sign from the restored phrase, using the confirmed output as the sole coin.
  const parent=Transaction.fromRaw(bytes(value.parent)),output=parent.getOutput(0);
  const destination=participant(trade,"seller").bitcoinAddress;
  const buyerWallet=await OnchainWallet.create(restored.bitcoin,"mutinynet",{...provider,
   async getCoins(address){
    assert.equal(address,participant(trade,"buyer").bitcoinAddress);
    return [{txid:parent.id,vout:0,value:Number(output.amount),status:{confirmed:true}}];
   },
  });
  assert.equal(hex(output.script!),hex(buyerWallet.onchainP2TR.script!));
  const sent=await buyerWallet.send({address:destination,amount:60000,feeRate:1});
  await node.rpc("generatetoaddress",1,node.miner);
  const payment=await node.rpc("getrawtransaction",sent,true);
  assert.ok(payment.confirmations>0);
  assert.equal(payment.vin.length,1);
  assert.equal(payment.vin[0].txid,parent.id);
  assert.equal(payment.vin[0].vout,0);
  const sellerOutput=new Transaction();sellerOutput.addOutputAddress(destination,60000n,buyerWallet.network);
  assert.ok(payment.vout.some((out:{value:number;scriptPubKey:{hex:string}})=>
   out.scriptPubKey.hex===hex(sellerOutput.getOutput(0).script!)&&Math.round(out.value*1e8)===60000));
  assert.equal((await recoveryRecord(restored.accountID,pending))!.event.id,originalPending.event.id);
 }finally{
  payoutAbort.abort();
  fixture?.close();restored?.recovery.fill(0);restored?.coordination.fill(0);restored?.lifecycles.fill(0);
  replicas.close();await a.close();await b.close();await node.close();globalThis.indexedDB=previousDB;globalThis.fetch=previousFetch;
 }
});

// A confirmed checkpoint starts its provider reclaim CSV independently of the
// descendant's VTXO expiry or market clock. Exercise actual TRUC/BIP68 policy.
test("confirmed checkpoint: prompt descendant survives but a missed reclaim window cannot replay",{timeout:120000},async t=>{
 const node=await bitcoinCoreFixture();if(!node){t.skip("Set ARKET_BITCOIND to pinned Core 29.2.");return;}
 const previousFetch=fetch;globalThis.fetch=async()=>{throw Error("External transport disabled in checkpoint conflict fixture.");};
 try{
  const user=SingleKey.fromRandomBytes(),operator=SingleKey.fromRandomBytes(),forfeit=SingleKey.fromRandomBytes();
  const collaborative=MultisigTapscript.encode({pubkeys:[await user.xOnlyPublicKey(),await operator.xOnlyPublicKey()]}),
   userExit=CSVMultisigTapscript.encode({pubkeys:[await user.xOnlyPublicKey()],timelock:{type:"seconds",value:2048n}}),
   reclaim=CSVMultisigTapscript.encode({pubkeys:[await forfeit.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}),
   script=new VtxoScript([collaborative.script,userExit.script]),checkpointScript=new VtxoScript([reclaim.script,collaborative.script]);
  const sponsor=await OnchainWallet.create(user,"regtest",arkOnly),root=new Transaction({version:3}),[coin]=await node.rpc("listunspent",101);
  root.addInput({txid:coin.txid,index:coin.vout});
  for(let i=0;i<2;i++)root.addOutput({script:script.pkScript,amount:100000n});
  for(let i=0;i<4;i++)root.addOutput({script:sponsor.onchainP2TR.script!,amount:10000n});
  const funded=await node.rpc("fundrawtransaction",root.hex,{fee_rate:1}),signed=await node.rpc("signrawtransactionwithwallet",funded.hex);
  assert.equal(signed.complete,true);await node.rpc("sendrawtransaction",signed.hex);await node.rpc("generatetoaddress",1,node.miner);
  const funding=Transaction.fromRaw(bytes(signed.hex));
  const points=Array.from({length:funding.outputsLength},(_,i)=>i),origins=points.filter(i=>hex(funding.getOutput(i).script!)===hex(script.pkScript)),fees=points.filter(i=>hex(funding.getOutput(i).script!)===hex(sponsor.onchainP2TR.script!));
  assert.equal(origins.length,2);assert.equal(fees.length,4);
  const build=async(index:number)=>{
   const built=buildOffchainTx([{txid:funding.id,vout:origins[index],value:100000,tapTree:script.encode(),tapLeafScript:script.findLeaf(hex(collaborative.script))}],
    [{script:script.pkScript,amount:100000n}],reclaim);
   const checkpoint=await operator.sign(await user.sign(built.checkpoints[0])),descendant=await operator.sign(await user.sign(built.arkTx));
   checkpoint.finalize();descendant.finalize();
   assert.equal(hex(checkpoint.getOutput(0).script!),hex(checkpointScript.pkScript));
   const child=async(tx:Transaction,feeIndex:number)=>{
    sponsor.getCoins=async()=>[{txid:funding.id,vout:fees[feeIndex],value:10000,status:{confirmed:true}}];
    return (await sponsor.bumpAnchor(tx.hex,1))[1];
   };
   const sweep=new Transaction({version:2});sweep.addInput({txid:checkpoint.id,index:0,sequence:timelockToSequence(reclaim.params.timelock),
    witnessUtxo:{script:checkpointScript.pkScript,amount:100000n},tapLeafScript:[checkpointScript.findLeaf(hex(reclaim.script))]});
   sweep.addOutput({script:sponsor.onchainP2TR.script!,amount:99179n});const reclaimed=await forfeit.sign(sweep);reclaimed.finalize();
   return {checkpoint,descendant,reclaimed,checkpointChild:await child(checkpoint,index),descendantChild:await child(descendant,index+2)};
  };
  const late=await build(0),prompt=await build(1);
  // Both descendants are signed before either checkpoint is on chain.
  for(const value of [late,prompt])assert.equal((await node.rpc("submitpackage",[value.checkpoint.hex,value.checkpointChild])).package_msg,"success");
  const block=(await node.rpc("generatetoaddress",1,node.miner))[0],header=await node.rpc("getblockheader",block),prior=await node.rpc("getblockheader",header.previousblockhash),maturity=prior.mediantime+4096;
  const immature=(await node.rpc("testmempoolaccept",[late.reclaimed.hex]))[0];assert.equal(immature.allowed,false);assert.match(immature["reject-reason"],/non-BIP68-final/);
  assert.equal((await node.rpc("submitpackage",[prompt.descendant.hex,prompt.descendantChild])).package_msg,"success");await node.rpc("generatetoaddress",1,node.miner);
  for(let i=0;i<11;i++){await node.rpc("setmocktime",maturity-512+i*32);await node.rpc("generatetoaddress",1,node.miner);}
  const before=(await node.rpc("getblockchaininfo")).mediantime;assert.ok(before<maturity);
  assert.equal((await node.rpc("testmempoolaccept",[late.reclaimed.hex]))[0].allowed,false);
  for(let i=0;i<11;i++){await node.rpc("setmocktime",maturity+512+i*32);await node.rpc("generatetoaddress",1,node.miner);}
  const after=(await node.rpc("getblockchaininfo")).mediantime;assert.ok(after>=maturity);
  assert.equal((await node.rpc("testmempoolaccept",[late.reclaimed.hex]))[0].allowed,true);
  await node.rpc("sendrawtransaction",late.reclaimed.hex);await node.rpc("generatetoaddress",1,node.miner);
  const rejected=await node.rpc("submitpackage",[late.descendant.hex,late.descendantChild]);assert.notEqual(rejected.package_msg,"success");
  assert.match(JSON.stringify(rejected),/missing|spent/);
  assert.ok((await node.rpc("getrawtransaction",prompt.descendant.id,true)).confirmations>0);
  assert.equal((await node.rpc("gettxout",prompt.descendant.id,0,true)).value,0.001);
  assert.equal(await node.rpc("gettxout",late.checkpoint.id,0,true),"");
  assert.equal((await node.rpc("testmempoolaccept",[prompt.reclaimed.hex]))[0].allowed,false);
  console.log(JSON.stringify({fixture:"checkpoint CSV conflict",core:"29.2",checkpointOriginMtp:prior.mediantime,reclaimSeconds:4096,maturityMtp:maturity,beforeMtp:before,afterMtp:after,
   promptDescendantConfirmed:true,lateReclaimConfirmed:true,exactLateDescendantRejected:true,liveFunds:false}));
 }finally{globalThis.fetch=previousFetch;await node.close();}
});
