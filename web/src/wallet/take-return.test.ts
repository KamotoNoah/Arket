import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import {test,type TestContext} from "node:test";
import {Transaction} from "@arkade-os/sdk";
import {serviceUnit} from "../../test/service-unit";
import {renewalConsent,tradeCryptoFixture} from "../../test/trade-fixture";
import {hex} from "../protocol";
import {fundingTarget,tradeCommandSlot,type Payout} from "../trade/model";
import {read,writeCommand} from "../trade/storage";
import {escrowContract} from "./contracts";
import {financialPSBT,psbtString} from "./psbt";
import {signTakeReturn} from "./trade";
import {tradeSession,type SavedCommand} from "./trade-runtime";

// A restored take can move from prepared to a signed return while the
// wallet is reconciling the original contribution with its writer.
async function losingTake(t:TestContext,route:"batch"|"payout"|"swept"|"automatic"){
  const f=await tradeCryptoFixture("seller",undefined,undefined,undefined,false);
  t.after(()=>f.close());
  const {buyer:keys,buyerMember:member}=f;
  const snapshot={...f.trade,state:"listed" as const,details:JSON.stringify({...f.data,locks:f.data.locks.slice(0,1)})};
  const target=fundingTarget(snapshot,member.actor);
  const tx=new Transaction(),script=escrowContract(target.binding).pkScript;
  tx.addInput({txid:"01".repeat(32),index:0});
  tx.addOutput({script,amount:BigInt(target.value)});
  const operation=tx.id,lock={txid:operation,vout:0,role:target.binding.role,script:hex(script),value:target.value};
  const payout=await signTakeReturn(f.wallet,keys,member,snapshot,[lock]);
  const signed=renewalConsent(f,"buyer","match",{operation,payout,take:{role:"buyer",rail:"ark",returnAddress:member.address},locks:[lock],
    ...(route==="batch"?{}:{returnIfOutbid:true})});
  const id=tradeCommandSlot(signed.command);
  await writeCommand({id,signed,status:"pending"},()=>{});
  const submit={stage:"submit",request:{signedArkTx:psbtString(tx)},funding:{member,snapshot}};
  const refund=financialPSBT(payout.signedArkTx),output=refund.getOutput(0);
  const batch={returned:"02".repeat(32),commitment:"03".repeat(32)};
  const returned={txid:route==="automatic"?refund.id:batch.returned,vout:0,value:Number(output.amount),script:hex(output.script!),commitmentTxIds:[batch.commitment]};
  const evidence={complete:true,settledBy:batch.commitment,observed:true};
  const events:string[]=[];
  let prepared=true,submitted=false;
  let retained:SavedCommand["takeRefresh"];
  const channel=serviceUnit(async(op,options)=>{
    const request=JSON.parse(options.body as string);
    if(op==="writer"){
      events.push("writer");
      return Response.json({device:request.command.device,fence:"1",active_operation:"",expires_at:new Date(Date.now()+120000).toISOString()});
    }
    assert.equal(op,"take");
    assert.deepEqual(request.signed,signed);
    events.push(request.phase);
    if(route==="swept"&&request.phase==="return"){
      if(!request.refresh)return Response.json({code:"take_batch_required"},{status:409});
      assert.deepEqual(request.refresh,(await read<SavedCommand>("commands",id))?.takeRefresh);
      if(!retained){retained=request.refresh;throw new Error("Lost batch return reply");}
      assert.deepEqual(request.refresh,retained);
      return Response.json(batch);
    }
    assert.equal(request.phase,"status","a return authorization is already available");
    if(prepared){prepared=false;return Response.json({state:"prepared",otherWinner:false});}
    return Response.json({state:"return_authorized",otherWinner:true,...(route==="automatic"?{}:route==="batch"?{batch}:{payout})});
  });
  channel.grant=async()=>{};
  const connection={
    wallet:{...f.wallet,indexerProvider:{
      async getVirtualTxs(ids:string[]){
        events.push("proof");
        const packets=[payout.signedArkTx,...payout.checkpointTxs].map(financialPSBT);
        assert.deepEqual(ids,packets.map(tx=>tx.id));
        return {txs:await Promise.all(packets.map(async tx=>psbtString(await f.operator.sign(tx))))};
      },
      async getVtxos({outpoints}:{outpoints:{txid:string;vout:number}[]}){
        events.push("indexer");
        if(route==="automatic"){
          assert.deepEqual(outpoints,[{txid:refund.id,vout:0}]);
          return {vtxos:evidence.observed?[returned]:[]};
        }
        if(outpoints.length===1)return {vtxos:[{...lock,isSwept:route==="swept"}]};
        assert.deepEqual(outpoints,[{txid:operation,vout:0},{txid:batch.returned,vout:0}]);
        return {vtxos:[{...lock,settledBy:evidence.settledBy},returned],page:{current:1,total:evidence.complete?1:2}};
      },
    }},
    async tradePayout(owner:typeof member,trade:typeof snapshot,approved:Payout,funding:string){
      assert.deepEqual([owner,trade,approved,funding],[member,snapshot,payout,operation]);
      events.push("submit");submitted=true;
    },
    async resume(value:string){assert.equal(value,refund.id);events.push("resume");},
  };
  const journal={operations:new Map(),invalidateFinalize(){},
    async saved(value:string){return value===operation?submit:submitted?{stage:"submit"}:undefined;},
    async phase(){return {record:{dispatch:{state:"attempted"}}};},
    async observe(value:string){return value===operation||value===refund.id&&submitted&&evidence.observed;},
  };
  async function retry(){
    const session=tradeSession({keys,connection,journal,standing:{},reservationsKnown:()=>true,
      progress(){},refresh:async()=>{},access:async()=>channel} as unknown as Parameters<typeof tradeSession>[0]);
    try{await session.action({action:"match",trade:snapshot});}finally{session.close();}
  }
  return {retry,events,evidence,returned,batch,saved:()=>read<SavedCommand>("commands",id)};
}

test("a coordinator-owned losing take needs its exact verified payout after reopen and never submits twice",async t=>{
  const f=await losingTake(t,"automatic"),original=await f.saved();
  f.evidence.observed=false;
  await assert.rejects(f.retry(),/Waiting for the exact Ark return/);
  assert.deepEqual(await f.saved(),original);
  assert.deepEqual(f.events,["status","writer","status","proof","indexer"]);
  f.events.length=0;
  f.evidence.observed=true;
  f.returned.value--;
  await assert.rejects(f.retry(),/Ark observation differs/);
  assert.deepEqual(await f.saved(),original);
  f.returned.value++;
  await f.retry();
  assert.deepEqual(f.events,["status","proof","indexer","status","proof","indexer"]);
  assert.equal((await f.saved())?.status,"rejected");
});

test("a batch receipt from the second take status goes directly to independent observation",async t=>{
  const f=await losingTake(t,"batch");
  await f.retry();
  assert.deepEqual(f.events,["status","writer","status","indexer"]);
  assert.equal((await f.saved())?.status,"rejected");
});

test("an incomplete page or mismatched batch keeps the exact take pending across reopen",async t=>{
  const f=await losingTake(t,"batch"),original=await f.saved();
  f.evidence.complete=false;
  await assert.rejects(f.retry(),/Waiting for the original batch return/);
  assert.deepEqual(await f.saved(),original);
  f.evidence.complete=true;
  f.evidence.settledBy="04".repeat(32);
  await assert.rejects(f.retry(),/Waiting for the original batch return/);
  assert.deepEqual(await f.saved(),original);
  f.evidence.settledBy=f.batch.commitment;
  f.returned.value--;
  await assert.rejects(f.retry(),/Waiting for the original batch return/);
  assert.deepEqual(await f.saved(),original);
  f.returned.value++;
  await f.retry();
  assert.equal((await f.saved())?.status,"rejected");
});

test("the second take status can supply the exact payout and a retry resumes it until observed",async t=>{
  const f=await losingTake(t,"payout");
  f.evidence.observed=false;
  await assert.rejects(f.retry(),/Waiting for the exact Ark return/);
  assert.equal((await f.saved())?.status,"pending");
  assert.deepEqual(f.events,["status","writer","status","indexer","submit"]);
  f.events.length=0;
  await assert.rejects(f.retry(),/Waiting for the exact Ark return/);
  assert.equal((await f.saved())?.status,"pending");
  assert.deepEqual(f.events,["status","writer","resume","indexer"]);
  f.events.length=0;
  f.evidence.observed=true;
  await f.retry();
  assert.equal((await f.saved())?.status,"rejected");
  assert.deepEqual(f.events,["status"]);
});

test("a swept take saves its batch approval before disclosure and retries it after a lost reply",async t=>{
  const f=await losingTake(t,"swept");
  await assert.rejects(f.retry(),/Lost batch return reply/);
  const pending=await f.saved();
  assert.equal(pending?.status,"pending");
  assert.ok(pending?.takeRefresh);
  assert.deepEqual(f.events,["status","writer","status","indexer","return","indexer","return"]);
  f.events.length=0;
  await f.retry();
  assert.deepEqual(await f.saved(),{...pending,status:"rejected"});
  assert.deepEqual(f.events,["status","return","indexer"]);
});
