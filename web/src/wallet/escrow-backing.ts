import type {OnchainProvider,Wallet} from "@arkade-os/sdk";
import {hex,type Trade} from "../protocol";
import {binding,participant,type LockedOutput,type TradeDetails} from "../trade/model";
import {sellerBacking} from "../trade/lifecycle";
import {captureExitAncestors,assembleEscrowExit} from "./escrow-exit";
import {exitCollectionReader,verifyExitGraph} from "./exit";
import {rawTx} from "./psbt";

type Outspends=OnchainProvider["getTxOutspends"];
type Path={roots:string[];spends:Map<string,Map<number,string|null>>};

// Retain only the prevouts on the verified path. No peer backups, signatures,
// wallet addresses or private descendants go to the Bitcoin reader.
async function sellerPath(wallet:Wallet,trade:Trade,d:TradeDetails,lock:LockedOutput,current:()=>boolean):Promise<Path>{
  const request={...lock,binding:binding(trade,lock.role,d)};
  const reader=exitCollectionReader(wallet.onchainProvider,current);
  const {transactions,roots}=await captureExitAncestors(wallet,lock,reader,undefined,{declaredRootsOnly:true});
  if(!current())throw new Error("Escrow changed.");
  const material=assembleEscrowExit(request,participant(trade,"buyer",d).bitcoinAddress,transactions,roots);
  if(material.script!==lock.script)throw new Error("The escrow script differs from the seller’s lock.");
  const graph=await verifyExitGraph(material);
  const spends:Path["spends"]=new Map();
  for(const step of graph.steps)if(step.kind==="bump"){
    const tx=transactions.get(step.parentTxid)!;
    for(let i=0;i<tx.inputsLength;i++){
      const input=tx.getInput(i),parent=hex(input.txid!);
      if(!spends.has(parent))spends.set(parent,new Map());
      spends.get(parent)!.set(input.index!,step.parentTxid);
    }
  }
  spends.set(lock.txid,new Map([[lock.vout,null]]));
  return {roots:Object.keys(material.roots),spends};
}

// An expected ancestor may already be published. Follow it only after Bitcoin
// names it as the spender. A missing txid or a mempool spend proves no conflict.
async function conflict(path:Path,reader:OnchainProvider,outspends:Outspends,current:()=>boolean){
  const published=new Set(path.roots);
  let complete=true;
  for(const id of published){
    if(!current())return;
    const outputs=await outspends(id).catch(()=>undefined);
    if(!outputs){complete=false;continue;}
    for(const [index,expected] of path.spends.get(id)!){
      const spend=outputs[index];
      if(spend?.spent===false)continue;
      const txid=spend?.txid;
      if(spend?.spent!==true||!txid||!/^[0-9a-f]{64}$/.test(txid)){complete=false;continue;}
      if(txid===expected){published.add(txid);continue;}
      if(!current())return;
      try{
        if(!(await reader.getTxStatus(txid)).confirmed){complete=false;continue;}
        if(!current())return;
        const tx=rawTx(hex(await reader.getRawTransaction(txid)));
        if(tx.id===txid)for(let i=0;i<tx.inputsLength;i++){
          const input=tx.getInput(i);
          if(input.index===index&&hex(input.txid!)===id)return true;
        }
      }catch{ /* Incomplete evidence on one branch cannot hide a conflict on another. */ }
      complete=false;
    }
  }
  if(complete)return false;
}

// Piggyback on verified membership snapshots. No polling, foreground wait or
// positive safety assertion when a provider cannot supply the evidence.
export function escrowBacking(wallet:Wallet,outspends:Outspends,active:()=>boolean,report:(id:string,key:string,conflict:boolean)=>void){
  const checks=new Map<string,{key:string;path?:Path;busy:boolean;next:number}>();
  return async(trade:Trade,d:TradeDetails)=>{
    const target=(trade.state==="matched"||trade.state==="funded")&&sellerBacking(trade,d);
    if(!target){checks.delete(trade.id);return;}
    const {key,lock}=target;
    let check=checks.get(trade.id);
    if(check?.key!==key){
      check={key,busy:false,next:0};
      checks.set(trade.id,check);
    }
    if(check.busy||Date.now()<check.next)return;
    const current=()=>active()&&checks.get(trade.id)===check;
    check.busy=true;
    try{
      check.path??=await sellerPath(wallet,trade,d,lock,current);
      const result=await conflict(check.path,wallet.onchainProvider,outspends,current);
      if(current()&&result!==undefined)report(trade.id,key,result);
    }catch{
      // An incomplete graph or unavailable reader cannot clear a prior conflict.
    }finally{
      check.busy=false;
      check.next=Date.now()+60_000;
    }
  };
}
