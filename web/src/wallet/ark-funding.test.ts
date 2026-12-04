import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {DefaultContractHandler,DefaultVtxo,DelegateContractHandler,DelegateVtxo,buildOffchainTx,identityDescriptor,type Wallet} from "@arkade-os/sdk";
import {decodePSBT,encodePSBT,offchainFixture} from "../../test/offchain-fixture";
import {labFixture} from "../dev/trade-scenes";
import {hex} from "../protocol";
import {details,fundingTargets} from "../trade/model";
import {walletNetwork,PinnedArkProvider} from "./ark";
import {escrowContract} from "./contracts";
import {FinancialJournal, finalizationObserved, journaledOffchainProvider, validateFunding} from "./financial";
import {verifySubmissionResponse} from "./psbt";
import {ProviderConfirmationRequired,WalletRefusal} from "./types";

for(const action of ["publish","take","lock"] as const)
for(const type of ["default","delegate"] as const)test(`${action} journals baseline ${type} change without stored signing metadata`,async()=>{
  const sdk=await offchainFixture(undefined,false,true),input=sdk.script as DelegateVtxo.Script;
  const {trade:sample,actor}=labFixture(action==="publish"?{scene:"draft",maker:"buyer",viewer:"buyer"}:
    {scene:"buyer-funded",maker:"seller",viewer:action==="take"?"buyer":"seller"});
  const terms=details(sample);
  const trade={...sample,id:crypto.randomUUID(),details:JSON.stringify({...terms,generation:crypto.randomUUID(),
    operator:hex(sdk.operatorKey),directFunding:{fundingWindow:5400},
    ...(action==="take"?{locks:terms.locks.filter(lock=>lock.role==="maker_bond")}:{})})};
  const targets=fundingTargets(trade,actor).map((target,vout)=>({...target,vout}));
  const changeIndex=targets.length;
  const baseline=await identityDescriptor(sdk.identity);
  const stop=new WalletRefusal("Fixture stopped at the journal before disclosure.");
  let writes=0;
  const journal={operations:new Map(),phase:async()=>({}),prepareFunding:async(request:Parameters<typeof validateFunding>[0],funding:Parameters<typeof validateFunding>[1])=>{
    writes++;
    validateFunding(request,funding);
    assert.equal(funding.trade?.action,action);
    assert.deepEqual(funding.owned,[changeIndex]);
    assert.equal(funding.contracts?.[0]?.descriptor,baseline);
    throw stop;
  }} as unknown as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork.url,()=>journal,"fixture",{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never);
  const otherKey=await sdk.operatorIdentity.xOnlyPublicKey();
  const scripts=[input.options.pubKey,otherKey].map(pubKey=>{
    const options={...input.options,pubKey};
    return type==="delegate"
      ? {script:new DelegateVtxo.Script(options),params:DelegateContractHandler.serializeParams(options)}
      : {script:new DefaultVtxo.Script(options),params:DefaultContractHandler.serializeParams(options)};
  });
  const rows=[{type:"delegate",script:hex(input.pkScript),params:DelegateContractHandler.serializeParams(input.options),
    address:input.address("tark",sdk.operatorKey).encode()},...scripts.map(({script,params})=>({
    type,script:hex(script.pkScript),params,address:script.address("tark",sdk.operatorKey).encode(),
  }))];
  for(const [index,{script:change}] of scripts.entries()){
    const built=buildOffchainTx(sdk.inputs,[
      {script:escrowContract(targets[0].binding).pkScript,amount:BigInt(targets[0].value)},
      {script:change.pkScript,amount:BigInt(sdk.inputs[0].value-targets[0].value)},
    ],sdk.serverUnrollScript);
    const tx=encodePSBT(await sdk.identity.sign(built.arkTx));
    provider.wallet={
      identity:sdk.identity,network:{hrp:"tark"},offchainTapscript:change,operatorPubkey:sdk.operatorKey,
      defaultContractScript:hex(change.pkScript),
      isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
      contractRepository:{getContractsPage:async({script}: {script:string[]})=>({items:rows.filter(row=>script.includes(row.script))})},
      getSpendableVtxos:async()=>[{value:sdk.inputs[0].value,expiresAt:new Date(Date.now()+7*86400000)}],
      send:()=>provider.submitTx(tx,built.checkpoints.map(encodePSBT)),
    } as unknown as Wallet;
    await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,targets,action,action==="take"?{new:true}:undefined),
      index===0?error=>error===stop:/funding change needs its public SDK signing descriptor/);
  }
  assert.equal(writes,1);
});

test("observes and retries an 80-input publication with the larger SDK-signed response", async()=>{
  const sdk=await offchainFixture(undefined,false,true);
  const {trade:sample,actor}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"});
  const trade={...sample,id:crypto.randomUUID(),details:JSON.stringify({...details(sample),generation:crypto.randomUUID(),operator:hex(sdk.operatorKey)})};
  const [target]=fundingTargets(trade,actor);
  const inputs=Array.from({length:80},()=>({...sdk.inputs[0],
    txid:hex(crypto.getRandomValues(new Uint8Array(32))),value:1000}));
  const script=escrowContract(target.binding).pkScript;
  const built=buildOffchainTx(inputs,[{script,amount:BigInt(target.value)},
    {script:sdk.script.pkScript,amount:80000n-BigInt(target.value)}],sdk.serverUnrollScript);
  const request={signedArkTx:encodePSBT(await sdk.identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(encodePSBT)};
  assert.ok(request.signedArkTx.length<60_000);
  const account=crypto.randomUUID(),key=crypto.getRandomValues(new Uint8Array(32));
  const journal=new FinancialJournal(account,key,undefined);
  await journal.prepare(built.arkTx.id,{stage:"submit",request,protocol:"arket.market.v1"});
  const operator=hex(sdk.operatorKey);
  let observed=false;
  const observe:Parameters<typeof journaledOffchainProvider>[4]=(saved,response)=>finalizationObserved({
    getVtxos:async()=>({vtxos:observed ? [
      {txid:response.arkTxid,vout:0,value:target.value,script:hex(script)},
      {txid:response.arkTxid,vout:1,value:80000-target.value,script:hex(sdk.script.pkScript)},
    ] as Awaited<ReturnType<Wallet["indexerProvider"]["getVtxos"]>>["vtxos"]:[]}),
  },saved,response,operator);
  const transport=(owner:FinancialJournal)=>journaledOffchainProvider(sdk.transport,owner,async()=>{},
    async()=>assert.fail("The durable receipt should avoid provider reconciliation."),observe,sdk.transport);
  const response=await transport(journal).submitTx(request.signedArkTx,request.checkpointTxs);
  assert.ok(response.finalArkTx.length>60_000);
  verifySubmissionResponse(request,response,operator);
  const finalCheckpoints=await Promise.all(response.signedCheckpointTxs.map(async cp=>encodePSBT(await sdk.identity.sign(decodePSBT(cp)))));
  const reopened=new FinancialJournal(account,key,undefined),retry=transport(reopened);
  assert.deepEqual(await retry.submitTx(request.signedArkTx,request.checkpointTxs),response);
  await assert.rejects(retry.finalizeTx(response.arkTxid,finalCheckpoints),ProviderConfirmationRequired);
  observed=true;
  const restored=new FinancialJournal(account,key,undefined);
  await transport(restored).finalizeTx(response.arkTxid,finalCheckpoints);
  assert.equal(restored.operations.get(response.arkTxid)?.status,"observed");
  assert.equal(sdk.calls.submit.length,1);
  assert.equal(sdk.calls.finalize.length,1);
});
