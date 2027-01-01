import { CSVMultisigTapscript, OnchainWallet, Transaction, serializeExitPackage, timelockToSequence } from "@arkade-os/sdk";
import { arkOnly } from "../src/wallet/ark";
import type { ExitMaterial } from "../src/wallet/exit";
import { hex } from "../src/protocol";
import { offchainFixture } from "./offchain-fixture";

export async function startExitVerifier(){
  await import(new URL("../public/wasm_exec.js",import.meta.url).href);
  const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
  const go=new runtime.Go();
  const {readFile}=await import("node:fs/promises");
  void go.run((await WebAssembly.instantiate(await readFile(new URL("../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);
}

export async function ownedExit(sdk:Awaited<ReturnType<typeof offchainFixture>>,root=sdk.root,destination?:string) {
  destination??=(await OnchainWallet.create(sdk.identity,"mutinynet",arkOnly)).address;
  const input={txid:root.id,vout:0,script:hex(sdk.script.pkScript),value:150000n};
  const leaf=CSVMultisigTapscript.encode({pubkeys:[await sdk.identity.xOnlyPublicKey()],timelock:{type:"seconds",value:86016n}});
  const sweep=new Transaction({version:2});
  sweep.addInput({txid:input.txid,index:input.vout,sequence:timelockToSequence(leaf.params.timelock),
    witnessUtxo:{script:sdk.script.pkScript,amount:input.value},tapLeafScript:[sdk.script.findLeaf(hex(leaf.script))]});
  sweep.addOutputAddress(destination,149000n,{bech32:"tb",pubKeyHash:111,scriptHash:196,wif:239});
  const signed=await sdk.identity.sign(sweep);signed.finalize();
  const chained=root===sdk.root && sdk.anchor;
  const value:ExitMaterial={kind:"exit",outpoint:`${input.txid}:${input.vout}`,script:input.script,value:Number(input.value),roots:{[(chained || root).id]:(chained || root).hex},
    package:serializeExitPackage({version:1,mode:"graph",network:"mutinynet",createdAt:Date.now(),feeRate:1,sweepAddress:destination,
      totals:{txCount:1,totalFeeSats:1000,fundingRequiredSats:0,recoveredSats:149000},vtxos:[{outpoint:`${input.txid}:${input.vout}`,value:Number(input.value)}],
      steps:[...(chained ? [{kind:"bump" as const,parentTxid:root.id,parentHex:root.hex,forVtxos:[valuePoint(root.id)]}] : []),
        {kind:"sweep",vtxo:`${input.txid}:${input.vout}`,txid:signed.id,hex:signed.hex,dependsOnTxid:input.txid,delay:{type:"seconds",value:86016}}]})};
  return {value,destination};
}
const valuePoint=(id:string)=>`${id}:0`;
