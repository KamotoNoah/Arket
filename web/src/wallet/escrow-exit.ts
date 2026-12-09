import type {OwnedContractType} from "./owned-contract";
import { createExitChainResolver, serializeExitPackage, Transaction, getArkPsbtFields, ConditionWitness,
  type ExitPackage, type OnchainProvider, type Wallet, type IndexerProvider } from "@arkade-os/sdk";
import {escrowContract,escrowOutput,type EscrowBinding,type EscrowExitRequest} from "./contracts";
import { hex, unhex, fromBase64 } from "../protocol";
import {CHAIN} from "../deployment";
import type { ExitMaterial } from "./exit";

// SDK 0.4.79's exit resolver stops at a short page (it requests 500; the
// Mutinynet indexer caps at 100). Follow public page metadata instead. Only
// explicit graph capture uses this view; routine wallet reads stay unchanged.
export function exitIndexer(indexer:IndexerProvider):IndexerProvider {
  return new Proxy(indexer,{get(target,name){
    if(name==="getVtxoChain")return async(point:{txid:string;vout:number})=>{
      const chain=new Map<string,Awaited<ReturnType<IndexerProvider["getVtxoChain"]>>["chain"][number]>();
      for(let count=0,index=0;count<32;count++) {
        const result=await target.getVtxoChain(point,{pageIndex:index,pageSize:100});
        for(const entry of result.chain){
          const tx={...entry,spends:[...entry.spends].sort()};
          const previous=chain.get(tx.txid);
          if(previous && (previous.type!==tx.type || JSON.stringify(previous.spends)!==JSON.stringify(tx.spends)))
            throw new Error("Recovery exit ancestry changed during pagination.");
          chain.set(tx.txid,tx);
        }
        if(!result.page || result.page.current>=result.page.total)return {chain:[...chain.values()]};
        if(!result.chain.length || result.page.next<=result.page.current)break;
        index=result.page.next;
      }
      throw new Error("Recovery exit ancestry exceeded its bounded page set.");
    };
    if(name==="getVirtualTxs")return async(ids:string[])=>{
      const txs:string[]=[];
      for(let start=0;start<ids.length;start+=100) {
        const batch=ids.slice(start,start+100);
        let finished=false;
        for(let count=0,index=0;count<32;count++) {
          const result=await target.getVirtualTxs(batch,{pageIndex:index,pageSize:100});txs.push(...result.txs);
          if(!result.page || result.page.current>=result.page.total){finished=true;break;}
          if(!result.txs.length || result.page.next<=result.page.current)break;
          index=result.page.next;
        }
        if(!finished)throw new Error("Recovery exit transactions exceeded their bounded page set.");
      }
      return {txs};
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }});
}

export type EscrowExitMaterial = ExitMaterial & { kind: "escrow"; escrow: EscrowBinding };
export type EscrowFunding = { destination: string; targets: { vout: number; value: number; binding: EscrowBinding }[];
  inputs?:{outpoint:string;type:OwnedContractType;address:string;descriptor:string;params:Record<string,string>}[];
  // Absent type means default: only default change was recordable before
  // delegate wallets existed, so absence carries exactly that meaning.
  contracts?:{vout:number;type?:OwnedContractType;descriptor:string;params:Record<string,string>}[];
  owned?:number[];
  // Change the SDK parked below the server dust limit as OP_RETURN + the
  // wallet's own vtxo key. It is bound money, recoverable by the SDK, not an
  // exitable output: it never counts as owned and needs no exit package.
  subdust?:{vout:number;script:string;value:number}[];
  trade?:{member:import("../trade/model").TradeMember;snapshot:import("../protocol").Trade;action:"publish"|"lock"|"take";
    standing?:import("./standing-store").StandingDeclaration;retryTag?:string;takeReview?:string} };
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
      tx=Transaction.fromRaw(unhex(raw));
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

// SDK 0.4.79's generic Transaction.finalize omits Ark's ConditionWitness from
// Bitcoin witnesses. Its exit preparer handles extra witnesses only for the
// terminal sweep, not signed claim ancestors. Preserve public PSBT condition
// data when finalizing the saved closure; btcd verifies the complete result.
// This assembles witnesses only: no signing, script derivation or cryptography.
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

export async function captureExitAncestors(wallet:Wallet,{txid,vout}:{txid:string;vout:number},reader:OnchainProvider,siblings?:Map<string,string[]>) {
  const resolver=createExitChainResolver({indexer:exitIndexer(wallet.indexerProvider),repository:wallet.virtualTxRepository});
  const chain=await resolver.getVtxoChain({txid,vout});
  if(!chain.length || chain.length>512 || new Set(chain.map(tx=>tx.txid)).size!==chain.length ||
    chain.some(tx=>!["INDEXER_CHAINED_TX_TYPE_COMMITMENT","INDEXER_CHAINED_TX_TYPE_TREE","INDEXER_CHAINED_TX_TYPE_ARK","INDEXER_CHAINED_TX_TYPE_CHECKPOINT"].includes(tx.type)))
    throw new Error("Recovery exit dependency chain is incomplete or too large.");
  const virtual=chain.filter(tx=>tx.type!=="INDEXER_CHAINED_TX_TYPE_COMMITMENT");
  const ids=virtual.map(tx=>tx.txid);
  const key=siblings&&JSON.stringify(ids);
  const cached=key&&siblings?.get(key);
  const encoded=cached||(ids.length?await resolver.getVirtualTxs(ids):[]);
  const pending=new Map<string,Transaction>();
  for(const psbt of encoded) {
    const tx=Transaction.fromPSBT(fromBase64(psbt));
    const entry=virtual.find(entry=>entry.txid===tx.id);
    if(!entry || pending.has(tx.id)) throw new Error("Recovery exit has an unexpected ancestor.");
    pending.set(tx.id,tx);
  }
  if(pending.size!==virtual.length) throw new Error("Recovery exit is missing signed ancestors.");
  // Keep only the last complete response during a collection group. Each
  // outpoint still resolves its own chain and verifies its exact signed graph.
  if(siblings&&key&&!cached){
    siblings.clear();
    if(encoded.reduce((n,tx)=>n+tx.length,0)<=2_000_000)siblings.set(key,encoded);
  }
  // Live chain pages can omit older parents which getVirtualTxs still serves.
  // Close those exact PSBT dependencies before interpreting a missing parent
  // as Bitcoin. No coin selection, new signatures or alternative recovery path.
  const checked=new Set(chain.filter(tx=>tx.type==="INDEXER_CHAINED_TX_TYPE_COMMITMENT").map(tx=>tx.txid));
  for(let pass=0;pass<32;pass++) {
    const missing=[...new Set([...pending.values()].flatMap(tx=>Array.from({length:tx.inputsLength},(_,i)=>hex(tx.getInput(i).txid!))))]
      .filter(id=>!pending.has(id) && !checked.has(id));
    if(!missing.length)break;
    for(const id of missing)checked.add(id);
    for(const encoded of await resolver.getVirtualTxs(missing)) {
      const tx=Transaction.fromPSBT(fromBase64(encoded));
      if(!missing.includes(tx.id) || pending.size>=512)throw new Error("Recovery exit has an unexpected or oversized ancestor closure.");
      pending.set(tx.id,tx);
    }
    if(pass===31)throw new Error("Recovery exit ancestor closure exceeded its bounded passes.");
  }
  const roots:Record<string,string>={},dependencies=new Map<string,string[]>();
  for(const [id,tx] of pending) dependencies.set(id,Array.from({length:tx.inputsLength},(_,i)=>hex(tx.getInput(i).txid!)));
  const rootIDs=pending.size ? new Set([...dependencies.values()].flat().filter(id=>!pending.has(id))) : new Set([txid]);
  if(!rootIDs.size || rootIDs.size>100) throw new Error("Recovery exit is missing Bitcoin roots.");
  for(const id of rootIDs) roots[id]=hex(await reader.getRawTransaction(id));
  return {transactions:pending,roots};
}
