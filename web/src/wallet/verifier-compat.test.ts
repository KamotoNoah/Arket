import {test} from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {OnchainWallet,SingleKey,Transaction,P2A,serializeExitPackage} from "@arkade-os/sdk";
import {offchainFixture} from "../../test/offchain-fixture";
import {ownedExit} from "../../test/owned-exit-fixture";
import {escrowExitFixture} from "../../test/escrow-exit-fixture";
import {prepareEscrowExit} from "./escrow-exit";
import {readExitPackage} from "./exit";
import {arkOnly} from "./ark";

type Verify=(pkg:string,roots:string,preserve:boolean)=>boolean;
const runtime=globalThis as typeof globalThis & {arketVerifyExitForNetwork?:(...args:[...Parameters<Verify>,string])=>boolean;Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
async function load(directory:URL){
  await import(new URL("wasm_exec.js",directory).href);
  Reflect.deleteProperty(runtime,"arketVerifyExitForNetwork");
  const go=new runtime.Go();
  void go.run((await WebAssembly.instantiate(await readFile(new URL("exit-verify.wasm",directory)),go.importObject)).instance);
  assert.ok(runtime.arketVerifyExitForNetwork,"verifier did not register");
  return runtime.arketVerifyExitForNetwork;
}
const candidate=await load(new URL("../../public/",import.meta.url));
const referenceDir=process.env.ARKET_TEST_REFERENCE_VERIFIER;
const reference=referenceDir?await load(pathToFileURL(resolve(referenceDir)+"/")):undefined;
const verify:Verify=(...args)=>{
  const verdict=candidate(...args,"mutinynet");
  if(reference)assert.equal(verdict,reference(...args,"mutinynet"),"verifier differs from standard Go");
  return verdict;
};
test("same Go/WASM graph boundary preserves valid/invalid ordinary and escrow vectors under public v2",async()=>{
  const sdk=await offchainFixture(),ordinary=(await ownedExit(sdk)).value,escrow=await escrowExitFixture();
  const preserved=await prepareEscrowExit(escrow.wallet,escrow.request,escrow.reader,readExitPackage(ordinary).sweepAddress);
  for(const value of [ordinary,preserved]){
    const preserve=value.kind==="escrow";assert.equal(verify(value.package,JSON.stringify(value.roots),preserve),true);
    assert.equal(candidate(value.package,JSON.stringify(value.roots),preserve,"mainnet"),false,"wrong deployment");
    for(const mutation of ["target","missing-root","missing-step","signature","unsigned","duplicate","destination"]){
      const pkg=readExitPackage(value),roots={...value.roots};
      if(mutation==="target")pkg.vtxos[0].value!++;
      if(mutation==="missing-root")delete roots[Object.keys(roots)[0]];
      if(mutation==="missing-step")pkg.steps=[];
      if(mutation==="duplicate")pkg.steps.push(pkg.steps[0]);
      if(mutation==="destination")pkg.sweepAddress="invalid";
      if(mutation==="signature"||mutation==="unsigned"){
        const step=pkg.steps[0],encoded=step.kind==="bump"?step.parentHex:step.kind==="sweep"?step.hex:"";
        const tx=Transaction.fromRaw(Uint8Array.from(Buffer.from(encoded,"hex"))),witness=tx.getInput(0).finalScriptWitness!;
        if(mutation==="signature")witness[0][0]^=1;tx.updateInput(0,{finalScriptWitness:mutation==="unsigned"?undefined:witness},true);
        if(step.kind==="bump")step.parentHex=tx.hex;else if(step.kind==="sweep")step.hex=tx.hex;
      }
      const encoded=serializeExitPackage(pkg);assert.equal(verify(encoded,JSON.stringify(roots),preserve),false,mutation);
    }
  }
});
test("normal WASM verifies P2A plus fee signatures with standard flags",async()=>{
  const key=SingleKey.fromRandomBytes(),wallet=await OnchainWallet.create(key,"mutinynet",arkOnly);
  const root=new Transaction();root.addInput({txid:"01".repeat(32),index:0});root.addOutput({script:wallet.onchainP2TR.script!,amount:10000n});
  const parent=new Transaction({version:3});parent.addInput({txid:root.id,index:0,witnessUtxo:{script:wallet.onchainP2TR.script!,amount:10000n},tapInternalKey:await key.xOnlyPublicKey()});
  parent.addOutput({script:wallet.onchainP2TR.script!,amount:10000n});parent.addOutput(P2A);const signed=await key.sign(parent,[0]);signed.finalize();
  const coin=new Transaction();coin.addInput({txid:"02".repeat(32),index:0});coin.addOutput({script:wallet.onchainP2TR.script!,amount:10000n});
  const sponsor=await OnchainWallet.create(key,"mutinynet",{...arkOnly,async getCoins(){return [{txid:coin.id,vout:0,value:10000,status:{confirmed:true}}];}});
  const [,encoded]=await sponsor.bumpAnchor(signed.hex,1),child=Transaction.fromRaw(Uint8Array.from(Buffer.from(encoded,"hex"))),point=`${child.id}:0`;
  const pkg={version:1 as const,mode:"graph" as const,network:"mutinynet" as const,createdAt:0,feeRate:1,sweepAddress:wallet.address,
    totals:{txCount:1,totalFeeSats:1,fundingRequiredSats:1,recoveredSats:Number(child.getOutput(0).amount)},vtxos:[{outpoint:point,value:Number(child.getOutput(0).amount)}],
    steps:[{kind:"bump" as const,parentTxid:child.id,parentHex:encoded,forVtxos:[point]}]};
  const roots={[signed.id]:signed.hex,[coin.id]:coin.hex},graph=serializeExitPackage(pkg);
  assert.equal(verify(graph,JSON.stringify(roots),true),true);
  const witness=child.getInput(1).finalScriptWitness!;witness[0][0]^=1;child.updateInput(1,{finalScriptWitness:witness},true);pkg.steps[0].parentHex=child.hex;
  assert.equal(verify(serializeExitPackage(pkg),JSON.stringify(roots),true),false,"fee input is still verified");

});
test("bounded signature reuse keeps full WASM graph checks across 214 shared ancestors",async t=>{
  const key=SingleKey.fromRandomBytes(),wallet=await OnchainWallet.create(key,"mutinynet",arkOnly),pubkey=await key.xOnlyPublicKey();
  const root=new Transaction();root.addInput({txid:"01".repeat(32),index:0});root.addOutput({script:wallet.onchainP2TR.script!,amount:1000000n});
  const parents:Transaction[]=[];let previous=root;
  for(let i=0;i<214;i++){
    const tx=new Transaction({version:2}),output=previous.getOutput(0);
    tx.addInput({txid:previous.id,index:0,witnessUtxo:{amount:output.amount!,script:output.script!},tapInternalKey:pubkey});
    tx.addOutput({script:wallet.onchainP2TR.script!,amount:1000000n-BigInt((i+1)*100)});
    previous=await key.sign(tx);previous.finalize();parents.push(previous);
  }
  const point=previous.id+":0",pkg={version:1 as const,mode:"graph" as const,network:"mutinynet" as const,createdAt:0,feeRate:1,sweepAddress:wallet.address,
    totals:{txCount:214,totalFeeSats:21400,fundingRequiredSats:0,recoveredSats:Number(previous.getOutput(0).amount)},
    vtxos:[{outpoint:point,value:Number(previous.getOutput(0).amount)}],steps:parents.map(tx=>({kind:"bump" as const,parentTxid:tx.id,parentHex:tx.hex,forVtxos:[point]}))};
  const encoded=serializeExitPackage(pkg),roots=JSON.stringify({[root.id]:root.hex});
  {
    const name="normal public v2";
    const samples:number[]=[],memoryBefore=process.memoryUsage(),cpu=process.cpuUsage();
    for(let i=0;i<8;i++){
      const started=performance.now();assert.equal(verify(encoded,roots,true),true);samples.push(+(performance.now()-started).toFixed(2));
    }
    for(const mutation of ["signature","witness","transaction","amount","destination"]){
      const changed=structuredClone(pkg),tx=parents[107].clone();
      if(mutation==="signature"||mutation==="witness"){
        const witness=tx.getInput(0).finalScriptWitness!;
        if(mutation==="signature")witness[0][0]^=1;else witness.push(Uint8Array.of(1));
        tx.updateInput(0,{finalScriptWitness:witness},true);changed.steps[107].parentHex=tx.hex;
      }
      if(mutation==="transaction"){tx.updateOutput(0,{amount:tx.getOutput(0).amount!-1n},true);changed.steps[107].parentHex=tx.hex;}
      if(mutation==="amount")changed.vtxos[0].value++;
      if(mutation==="destination")changed.sweepAddress="invalid";
      assert.equal(verify(serializeExitPackage(changed),roots,true),false,mutation);
    }
    const used=process.cpuUsage(cpu),after=process.memoryUsage();
    t.diagnostic(JSON.stringify({fixture:"214 shared ancestor signatures",verifier:name,ancestors:214,signatureCacheEntries:1024,
      samplesMs:samples,cpuMs:(used.user+used.system)/1000,packageBytes:encoded.length,heapBefore:memoryBefore.heapUsed,heapAfter:after.heapUsed,
      rssBefore:memoryBefore.rss,rssAfter:after.rss,memory:"process samples include the WASM instance, not peak/cache-only memory",liveNetwork:false}));
  }
});
