import {RecoveryFailure} from "./types";
import {ownedContractHandler} from "./owned-contract";
import {ripemd160} from "@noble/hashes/legacy.js";
import {sha256} from "@noble/hashes/sha2.js";
import {
  arkade, ArkadeContractHandler, contractHandlers, collectContracts, UnifiedHTLC,
  OnchainWallet, UnilateralExit, Transaction, EsploraProvider, serializeExitPackage, deserializeExitPackage,
  type Wallet, type NormalizedExtendedVirtualCoin, type OnchainProvider, type VirtualCoin, type Identity,
} from "@arkade-os/sdk";
import { hex, unhex } from "../protocol";
import {CHAIN,NETWORK} from "../deployment";
import { decodeRecovery, type RecoveryRecord } from "./recovery";
import { recoveryRecord, recoveryDigest, queueRecovery,recoveryByOutput } from "./recovery-store";
import type { RecoveryOutbox } from "./recovery-outbox";
import {financialPSBT,selectedInputs, type Submit} from "./psbt";
import {type FinancialRecord} from "./financial";
import {validateEscrowExit, prepareEscrowExit, signedExitAncestors, captureExitAncestors} from "./escrow-exit";
import {escrowContract, type EscrowBinding, type EscrowExitRequest} from "./contracts";

export type ExitMaterial = {
  kind: "exit" | "escrow";
  source?:"boarding";
  outpoint: string;
  script: string;
  value: number;
  package: string;
  roots: Record<string, string>;
  escrow?: EscrowBinding;
  holder?:string;
  // A separate immutable atomic claim; original per-input packages stay intact.
  claim?:string;
  inputs?:{outpoint:string;script:string;value:number}[];
};
// A saved future commitment has no Bitcoin witness; another independently
// authenticated package can contain its broadcast form. Merge only that exact
// witness completion. Different signed witnesses still conflict. Root identity
// and every descendant script remain independently verified, as before.
export function mergeExitRoots(roots:Record<string,string>,incoming:Record<string,string>){
  for(const [id,raw] of Object.entries(incoming)){
    const previous=roots[id];
    if(previous===raw)continue; // Already checked in this exact local merge.
    const tx=Transaction.fromRaw(fromHex(raw));
    if(tx.id!==id)throw new Error("Recovery exit Bitcoin root identity differs.");
    if(previous){
      const saved=Transaction.fromRaw(fromHex(previous));
      if(saved.id!==id||hex(saved.unsignedTx)!==hex(tx.unsignedTx)||saved.hasWitnesses&&tx.hasWitnesses)
        throw new Error("Recovery exit has conflicting saved Bitcoin roots.");
      if(saved.hasWitnesses)continue;
    }
    roots[id]=raw;
  }
}

export const exitInputs=(value:ExitMaterial)=>value.inputs??[value];
export type OwnedExitBuilder = (coin:Pick<VirtualCoin,"txid"|"vout"|"script"|"value">,
  transactions:Map<string,Transaction>,roots:Record<string,string>,destination:string)=>Promise<ExitMaterial>;
const point = (coin: { txid: string; vout: number }) => `${coin.txid}:${coin.vout}`;
export const bitcoinExitProvider = new EsploraProvider(CHAIN.bitcoinURL);

// No refund, payout or new authorization is signed. Preserve the exact escrow
// on-chain. Replica retries use saved verified ancestors without Ark/Bitcoin.
export async function saveEscrowExit(getWallet:()=>Promise<Wallet>,account:string,key:Uint8Array,request:EscrowExitRequest,
  owner:string,destination:string,outbox:RecoveryOutbox,allowed:()=>boolean) {
  const binding=request.binding,script=hex(escrowContract(binding).pkScript);
  if(binding.keys[binding.owner]!==owner)
    throw new Error("Recovery exit is not bound to this wallet and funding generation.");
  const entity=`exit:${request.txid}:${request.vout}`;
  const existing=await savedExit(account,key,request.txid,request.vout);
  let record;
  if(existing) {
    const value=existing.value;
    if(value.kind!=="escrow" || recoveryDigest(value.escrow!)!==recoveryDigest(binding) ||
      value.outpoint!==`${request.txid}:${request.vout}` || value.value!==request.value || value.script!==script ||
      readExitPackage(value).sweepAddress!==destination)
      throw new Error("Recovery exit packages are immutable; retry the exact saved contents.");
    record=existing.saved;
  } else {
    const value=await prepareEscrowExit(await getWallet(),request,bitcoinExitProvider,destination);
    await verifyExitMaterial(value);
    if(!allowed()) throw new Error("Writer coordination: verify recovery and claim this browser before saving exit material.");
    record=await queueRecovery(account,key,entity,value);
  }
  if(record.pending) {
    if(record.entity.startsWith("financial:"))
      throw new Error("Resume the exact financial operation to finish its finalize checkpoint.");
    outbox.wake(); // Retain this enqueue even if an older drain is finishing.
    await outbox.flush();
    const saved=await recoveryRecord(account,record.entity);
    if(!saved || saved.event.id!==record.event.id || saved.pending)
      throw new Error("Recovery exit backup did not finish. Background retries will continue with the exact saved material.");
  }
}

// Dispatch reads authenticated immutable material locally. It never collects
// graphs, repeats script verification or queries Bitcoin/archive history. Only
// initial verified collection or a full validated audit installs these records.
export async function requireExitCoverage(account:string,key:Uint8Array,request:Submit,destination:string) {
  return requireExitInputs(account,key,selectedInputs(request),destination);
}
export async function requireExitInputs(account:string,key:Uint8Array,inputs:{txid:string;vout:number;script:string;value:bigint|number}[],destination:string){
  const materials:ExitMaterial[]=[];
  for(const input of inputs) {
    const existing=await savedExit(account,key,input.txid,input.vout);
    if(!existing || existing.saved.pending)
      throw new Error("Recovery exit coverage is missing. Prepare Bitcoin recovery separately before dispatch.");
    const {value}=existing;
    if(value.outpoint!==`${input.txid}:${input.vout}` || value.script!==input.script ||
      !Number.isSafeInteger(value.value) || BigInt(value.value)!==BigInt(input.value) ||
      readExitPackage(value).sweepAddress!==destination)
      throw new Error("Recovery exit coverage differs from the exact selected input or wallet destination.");
    materials.push(value);
  }
  return materials;
}
export function fundingAncestors(materials:ExitMaterial[],finalCheckpointTxs:string[],finalArkTx:string){
  const transactions=new Map<string,Transaction>(),roots:Record<string,string>={};
  const add=(tx:Transaction)=>{
    const previous=transactions.get(tx.id);
    if(previous && previous.hex!==tx.hex) throw new Error("Conflicting saved recovery ancestors.");
    transactions.set(tx.id,tx);
  };
  for(const material of materials) {
    mergeExitRoots(roots,material.roots);
    for(const step of readExitPackage(material).steps) if(step.kind==="bump")
      add(Transaction.fromRaw(unhex(step.parentHex)));
  }
  for(const encoded of [...finalCheckpointTxs,finalArkTx]) add(financialPSBT(encoded));
  return {transactions,roots};
}
export async function savedExit(account:string,key:Uint8Array,txid:string,vout:number) {
  const standalone=await recoveryRecord(account,`exit:${txid}:${vout}`);
  const direct=material(standalone??await recoveryRecord(account,`financial:${txid}:finalize`));
  if(direct)return direct;
  // Current marketplace finalization deliberately has no exit graph. Its
  // receipt must not hide a subsequently collected, content-addressed package.
  return material(await recoveryByOutput(account,`${txid}:${vout}`));
  function material(saved:Awaited<ReturnType<typeof recoveryRecord>>){
    if(!saved)return;
    const record=decodeRecovery(key,saved.event,saved.parts);
    if(record.entity!==saved.entity || record.revision!==1 || record.parent!==null)
      throw new Error("Recovery exit records must be immutable.");
    const final=record.payload as FinancialRecord;
    const value=record.payload.kind==="exit"||record.payload.kind==="escrow" ? record.payload as ExitMaterial : final.stage==="boarding-finalize" || final.stage==="finalize" && final.request.arkTxid===txid
      ? final.exits?.find(exit=>exit.outpoint===`${txid}:${vout}`) : undefined;
    if(!value) return undefined;
    return {saved,value};
  }
}
type ExitVerifier = (encoded: string, roots: string, preserveEscrow: boolean) => boolean;
type VerifierRuntime = {
  arketVerifyExitForNetwork?: (...args: [...Parameters<ExitVerifier>, typeof NETWORK]) => boolean;
};
function deploymentVerifier(runtime:VerifierRuntime):ExitVerifier|undefined {
  const verify=runtime.arketVerifyExitForNetwork;
  return verify && ((...args)=>verify(...args,NETWORK));
}
let verifier: Promise<ExitVerifier> | undefined;
function exitVerifier() {
  return verifier ??= (async () => {
    // The runtime is shared when already loaded in this verified session.
    const loaded=deploymentVerifier(globalThis as typeof globalThis & VerifierRuntime);
    if(loaded)return loaded;
    // Lazy, local verification using the existing Go Bitcoin library. The
    // SDK has no full script verifier; neither graphs nor keys leave this worker.
    const runtimeURL = "/wasm_exec.js";
    await import(/* @vite-ignore */ runtimeURL);
    const runtime = globalThis as typeof globalThis & { Go: new () => {
      importObject: WebAssembly.Imports; run(instance: WebAssembly.Instance): Promise<void>;
    }} & VerifierRuntime;
    const go = new runtime.Go();
    const response = await fetch("/exit-verify.wasm");
    if (!response.ok) throw new Error("Recovery verifier could not load.");
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(),go.importObject);
    void go.run(instance);
    const ready=deploymentVerifier(runtime);
    if(!ready)throw new Error("Recovery verifier is unavailable for this network.");
    return ready;
  })().catch(() => { verifier = undefined; throw new RecoveryFailure("check_failed"); });
}

export function readExitPackage(value: ExitMaterial) {
  if(value.source!==undefined&&(value.source!=="boarding"||value.kind!=="exit"))throw new Error("Recovery exit source differs from its saved kind.");
  const pkg = deserializeExitPackage(value.package);
  if(pkg.network!==CHAIN.sdk)throw new Error("The exit package belongs to another Bitcoin network.");
  const inputs=exitInputs(value);
  if(!Number.isSafeInteger(value.value)||value.inputs && (value.kind!=="exit"||!value.claim||!/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(value.claim)||inputs.length<2||inputs.length>100||
    inputs[0].outpoint!==value.outpoint||inputs.some(input=>input.script!==value.script)||
    new Set(inputs.map(input=>input.outpoint)).size!==inputs.length||inputs.reduce((sum,input)=>sum+input.value,0)!==value.value)||
    value.claim&&!value.inputs||pkg.vtxos.length!==inputs.length)
    throw new Error("Recovery combined exit input binding differs.");
  const transactions = pkg.steps.flatMap(step => step.kind === "bump" ? [step.parentHex] : []);
  transactions.push(...Object.values(value.roots));
  const parents=new Map(transactions.map(raw=>{const tx=Transaction.fromRaw(fromHex(raw));return [tx.id,tx];}));
  for(const [i,input]of inputs.entries()){
    const target=pkg.vtxos[i],output=parents.get(input.outpoint.split(":")[0])?.getOutput(Number(input.outpoint.split(":")[1]));
    if(!["exit","escrow"].includes(value.kind)||target?.outpoint!==input.outpoint||target.value!==input.value||
      !Number.isSafeInteger(input.value)||input.value<=0||!output?.script||hex(output.script)!==input.script||output.amount!==BigInt(input.value))
      throw new Error("Recovery exit material does not match the owned output.");
  }
  return pkg;
}

// Collection-only observations, scoped to at most 16 outputs by ExitCollector.
// Never pass this view to execution/maturity checks. A failed read is retryable;
// a closed session cannot return or retain an observation for a later session.
export function exitCollectionReader(provider:OnchainProvider,current:()=>boolean):OnchainProvider {
  const roots=new Map<string,Promise<Uint8Array>>(),statuses=new Map<string,ReturnType<OnchainProvider["getTxStatus"]>>();
  const guard=()=>{if(!current())throw new Error("Recovery collection session ended.");};
  return new Proxy(provider,{get(target,name){
    if(name==="getRawTransaction")return async(id:string)=>{
      guard();let read=roots.get(id);
      if(!read){
        read=Promise.resolve().then(()=>{guard();return target.getRawTransaction(id);})
          .catch(error=>{if(roots.get(id)===read)roots.delete(id);throw error;});
        if(roots.size<128)roots.set(id,read);
      }
      const value=await read;guard();return value.slice();
    };
    if(name==="getTxStatus")return async(id:string)=>{
      guard();let read=statuses.get(id);
      if(!read){
        read=Promise.resolve().then(()=>{guard();return target.getTxStatus(id);})
          .catch(error=>{if(statuses.get(id)===read)statuses.delete(id);throw error;});
        if(statuses.size<128)statuses.set(id,read);
      }
      const value=await read;guard();return {...value};
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }});
}

export async function verifyExitMaterial(value: ExitMaterial, anchors = new Map<string, Promise<unknown>>(),reader:Pick<OnchainProvider,"getTxStatus">=bitcoinExitProvider) {
  const pkg=await verifyExitGraph(value);
  // Initial provider capture/audit establishes root existence. Finalize derives
  // exclusively from these authenticated roots and verifies offline instead.
  for (const id of Object.keys(value.roots)) {
    if (!anchors.has(id)) anchors.set(id, reader.getTxStatus(id));
    const observation=anchors.get(id);
    try { await observation; } catch(error) { if(anchors.get(id)===observation)anchors.delete(id);
      const status=(error as {status?:number}|null)?.status;
      if((error instanceof Error && error.name==="FetchError") || error instanceof TypeError || status===429 || status===408 || (status!==undefined && status>=500))
        throw new RecoveryFailure("bitcoin_unavailable");
      throw error; }
  }
  return pkg;
}

export async function verifyExitGraph(value: ExitMaterial) {
  const pkg = readExitPackage(value);
  if (value.kind==="escrow") {
    if(!value.escrow) throw new Error("Recovery exit is missing the escrow contract binding.");
    validateEscrowExit({ ...value, kind:"escrow", escrow:value.escrow },pkg);
  } else if(value.escrow) throw new Error("Recovery exit kind differs from the escrow binding.");
  if (!(await exitVerifier())(value.package,JSON.stringify(value.roots),value.kind==="escrow"))
    throw new Error("Recovery exit graph verification did not finish.");
  return pkg;
}

// A root was previously trusted only as an already-published prevout. Before
// publishing it, verify its own witnesses too. The SDK has no full script VM;
// reuse the same btcd graph verifier with one protected output and no sweep.
export async function verifyBitcoinRoot(root:string,prevouts:Record<string,string>,destination:string){
  const tx=Transaction.fromRaw(fromHex(root)),output=tx.getOutput(0);
  const point=`${tx.id}:0`;
  if(!output.amount||output.amount<=0n||!(await exitVerifier())(serializeExitPackage({
    version:1,mode:"graph",network:CHAIN.sdk,createdAt:0,feeRate:1,sweepAddress:destination,
    totals:{txCount:1,totalFeeSats:0,fundingRequiredSats:0,recoveredSats:0},
    vtxos:[{outpoint:point,value:Number(output.amount)}],
    steps:[{kind:"bump",parentTxid:tx.id,parentHex:root,forVtxos:[point]}],
  }),JSON.stringify(prevouts),true))throw new Error("Bitcoin root signatures or exact prevouts could not be verified.");
}

// The SDK lacks a per-prepare Bitcoin reader option. This narrow view shares
// the existing wallet and bound SDK methods; its routine adapter is untouched.
// Only graph construction can read raw ancestors/status, never board or spend.
function exitWallet(wallet: Wallet, source=wallet.onchainProvider) {
  const unavailable = async (): Promise<never> => { throw new Error("Recovery graph construction cannot use this Bitcoin operation."); };
  const reader: OnchainProvider = {
    getRawTransaction: source.getRawTransaction.bind(source),
    getTxStatus: source.getTxStatus.bind(source),
    // Graph mode defers fee funding. The SDK asks for coins but does not use
    // them in this mode; this address-only fee wallet needs no UTXO lookup.
    getCoins: async () => [],
    getFeeRate: unavailable, broadcastTransaction: unavailable,
    getTxOutspends: unavailable, getTransactions: unavailable,
    getChainTip: unavailable, watchAddresses: unavailable,
  };
  return new Proxy(wallet, { get(target, name) {
    if (name === "onchainProvider") return reader;
    const value = Reflect.get(target, name, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}

export async function savedOwnedExit(account: string, key: Uint8Array, coin: Pick<VirtualCoin,"txid"|"vout"|"script"|"value">, destination: string) {
  const existing=await savedExit(account,key,coin.txid,coin.vout);
  if (!existing) return undefined;
  assertOwnedExit(existing.value, coin, destination);
  return existing.saved;
}

export async function prepareExitMaterial(wallet: Wallet, coin: NormalizedExtendedVirtualCoin, reader=wallet.onchainProvider,siblings?:Map<string,string[]>) {
  if (coin.assets?.length) throw new Error("Recovery of asset-bearing outputs is unsupported.");
  const [contract] = await collectContracts(wallet.contractRepository, { script: coin.script });
  if (!contract || !ownedContractHandler(contract.type,contract.params)) throw new Error("Recovery of trade contracts requires their complete exit authorization.");
  const view = exitWallet(wallet,reader);
  const onchain = await OnchainWallet.create(wallet.identity, CHAIN.sdk, view.onchainProvider);
  // Reuse the same signed closure as finalize/Lightning collection. The SDK's
  // full graph preparer omits ConditionWitness on old HTLC claim ancestors.
  const {transactions,roots}=await captureExitAncestors(wallet,coin,view.onchainProvider,siblings);
  const value=await prepareSavedOwnedExit(wallet,coin,transactions,roots,onchain.address);
  await verifyExitMaterial(value,undefined,reader); // Full graph verification precedes the first save/publication.
  return value;
}

// This type exists only in the local sweep view below. The generic Arkade
// selector cannot infer a preimage or distinguish a solo from a joint refund.
export const lightningExitType = "unified-htlc-v1";
contractHandlers.register({
  ...ArkadeContractHandler,
  type:lightningExitType,
  getAllSpendingPaths(script,contract){
    if(!(script instanceof arkade.ArkadeProgramScript))throw new Error("Invalid Lightning exit script.");
    const htlc=new arkade.ArkadeProgramScript(UnifiedHTLC.program,script.args,script.keys);
    if(hex(htlc.pkScript)!==contract.script)throw new Error("Lightning exit contract differs.");
    const preimage=contract.params.preimage===undefined?undefined:unhex(contract.params.preimage);
    const {preimageHash,claimDelay,soloRefundDelay}=htlc.args;
    if(preimage&&(preimage.length!==32||!(preimageHash instanceof Uint8Array)||
      hex(ripemd160(sha256(preimage)))!==hex(preimageHash)))throw new Error("Lightning exit preimage differs.");
    const leaf=htlc.functionByName(preimage?"unilateralClaim":"unilateralRefundWithoutReceiver")!.tapLeafScript;
    return [{leaf,sequence:Number(preimage?claimDelay:soloRefundDelay),extraWitness:preimage?[preimage]:undefined}];
  },
});

// The SDK has no sweep-only prepare API and re-finalizes raw ancestors (which
// have no PSBT signature metadata). Ask it for the owned leaf only, then prepend
// our already signed closure. An empty local chain is never a Bitcoin root or a
// spend-status assertion: only the complete combined graph is verified/saved.
export async function prepareSavedOwnedExit(wallet:Wallet,coin:Pick<VirtualCoin,"txid"|"vout"|"script"|"value">,
  transactions:Map<string,Transaction>,availableRoots:Record<string,string>,destination:string,
  claim?:{identity:Identity;params:Record<string,string>;type?:"boarding"|"executor";feeRate?:number}):Promise<ExitMaterial> {
  const {roots,steps}=signedExitAncestors(coin.txid,coin.vout,transactions,availableRoots);
  const reader:OnchainProvider={...wallet.onchainProvider,getCoins:async()=>[]};
  const indexer={async getVtxos(){return {vtxos:[{...coin,createdAt:new Date(),isUnrolled:false,isSpent:false,
    isPreconfirmed:true,status:{confirmed:false}}]};},
    async getVtxoChain(){return {chain:[]};}};
  const view=new Proxy(wallet,{get(target,name){
    // The pinned SDK's exit path selector only passes wallet.identity, not the
    // contract's HD descriptor. This local view supplies the already validated
    // contract signer (and HTLC preimage) without changing SDK repositories.
    if(name==="identity" && claim) return claim.identity;
    if(name==="contractRepository" && claim) return {async getContractsPage(){return {items:[{script:coin.script,type:claim.type??lightningExitType,params:claim.params}]};}};
    if(name==="signInputsByWitnessScript" && claim) return (tx:Transaction)=>claim.identity.sign(tx,[0]);
    if(name==="indexerProvider") return indexer;
    if(name==="onchainProvider") return reader;
    if(name==="virtualTxRepository" || name==="exitDataCapture") return undefined;
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }});
  const onchain=await OnchainWallet.create(wallet.identity,CHAIN.sdk,reader);
  if(onchain.address!==destination) throw new Error("Recovery exit wallet destination differs.");
  const pkg=await UnilateralExit.prepare({wallet:view,onchainWallet:onchain,sweepAddress:destination,
    mode:"graph",networkName:CHAIN.sdk,feeRate:claim?.feeRate??1,vtxos:[{txid:coin.txid,vout:coin.vout}]});
  if(pkg.steps.length!==1 || pkg.steps[0].kind!=="sweep") throw new Error("Missing exact SDK owned-output sweep.");
  pkg.steps=[...steps,...pkg.steps];
  // This is saved recovery material, not a current CPFP fee quote. Execution
  // funds ancestors with the SDK fee wallet and checks maturity/spend status.
  pkg.totals={txCount:steps.length*2+1,totalFeeSats:0,fundingRequiredSats:0,recoveredSats:0};
  const material:ExitMaterial={kind:"exit",outpoint:point(coin),script:coin.script,value:coin.value,
    roots,package:serializeExitPackage(pkg)};
  assertOwnedExit(material,coin,destination);
  return material;
}

const fromHex = (value: string) => {
  if (!/^(?:[0-9a-f]{2})+$/.test(value)) throw new Error("Invalid recovery transaction encoding.");
  return unhex(value);
};
function assertOwnedExit(value: ExitMaterial, coin: Pick<VirtualCoin,"txid"|"vout"|"script"|"value">, destination: string) {
  if (value.outpoint !== point(coin) || value.script !== coin.script || value.value !== coin.value)
    throw new Error("Recovery exit material does not match the owned output.");
  const pkg = readExitPackage(value);
  if (pkg.sweepAddress !== destination) throw new Error("Recovery exit sweep is not owned by this wallet.");
}

export async function validateExitRecords(records: Map<string, { record: RecoveryRecord }>,destination:string,
  escrowOwner:(binding:EscrowBinding)=>Promise<string>,reader:Pick<OnchainProvider,"getTxStatus">=bitcoinExitProvider) {
  const anchors = new Map<string, Promise<unknown>>();
  const exits = savedExitMaterials(records);
  const candidates=new Set([...records.values()].flatMap(({record})=>record.payload.stage==="boarding-finalize"
    ? (record.payload.exits as ExitMaterial[]).map(exit=>exit.outpoint):[]));
  for (let offset = 0; offset < exits.length; offset += 2) await Promise.all(exits.slice(offset,offset+2).map(async value => {
    const pkg=candidates.has(value.outpoint) ? await verifyExitGraph(value) : await verifyExitMaterial(value, anchors,reader);
    if(pkg.sweepAddress!==destination || value.kind==="escrow" &&
      (!value.escrow || (value.holder??value.escrow.keys[value.escrow.owner])!==await escrowOwner(value.escrow)))
      throw new Error("Recovery exit is not bound to this wallet and funding generation.");
  }));
}

// Finalize itself is the durable escrow package. Do not publish a second copy or
// fetch it from the indexer later. Download authenticates these saved contents.
export function savedExitMaterials(records: Map<string, { record: RecoveryRecord }>) {
  const exits:ExitMaterial[]=[];
  for(const [entity,{record}] of records) {
    if(entity.startsWith("exit:")||entity.startsWith("exit-combined:")) {
      const value=record.payload as ExitMaterial;
      const identity=value.claim?`exit-combined:${value.claim}`:`exit:${value.outpoint}`;
      const collected=!value.claim&&entity===`exit:${recoveryDigest(value)}`;
      if(entity!==identity&&!collected || record.revision!==1 || record.parent!==null)
        throw new Error("Recovery exit identity or immutable revision differs.");
      exits.push(value);
    } else if(/^financial:[0-9a-f]{64}:(finalize|boarding-finalize)$/.test(entity)) {
      const value=record.payload as FinancialRecord;
      if(value.stage!=="finalize" && value.stage!=="boarding-finalize" || record.revision!==1 || record.parent!==null)
        throw new Error("Recovery exit finalization identity differs.");
      for(const exit of value.exits ?? []) {
        if(!["exit","escrow"].includes(exit.kind) || value.stage==="finalize" && !exit.outpoint.startsWith(entity.split(":")[1]+":"))
          throw new Error("Recovery exit finalization output differs.");
        exits.push(exit);
      }
    }
  }
  // A re-collected package must not replace an older one merely because a relay
  // returned it first. Keep all exact signed packages; prefer the original.
  return exits.map(value=>({value,createdAt:readExitPackage(value).createdAt,digest:recoveryDigest(value)}))
    .sort((a,b)=>a.createdAt-b.createdAt||a.digest.localeCompare(b.digest)).map(({value})=>value);
}
