import { createExitChainResolver, serializeExitPackage, Transaction, getArkPsbtFields, ConditionWitness,
  type ExitPackage, type OnchainProvider, type Wallet, type IndexerProvider, type ChainTx, type PaginationOptions } from "@arkade-os/sdk";
import {escrowContract,escrowOutput,type EscrowBinding,type EscrowExitRequest} from "./contracts";
import { hex } from "../protocol";
import {rawTx,readPSBT} from "./psbt";
import {CHAIN} from "../deployment";
import type { ExitMaterial } from "./exit";

// Explicit exit capture needs bounded requests, progress on every page and
// consistent shared ancestors. Routine wallet reads keep the normal SDK view.
const exitPageSize=100;
type ExitPage=Awaited<ReturnType<IndexerProvider["getVtxoChain"|"getVirtualTxs"]>>;
async function* exitPages<T extends ExitPage>(read:(opts:PaginationOptions)=>Promise<T>) {
  for(let count=0,pageIndex=0;count<32;count++) {
    const result=await read({pageIndex,pageSize:exitPageSize});
    yield result;
    const {page}=result;
    if(!page || page.current>=page.total)return;
    const entries="chain" in result?result.chain:result.txs;
    if(!entries.length || page.next<=Math.max(pageIndex,page.current))break;
    pageIndex=page.next;
  }
  throw new Error("Recovery exit exceeded its bounded page set.");
}

export function exitIndexer(indexer:IndexerProvider):IndexerProvider {
  return new Proxy(indexer,{get(target,name){
    if(name==="getVtxoChain")return async(point:{txid:string;vout:number})=>{
      const chain=new Map<string,ChainTx>();
      for await(const page of exitPages(opts=>target.getVtxoChain(point,opts))){
        for(const entry of page.chain){
          const tx={...entry,spends:[...entry.spends].sort()};
          const previous=chain.get(tx.txid);
          if(previous && (previous.type!==tx.type || JSON.stringify(previous.spends)!==JSON.stringify(tx.spends)))
            throw new Error("Recovery exit ancestry changed during pagination.");
          chain.set(tx.txid,tx);
        }
      }
      return {chain:[...chain.values()]};
    };
    if(name==="getVirtualTxs")return async(ids:string[])=>{
      const txs:string[]=[];
      for(let start=0;start<ids.length;start+=exitPageSize) {
        const batch=ids.slice(start,start+exitPageSize);
        for await(const page of exitPages(opts=>target.getVirtualTxs(batch,opts)))txs.push(...page.txs);
      }
      return {txs};
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }});
}

export type EscrowExitMaterial = ExitMaterial & { kind: "escrow"; escrow: EscrowBinding };
export function validateEscrowExit(value: EscrowExitMaterial, pkg: ExitPackage) {
  if (hex(escrowContract(value.escrow).pkScript) !== value.script || pkg.steps.some(step=>step.kind!=="bump"))
    throw new Error("Recovery exit must preserve the escrow output without a sweep or refund.");
}
// Both explicit capture and pre-finalize construction use this one closure
// builder. Its sources are signed SDK PSBTs/raw ancestors, never fresh signers.
export function assembleEscrowExit(request: EscrowExitRequest, destination: string,
  transactions: Map<string,Transaction>, availableRoots: Record<string,string>): EscrowExitMaterial {
  const { binding, txid, vout, value } = request, script = escrowOutput(request);
  const {roots,steps,output}=signedExitAncestors(txid,vout,transactions,availableRoots);
  if(!output?.script || hex(output.script)!==script || output.amount!==BigInt(value))
    throw new Error("Recovery exit output differs from the exact escrow terms.");
  const point=`${txid}:${vout}`;
  return {kind:"escrow",outpoint:point,script,value,roots,escrow:binding,...request.holder?{holder:request.holder}:{},package:serializeExitPackage({
    version:1,mode:"graph",network:CHAIN.sdk,createdAt:Math.floor(Date.now()/1000),feeRate:1,sweepAddress:destination,
    // No payout or fee quote: actual execution funds CPFP and retains escrow.
    totals:{txCount:steps.length*2,totalFeeSats:0,fundingRequiredSats:0,recoveredSats:0},
    vtxos:[{outpoint:point,value,path:"escrow:preserve"}],steps,
  })};
}

export function signedExitAncestors(txid:string,vout:number,transactions:Map<string,Transaction>,availableRoots:Record<string,string>,additional:{txid:string;vout:number}[]=[]) {
  const roots:Record<string,string>={}, known=new Map<string,Transaction>(), visiting=new Set<string>();
  const steps:ExitPackage["steps"]=[],points=[{txid,vout},...additional].map(point=>`${point.txid}:${point.vout}`);
  function visit(id:string): Transaction {
    if (known.has(id)) return known.get(id)!;
    if (visiting.has(id) || visiting.size>512 || known.size>=512)
      throw new Error("Recovery exit dependency chain is incomplete or too large.");
    visiting.add(id);
    const raw=availableRoots[id];
    let tx:Transaction;
    if(raw) {
      tx=rawTx(raw);
      if(tx.id!==id) throw new Error("Recovery exit Bitcoin root identity differs.");
      roots[id]=raw;
    } else {
      const source=transactions.get(id);
      if(!source || source.id!==id) throw new Error("Recovery exit is missing signed ancestors.");
      tx=source.clone();
      for(let i=0;i<tx.inputsLength;i++) {
        const input=tx.getInput(i);
        if(!input.txid || input.index===undefined) throw new Error("Recovery exit is missing an ancestor input.");
        const output=visit(hex(input.txid)).getOutput(input.index);
        if(!output?.script || output.amount===undefined) throw new Error("Recovery exit ancestor output differs.");
        // Sparse public tree PSBTs need prevout metadata for SDK finalization.
        if(!input.witnessUtxo) tx.updateInput(i,{witnessUtxo:{script:output.script,amount:output.amount}},true);
        else if(hex(input.witnessUtxo.script)!==hex(output.script) || input.witnessUtxo.amount!==output.amount)
          throw new Error("Recovery exit ancestor output differs.");
      }
      finalizeExitTransaction(tx);
      steps.push({kind:"bump",parentTxid:id,parentHex:tx.hex,forVtxos:points});
    }
    visiting.delete(id); known.set(id,tx); return tx;
  }
  const output=visit(txid).getOutput(vout);
  for(const point of additional)if(!visit(point.txid).getOutput(point.vout))throw new Error("Recovery exit output is missing.");
  if(!Object.keys(roots).length) throw new Error("Recovery exit is missing Bitcoin roots.");
  return {roots,steps,output};
}

// Transaction.finalize omits Ark's ConditionWitness. Preserve the public
// PSBT condition on signed claim ancestors as well as the terminal sweep.
// This only assembles witnesses. btcd verifies the complete result.
export function finalizeExitTransaction(tx:Transaction) {
  if(tx.isFinal)return tx;
  const conditions=Array.from({length:tx.inputsLength},(_,i)=>getArkPsbtFields(tx,i,ConditionWitness));
  tx.finalize();
  for(let i=0;i<tx.inputsLength;i++) {
    const condition=conditions[i];
    if(!condition.length)continue;
    const witness=tx.getInput(i).finalScriptWitness;
    if(condition.length!==1 || condition[0].length!==1 || condition[0][0].length!==32 || !witness || witness.length<3)
      throw new Error("Recovery exit has an unsupported condition witness.");
    tx.updateInput(i,{finalScriptWitness:[...witness.slice(0,-2),...condition[0],...witness.slice(-2)]},true);
  }
  return tx;
}

// Unroll.Session supports the unchanged escrow on-chain, without asking either
// participant to sign. UnilateralExit.prepare ALSO signs a terminal sweep and
// exposes no preserve-only export. This small adapter uses the PUBLIC resolver
// and Transaction APIs to export signed ancestors, never a principal spend.
export class SpentEscrowOutput extends Error {
  constructor(){super("The exact escrow output is already spent. Its saved recovery records are retained.");}
}
export async function prepareEscrowExit(wallet: Wallet, request: EscrowExitRequest,
  reader: OnchainProvider, destination: string, siblings?:Map<string,string[]>): Promise<EscrowExitMaterial> {
  const { txid, vout, value } = request, script = escrowOutput(request);
  const observed=await wallet.indexerProvider.getVtxos({outpoints:[{txid,vout}]});
  const [coin]=observed.vtxos;
  if(observed.vtxos.length===1&&coin?.txid===txid&&coin.vout===vout&&coin.script===script&&coin.value===value&&coin.isSpent)
    throw new SpentEscrowOutput();
  if(observed.vtxos.length!==1 || observed.page && observed.page.current<observed.page.total || !coin ||
    coin.txid!==txid || coin.vout!==vout || coin.script!==script || coin.value!==value || coin.isSpent || coin.assets?.length)
    throw new Error("Recovery exit output differs from the exact escrow terms.");
  const {transactions,roots}=await captureExitAncestors(wallet,{txid,vout},reader,siblings);
  return assembleEscrowExit(request,destination,transactions,roots);
}

export async function captureExitAncestors(wallet:Wallet,{txid,vout}:{txid:string;vout:number},reader:OnchainProvider,siblings?:Map<string,string[]>,options?:{declaredRootsOnly:true}) {
  const resolver=createExitChainResolver({indexer:exitIndexer(wallet.indexerProvider),repository:wallet.virtualTxRepository});
  const chain=await resolver.getVtxoChain({txid,vout});
  if(!chain.length || chain.length>512 || new Set(chain.map(tx=>tx.txid)).size!==chain.length ||
    chain.some(tx=>!["INDEXER_CHAINED_TX_TYPE_COMMITMENT","INDEXER_CHAINED_TX_TYPE_TREE","INDEXER_CHAINED_TX_TYPE_ARK","INDEXER_CHAINED_TX_TYPE_CHECKPOINT"].includes(tx.type)))
    throw new Error("Recovery exit dependency chain is incomplete or too large.");
  const ids=chain.filter(tx=>tx.type!=="INDEXER_CHAINED_TX_TYPE_COMMITMENT").map(tx=>tx.txid);
  const key=siblings&&JSON.stringify(ids);
  const cached=key&&siblings?.get(key);
  const encoded=cached||(ids.length?await resolver.getVirtualTxs(ids):[]);
  const pending=new Map<string,Transaction>();
  const expected=new Set(ids);
  for(const psbt of encoded) {
    // Transaction.id serializes and hashes the transaction on every access.
    const tx=readPSBT(psbt),id=tx.id;
    if(!expected.delete(id))throw new Error("Recovery exit has an unexpected ancestor.");
    pending.set(id,tx);
  }
  if(expected.size)throw new Error("Recovery exit is missing signed ancestors.");
  // Keep only the last complete response during a collection group. Each
  // outpoint still resolves its own chain and verifies its exact signed graph.
  if(siblings&&key&&!cached){
    siblings.clear();
    if(encoded.reduce((n,tx)=>n+tx.length,0)<=2_000_000)siblings.set(key,encoded);
  }
  // Live chain pages can omit older parents which getVirtualTxs still serves.
  // Close those exact PSBT dependencies before interpreting a missing parent
  // as Bitcoin. No coin selection, new signatures or alternative recovery path.
  const commitments=chain.filter(tx=>tx.type==="INDEXER_CHAINED_TX_TYPE_COMMITMENT").map(tx=>tx.txid);
  const checked=new Set(commitments);
  for(let pass=0;pass<32;pass++) {
    const missing=[...new Set([...pending.values()].flatMap(tx=>Array.from({length:tx.inputsLength},(_,i)=>hex(tx.getInput(i).txid!))))]
      .filter(id=>!pending.has(id) && !checked.has(id));
    if(!missing.length)break;
    const requested=new Set(missing);
    for(const id of missing)checked.add(id);
    for(const encoded of await resolver.getVirtualTxs(missing)) {
      const tx=readPSBT(encoded),id=tx.id;
      if(!requested.delete(id)||pending.size>=512)throw new Error("Recovery exit has an unexpected or oversized ancestor closure.");
      pending.set(id,tx);
    }
    if(pass===31)throw new Error("Recovery exit ancestor closure exceeded its bounded passes.");
  }
  const roots:Record<string,string>={},dependencies=new Map<string,string[]>();
  for(const [id,tx] of pending) dependencies.set(id,Array.from({length:tx.inputsLength},(_,i)=>hex(tx.getInput(i).txid!)));
  const rootIDs=pending.size ? new Set([...dependencies.values()].flat().filter(id=>!pending.has(id))) : new Set([txid]);
  if(!rootIDs.size || rootIDs.size>100) throw new Error("Recovery exit is missing Bitcoin roots.");
  // An incomplete indexer response must not send a private virtual transaction
  // id to the Bitcoin explorer during an unsolicited background check.
  if(options?.declaredRootsOnly&&[...rootIDs].some(id=>!commitments.includes(id)||!/^[a-f0-9]{64}$/.test(id)))
    throw new Error("The escrow ancestry is missing a declared Bitcoin commitment.");
  for(const id of rootIDs) roots[id]=hex(await reader.getRawTransaction(id));
  return {transactions:pending,roots};
}
