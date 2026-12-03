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
  Intent,
  matchServerCheckpoints,
  MultisigTapscript,
  RestArkProvider,
  SingleKey,
  Transaction,
  verifyTapscriptSignatures,
  type SendParams,
  type ArkadeInfo,
  type Wallet,
  DefaultVtxo,
  VHTLCV2ContractHandler,
  contractSigner,
} from "@arkade-os/sdk";
import { escrowScript, makerBondScript } from "./contracts";
import {lightningSendContract,pushRefundWithoutReceiver,requestLightningSend,LIGHTNING_SEND_PAIR} from "@arkade-os/swap/protocol";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {fixtureInvoice} from "../../test/lightning-fixture";
import {lightningInvoice} from "./invoice";
import { hex } from "../protocol";

const vector = JSON.parse(
  readFileSync(new URL("../../../api/vectors.json", import.meta.url), "utf8"),
);
const unhex = (value: string) => new Uint8Array(Buffer.from(value, "hex"));

test("public Lightning send verifies its quote, persists public refund locators and reconstructs the same contract without funding",async t=>{
  const sender=SingleKey.fromRandomBytes(),server=SingleKey.fromRandomBytes(),solver=SingleKey.fromRandomBytes(),emulator=SingleKey.fromRandomBytes();
  const senderKey=await sender.xOnlyPublicKey(),serverKey=await server.xOnlyPublicKey(),solverKey=await solver.xOnlyPublicKey();
  const refundScript=new DefaultVtxo.Script({pubKey:senderKey,serverPubKey:serverKey,csvTimelock:{type:"seconds",value:2048n}});
  const address=new ArkAddress(serverKey,refundScript.pkScript.slice(2),"tark").encode();
  let writes=0,quotes=0,forged=false;
  t.mock.method(sender,"sign",async()=>{throw new Error("A quote must not add Bitcoin spending signatures.");});
  const wallet={identity:sender,async getAddress(){return address;},async getOperatorInfo(){return info;},async getContractManager(){return {async createContract(){writes++;}};}} as unknown as Wallet;
  const info={...arkFixtureInfo(),signerPubkey:"02"+hex(serverKey)};
  t.mock.method(globalThis,"fetch",async(input:RequestInfo|URL)=>{
    assert.equal(new URL(String(input)).pathname,"/v1/info");return Response.json(info);
  });
  const invoice=lightningInvoice(fixtureInvoice("20".repeat(32),10000));
  const transport={async requestQuote(payload:Record<string,unknown>){
    quotes++;const p=payload.profile as {client_refund_pubkey:string;refund_address:string},now=Math.floor(Date.now()/1000),refund=now+10800;
    const receiverPkScript=new Uint8Array([0x51,0x20,...solverKey]);
    const script=lightningSendContract({solverPubkey:solverKey,senderPubkey:unhex(p.client_refund_pubkey),operatorPubkey:serverKey,
      paymentHash:invoice.paymentHash,refundLocktime:refund,claimDelay:2048,refundWithoutReceiverDelay:16384,
      emulatorPubkey:await emulator.xOnlyPublicKey(),refundPkScript:ArkAddress.decode(p.refund_address).pkScript,receiverPkScript});
    return {v:1 as const,type:"rfq_quote" as const,rfq_id:String(payload.rfq_id),pair:LIGHTNING_SEND_PAIR,
      solver_pubkey:hex(solverKey),from_amount:10100,to_amount:10000,valid_until:now+300,refund_locktime:refund,
      profile:{receiver_pk_script:hex(receiverPkScript),refund_without_receiver_delay:16384,
        lockup_address:forged?address:new ArkAddress(serverKey,script.pkScript.slice(2),"tark").encode()}};
  },async status(){return null;},async close(){}};
  const quote=await requestLightningSend(wallet,transport,{invoice,emulatorPubkey:"02"+hex(await emulator.xOnlyPublicKey())});
  assert.equal(quote.fundAmount,10100);assert.equal(writes,1);assert.equal(quotes,1);
  const saved=JSON.parse(JSON.stringify({params:VHTLCV2ContractHandler.serializeParams(quote.script.options),descriptor:quote.secrets.descriptor,
    address:quote.address,refundAddress:quote.refundAddress,validUntil:quote.quote.valid_until}));
  const restored=VHTLCV2ContractHandler.createScript(saved.params),signer=await contractSigner(wallet,saved.descriptor);
  assert.equal(hex(restored.pkScript),hex(ArkAddress.decode(saved.address).pkScript));
  assert.equal(hex(await signer.xOnlyPublicKey()),hex(restored.options.sender));
  assert.equal(hex(restored.options.nonInteractiveParameters!.senderPkScript),hex(ArkAddress.decode(saved.refundAddress).pkScript));
  forged=true;
  await assert.rejects(requestLightningSend(wallet,transport,{invoice,emulatorPubkey:"02"+hex(await emulator.xOnlyPublicKey())}));
  assert.equal(writes,1,"a forged lockup cannot be registered or funded");
});

test("public Lightning refund sets exact CLTV but has no authoritative maturity preflight",async()=>{
  const [sender,receiver,server,emulator]=Array.from({length:4},()=>SingleKey.fromRandomBytes());
  const refundLocktime=Math.floor(Date.now()/1000)-60,chainMTP=refundLocktime-3600;
  const senderKey=await sender.xOnlyPublicKey(),serverKey=await server.xOnlyPublicKey();
  const script=lightningSendContract({senderPubkey:senderKey,solverPubkey:await receiver.xOnlyPublicKey(),operatorPubkey:serverKey,
    emulatorPubkey:await emulator.xOnlyPublicKey(),paymentHash:"10".repeat(32),refundLocktime,claimDelay:2048,refundWithoutReceiverDelay:8192,
    receiverPkScript:new Uint8Array([0x51,0x20,...await receiver.xOnlyPublicKey()]),refundPkScript:new Uint8Array([0x51,0x20,...senderKey])});
  let submits=0,finalizes=0;
  const checkpoint=CSVMultisigTapscript.encode({pubkeys:[serverKey],timelock:{type:"seconds",value:4096n}});
  await assert.rejects(pushRefundWithoutReceiver({async getInfo(){return {checkpointTapscript:hex(checkpoint.script),network:"regtest",forfeitPubkey:"02"+hex(serverKey)} as ArkadeInfo;},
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
  const keys = vector.contract.keys.map(unhex);
  const escrow = escrowScript(keys[0], keys[1], keys[2], keys[3], {
    type: "seconds",
    value: 86_016n,
  });
  assert.equal(hex(escrow.pkScript), vector.contract.pk_script);
  assert.deepEqual(escrow.scripts.map(hex), vector.contract.leaves);
  assert.equal(escrow.exitPaths().length, 3);
  const bond = makerBondScript(keys[0], keys[2], keys[3], {
    type: "seconds",
    value: 86_016n,
  });
  assert.equal(hex(bond.pkScript), vector.contract.maker_bond_pk_script);
  assert.equal(bond.scripts.length, 2);
  assert.throws(() =>
    escrowScript(keys[0], keys[0], keys[2], keys[3], {
      type: "seconds",
      value: 86_016n,
    }),
  );
});

test("SDK builds/signs exact escrow and checkpoint bytes; altered payout fails verification", async () => {
  const [buyer, seller, arbiter, operator] = Array.from({ length: 4 }, () =>
    SingleKey.fromRandomBytes(),
  );
  const keys = await Promise.all(
    [buyer, seller, arbiter, operator].map((k) => k.xOnlyPublicKey()),
  );
  const script = escrowScript(keys[0], keys[1], keys[2], keys[3], {
    type: "seconds",
    value: 86_016n,
  });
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
  assert.equal(typeof RestArkProvider.prototype.getPendingTxs, "function");
  const proof = Intent.create(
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
