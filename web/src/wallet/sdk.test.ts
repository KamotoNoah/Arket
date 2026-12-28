import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ArkAddress,
  Batch,
  SettlementEventType,
  type SettlementEvent,
  buildOffchainTx,
  CSVMultisigTapscript,
  Proof,
  matchServerCheckpoints,
  MultisigTapscript,
  RestOperatorProvider,
  SingleKey,
  Transaction,
  verifyTapscriptSignatures,
  type SendParams,
  type OperatorInfo,
  ArkadeContractHandler,
  collectContracts,
  contractSigner,
} from "@arkade-os/sdk";
import { escrowContract,escrowOutput,escrowRecipient,escrowScript } from "./contracts";
import {pushRefundWithoutReceiver} from "@arkade-os/swap/protocol";
import {fixtureHtlc,fixtureInvoice} from "../../test/lightning-fixture";
import {fixtureHtlcVersion} from "../../test/swap-record";
import {swapClientFixture} from "../../test/swap-client-fixture";
import { hex } from "../protocol";

const vector = JSON.parse(
  readFileSync(new URL("../../../api/vectors.json", import.meta.url), "utf8"),
);
function escrowBinding([buyer,seller,arbiter,operator]:string[]){
  return {tradeID:crypto.randomUUID(),generation:crypto.randomUUID(),role:"maker_bond",maker:"buyer",owner:"buyer",
    keys:{buyer,seller,arbiter,operator},delaySeconds:86_016} as const;
}

test("public Lightning send verifies its quote and restores the exact refund contract before submission",async t=>{
  const f=await swapClientFixture(t,"prepared",true),address=await f.wallet.getAddress();
  const script=hex(ArkAddress.decode(address).pkScript);
  f.setCoins([{...f.coins[0],txid:"dd".repeat(32),script,contractScript:script,value:50000}]);
  await f.wallet.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});await f.start();
  const transport=f.solver.transport,request=transport.requestQuote.bind(transport);
  let refundAddress="",corrupt:"address"|"amount"|"version"|undefined;
  t.mock.method(transport,"requestQuote",async(payload:Record<string,unknown>)=>{
    refundAddress=(payload.profile as {refund_address:string}).refund_address;
    const reply=await request(payload);
    if(corrupt==="address")reply.profile.lockup_address=address;
    if(corrupt==="amount")reply.profile.amount="9999";
    if(corrupt==="version")delete reply.contract_version;
    return reply;
  });
  const signing=t.mock.method(f.wallet.identity,"sign");
  for(const [i,field] of (["address","amount","version"] as const).entries()){
    corrupt=field;
    const hash=String(21+i).repeat(32);
    await assert.rejects(f.client.quote({to:fixtureInvoice(hash,10000)}));
    const rejected=f.solver.quotes.get(hash)!.script;
    assert.equal((await collectContracts(f.wallet.contractRepository,{script:hex(rejected)})).length,0);
  }
  corrupt=undefined;
  const to=fixtureInvoice("20".repeat(32),10000);
  const quote=await f.client.quote({to});
  assert.equal(quote.give.amount,10100n);
  assert.equal(quote.take.amount,10000n);
  assert.equal(signing.mock.callCount(),0,"quoting must not sign a Bitcoin spend");
  assert.equal(f.sdk.calls.submit.length,0);
  assert.equal(await f.store.getSwapRecord(quote.id),undefined);
  await assert.rejects(f.client.accept(quote),/fixture storage unavailable at prepared/);
  const saved=JSON.parse(JSON.stringify(await f.record(quote.id)));
  assert.equal(saved.contractVersion,fixtureHtlcVersion);
  const restored=ArkadeContractHandler.createScript(saved.lockupParams);
  const signer=await contractSigner(f.wallet,saved.profile.signer.signingDescriptor);
  assert.equal(hex(restored.pkScript),hex(ArkAddress.decode(saved.lockupAddress).pkScript));
  assert.deepEqual(restored.args.sender,await signer.xOnlyPublicKey());
  assert.deepEqual(restored.args.senderScript,ArkAddress.decode(refundAddress).pkScript.slice(2));
  assert.equal(restored.args.minClaimSat,10100n);
  assert.equal(restored.args.claimFeeCapSat,0n);
  assert.equal(f.sdk.calls.submit.length,0,"a forged or unrecorded lockup cannot be funded");
});

test("public Lightning refund sets exact CLTV but has no authoritative maturity preflight",async()=>{
  const [sender,receiver,server]=Array.from({length:3},()=>SingleKey.fromRandomBytes());
  const refundLocktime=Math.floor(Date.now()/1000)-60,chainMTP=refundLocktime-3600;
  const senderKey=await sender.xOnlyPublicKey(),serverKey=await server.xOnlyPublicKey();
  const script=fixtureHtlc({sender:senderKey,receiver:await receiver.xOnlyPublicKey(),operatorKey:serverKey,
    paymentHash:"10".repeat(32),refundLocktime,exitDelay:2048,amount:10000,
    receiverPkScript:new Uint8Array([0x51,0x20,...await receiver.xOnlyPublicKey()]),senderPkScript:new Uint8Array([0x51,0x20,...senderKey])});
  let submits=0,finalizes=0;
  const checkpoint=CSVMultisigTapscript.encode({pubkeys:[serverKey],timelock:{type:"seconds",value:4096n}});
  await assert.rejects(pushRefundWithoutReceiver({async getInfo(){return {checkpointTapscript:hex(checkpoint.script),network:"regtest",forfeitPubkey:"02"+hex(serverKey)} as OperatorInfo;},
    async submitTx(encoded){submits++;const tx=Transaction.fromPSBT(Uint8Array.from(Buffer.from(encoded,"base64")));
      assert.equal(tx.lockTime,refundLocktime);assert.ok(tx.lockTime>chainMTP);
      throw new Error("fixture operator refuses immature CLTV");},async finalizeTx(){finalizes++;}},
    {contract:script,sender,vtxos:[{txid:"01".repeat(32),vout:0,value:10000,recoverable:false}]}),/immature CLTV/);
  assert.equal(submits,1);assert.equal(finalizes,0);
});

test("SDK batch callbacks are observational; awaited finalization hooks can stop the effect", async () => {
  let release!: () => void, entered!: () => void;
  let gate = new Promise<void>(resolve => { release = resolve; });
  let started = new Promise<void>(resolve => { entered = resolve; });
  let effects = 0;
  const events = async function* (): AsyncIterableIterator<SettlementEvent> {
    yield {type:SettlementEventType.BatchStarted,id:"fixture",intentIdHashes:[],batchExpiry:604672n};
    yield {type:SettlementEventType.BatchFinalization,id:"fixture",commitmentTx:"fixture"};
    yield {type:SettlementEventType.BatchFinalized,id:"fixture",commitmentTxid:"01".repeat(32)};
  };
  const handler: Batch.Handler = {
    async onBatchStarted() {return {skip:false};},
    async onTreeSigningStarted() {return {skip:false};},
    async onTreeNonces() {return {fullySigned:true};},
    async onBatchFinalization() {effects++;},
  };
  try {
    await Batch.join(events(),handler,{skipVtxoTreeSigning:true,eventCallback:async event=>{
      if(event.type===SettlementEventType.BatchFinalization) {entered();await gate;}
    }});
    assert.equal(effects,1); // A pending backup callback did not stop the effect.
    release();await gate;
    effects=0;
    gate=new Promise<void>(resolve=>{release=resolve;});
    started=new Promise<void>(resolve=>{entered=resolve;});
    const running=Batch.join(events(),{...handler,async onBatchFinalization(){entered();await gate;effects++;}},
      {skipVtxoTreeSigning:true});
    await started;assert.equal(effects,0);
    release();await running;assert.equal(effects,1);
    await assert.rejects(Batch.join(events(),{...handler,async onBatchFinalization(){throw new Error("checkpoint interrupted");}},
      {skipVtxoTreeSigning:true}),/checkpoint interrupted/);
    assert.equal(effects,1); // A failed awaited barrier never reaches transport.
  } finally {release();}
});

test("public SDK reproduces the shared six-leaf escrow and distinct maker bond", () => {
  const binding=escrowBinding(vector.contract.keys);
  const escrow = escrowContract({...binding,paired:true});
  assert.equal(hex(escrow.pkScript), vector.contract.pk_script);
  assert.deepEqual(escrow.scripts.map(hex), vector.contract.leaves);
  assert.equal(escrow.exitPaths().length, 3);
  const bond = escrowContract({...binding,penaltyAt:vector.contract.penalty_at});
  assert.equal(hex(bond.pkScript), vector.contract.maker_bond_pk_script);
  assert.equal(bond.scripts.length, 3);
});

test("reviewed trees never share mutable SDK bytes or cache approval of a contribution",()=>{
  const binding=escrowBinding(vector.contract.keys),paired={...binding,paired:true} as const;
  const offered={...binding,penaltyAt:vector.contract.penalty_at};
  for(const [contract,expected] of [[offered,vector.contract.maker_bond_pk_script],[paired,vector.contract.pk_script]] as const){
    assert.equal(escrowScript(contract),expected);
    const reference=escrowContract(contract);
    const recipient=escrowRecipient(contract,"tark");
    assert.equal(hex(ArkAddress.decode(recipient.address).pkScript),expected);
    recipient.tapTree.fill(0);
    escrowContract(contract).scripts[0].fill(0);
    assert.deepEqual(escrowRecipient(contract,"tark").tapTree,reference.encode());
    const request={binding:contract,txid:"ab".repeat(32),vout:0,value:5000};
    assert.equal(escrowOutput(request),expected);
    assert.throws(()=>escrowOutput({...request,value:0}),/outside the trade policy/);
    assert.throws(()=>escrowScript({...contract,keys:{...contract.keys,buyer:contract.keys.operator}}),/Independent/);
    assert.throws(()=>escrowScript({...contract,owner:"seller"}),/binding/);
    assert.notEqual(escrowScript({...contract,delaySeconds:contract.delaySeconds+512}),expected);
  }
  assert.notEqual(escrowScript({...offered,penaltyAt:offered.penaltyAt+1}),vector.contract.maker_bond_pk_script);
  assert.throws(()=>escrowScript({...paired,penaltyAt:null as unknown as number}),/timelock/);
});

test("escrow rejects non-points, repeated keys, ambiguous paths and inexact exit delays",()=>{
  const binding=escrowBinding(vector.contract.keys);
  const paired={...binding,paired:true} as const;
  const offered={...binding,penaltyAt:vector.contract.penalty_at};
  for(const valid of [paired,offered]){
    for(const buyer of ["00".repeat(32),"ff".repeat(32),binding.keys.arbiter,binding.keys.operator]){
      assert.throws(()=>escrowContract({...valid,keys:{...binding.keys,buyer}}));
    }
    for(const delaySeconds of [0,511,513,65536*512,2**32+512])
      assert.throws(()=>escrowContract({...valid,delaySeconds}));
  }
  assert.throws(()=>escrowContract({...paired,penaltyAt:offered.penaltyAt}));
  assert.throws(()=>escrowContract({...paired,role:"taker_bond",owner:"seller"}));
  assert.throws(()=>escrowContract({...paired,keys:{...binding.keys,seller:binding.keys.buyer}}));
});

test("SDK builds/signs exact escrow and checkpoint bytes; altered payout fails verification", async () => {
  const [buyer, seller, arbiter, operator] = Array.from({ length: 4 }, () =>
    SingleKey.fromRandomBytes(),
  );
  const keys = await Promise.all(
    [buyer, seller, arbiter, operator].map((k) => k.xOnlyPublicKey()),
  );
  const script = escrowContract({...escrowBinding(keys.map(hex)),paired:true});
  const leaf = MultisigTapscript.encode({
    pubkeys: [keys[0], keys[1], keys[3]],
  }).script;
  const selected = {
    txid: "01".repeat(32),
    vout: 0,
    value: 150_000,
    tapTree: script.encode(),
    tapLeafScript: script.findLeaf(hex(leaf)),
  };
  const unroll = CSVMultisigTapscript.encode({
    pubkeys: [keys[3]],
    timelock: { type: "seconds", value: 86_016n },
  });
  const { arkTx, checkpoints } = buildOffchainTx(
    [selected],
    [{ script: script.pkScript, amount: 149_000n }],
    unroll,
  );
  let signed = await buyer.sign(arkTx, [0]);
  signed = await seller.sign(signed, [0]);
  signed = await operator.sign(signed, [0]);
  verifyTapscriptSignatures(signed, 0, [
    hex(keys[0]),
    hex(keys[1]),
    hex(keys[3]),
  ]);
  assert.throws(() => verifyTapscriptSignatures(signed, 0, [hex(keys[2])]));
  const checkpoint = await operator.sign(
    await seller.sign(await buyer.sign(checkpoints[0], [0]), [0]),
    [0],
  );
  const pairs = matchServerCheckpoints(
    [Buffer.from(checkpoint.toPSBT()).toString("base64")],
    checkpoints,
    "fixture",
  );
  assert.equal(pairs.length, 1);
  const changed = buildOffchainTx(
    [selected],
    [{ script: script.pkScript, amount: 148_999n }],
    unroll,
  ).arkTx;
  changed.updateInput(0, { tapScriptSig: signed.getInput(0).tapScriptSig });
  assert.throws(() => verifyTapscriptSignatures(changed, 0, [hex(keys[0])]));
  // Compile against public exact-input and multi-output send, plus pending lookup.
  const send: SendParams = {
    recipients: [
      { address: script.address("tark", keys[3]).encode(), amount: 10_000 },
      { address: script.address("tark", keys[3]).encode(), amount: 100_000 },
    ],
    selectedVtxos: [],
  };
  assert.equal(send.recipients.length, 2);
  assert.equal(ArkAddress.decode(send.recipients[0].address).hrp, "tark");
  assert.equal(typeof RestOperatorProvider.prototype.getPendingTxs, "function");
  const proof = Proof.create(
    { type: "get-pending-tx", expire_at: 0 },
    [
      {
        ...selected,
        status: { confirmed: true, isLeaf: true },
        proofTapLeafScript: selected.tapLeafScript,
        forfeitTapLeafScript: script.findLeaf(hex(script.scripts[3])),
      },
    ],
    [],
  );
  assert.ok((await buyer.sign(proof, [0, 1])).toPSBT().length > 0);
});
