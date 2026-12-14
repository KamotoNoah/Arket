import {OnchainWallet,P2A,Transaction,TxWeightEstimator} from "@arkade-os/sdk";
import {hex,unhex} from "../protocol";
import type {ExitMaterial} from "./exit";
import {verifyBitcoinRoot} from "./exit";
import type {EscrowExitMaterial} from "./escrow-exit";
import type {IntentRepository,OnchainProvider} from "@arkade-os/sdk";
import type {RecoveryHead,RecoveryReplicas} from "./recovery";
import {recoveryDigest,sameRecoveryValue} from "./recovery-store";
import {localFinancialReservations} from "./financial";
import {reservedInputs} from "./input-exclusions";
import {bitcoinExitFeeLimit,bitcoinExitTotal} from "./bitcoin-dispute";
import {type BitcoinDisputePreparation,feeRecords,reservedFeeCoins,feeChild,packageIDFor,checkRetainedBitcoinInputs,checkBitcoinInputs,exitFeeParents} from "./bitcoin-recovery";
import type {WalletKeys} from "./keys";

export type ExitFunding={
 address:string;topUp:number;confirmed:number;pending:number;reserved:number;
 totalFeeSats:number;feeRate:number;payoutAlreadyFunded:boolean;
};

type Coin={txid:string;vout:number;value:number};
type Target={parent:Transaction;material?:ExitMaterial};
type FeeStep=Target&{index:number;anchor:number;fee:number};
const raw=(value:string)=>Transaction.fromRaw(unhex(value));
const change=(tx:Transaction):Coin=>({txid:tx.id,vout:0,value:Number(tx.getOutput(0).amount!)});
const minimumChange=546,minimumDeposit=330,maxChildVsize=1000;
const sum=(coins:Coin[])=>coins.reduce((n,coin)=>n+coin.value,0);
const point=(coin:Coin)=>`${coin.txid}:${coin.vout}`;

function feeStep({parent,material}:Target,rate:number):FeeStep{
 const index=Array.from({length:parent.outputsLength},(_,i)=>i).find(i=>hex(parent.getOutput(i).script!)===hex(P2A.script));
 if(index===undefined)throw new Error("Missing fee anchor in the saved unilateral exit.");
 const size=TxWeightEstimator.create().addP2AInput().addKeySpendInput(true).addP2TROutput().vsize();
 return {parent,material,index,anchor:Number(parent.getOutput(index).amount),fee:Math.ceil(rate*(parent.vsize+Number(size.value)))};
}

// The coordinator confirms each parent and its child before starting the next
// pair. Only the first child needs external funds. Compute backwards so each
// intermediate output covers the rest of the route AND the SDK change floor.
function quoteExitFunding(wallet:OnchainWallet,coins:Awaited<ReturnType<OnchainWallet["getCoins"]>>,parents:Target[],feeRate:number,alreadyPaid:number,
 payoutAlreadyFunded:boolean,reserved:ReadonlySet<string>,carry:Coin[],feeLimit:number){
 const rate=Math.max(OnchainWallet.MIN_FEE_RATE,feeRate);
 const steps=parents.map(parent=>feeStep(parent,rate));
 if(!steps.length)return {steps,inputs:[] as Coin[],totalFeeSats:alreadyPaid};
 const unique=new Set<string>();
 for(const coin of coins){
  if(unique.has(point(coin))||!Number.isSafeInteger(coin.value)||coin.value<1)throw new Error("The onchain balance could not be verified.");
  unique.add(point(coin));
 }
 const available=coins.filter(coin=>!reserved.has(point(coin)));
 const pending=available.filter(coin=>!coin.status.confirmed);
 const confirmed=available.filter(coin=>coin.status.confirmed);
 // Saved changes are signed dependencies of this exact plan, never wallet
 // confirmations. A restored plan can continue even before publication.
 const candidates=[...confirmed,...carry.filter(c=>!unique.has(point(c))&&!reserved.has(point(c)))].sort((a,b)=>b.value-a.value);
 const [first,...rest]=steps;
 let remaining=minimumChange,base=alreadyPaid;
 for(const step of rest.reverse()){
  remaining=Math.max(minimumChange,remaining+step.fee-step.anchor);
  base+=step.fee;
 }
 // After an interrupted checkpoint prefer the same plan's change even
 // if an unrelated, larger payment arrived in the meantime.
 const ready=carry.find(c=>c.value>=remaining+first.fee-first.anchor&&candidates.some(candidate=>point(candidate)===point(c)));
 if(ready&&base+first.fee<=feeLimit)return {steps,inputs:[ready],totalFeeSats:base+first.fee};
 const estimator=TxWeightEstimator.create().addP2AInput().addP2TROutput();
 let funding:ExitFunding|undefined,availableValue=0;
 for(let n=1;n<=candidates.length+1;n++){
  const size=Number(estimator.addKeySpendInput(true).vsize().value);
  const fee=Math.ceil(rate*(first.parent.vsize+size)),totalFeeSats=base+fee;
  if(size>maxChildVsize||totalFeeSats>feeLimit)break;
  const required=Math.max(1,remaining+fee-first.anchor);
  // Compare a single deposit alone and alongside each affordable prefix.
  const topUp=Math.max(minimumDeposit,required-availableValue);
  if(!funding||topUp<funding.topUp)funding={address:wallet.address,topUp,feeRate,totalFeeSats,payoutAlreadyFunded,
    confirmed:sum(confirmed),pending:sum(pending),reserved:sum(coins)-sum(available)};
  if(n>candidates.length)break;
  availableValue+=candidates[n-1].value;
  if(availableValue>=required)return {steps:[{...first,fee},...steps.slice(1)],inputs:candidates.slice(0,n),totalFeeSats};
 }
 if(!funding)throw new Error("Network fees exceed the unilateral exit limit. Try again when fees fall.");
 return {funding};
}

// bumpAnchor selects only enough coins for one parent. Use the SDK transaction
// and signer with the full selection instead. No provider or broadcast here.
async function signExitFee(keys:WalletKeys,wallet:OnchainWallet,step:FeeStep,inputs:Coin[]){
 const {parent,index,anchor,fee}=step,{script,tapInternalKey}=wallet.onchainP2TR;
 const change=sum(inputs)+anchor-fee;
 if(!inputs.length||!Number.isSafeInteger(change)||change<minimumChange)throw new Error("The unilateral exit fee selection changed.");
 const child=new Transaction({version:3,allowLegacyWitnessUtxo:true});
 child.addInput({txid:parent.id,index,witnessUtxo:{script:P2A.script,amount:BigInt(anchor)}});
 for(const coin of inputs)child.addInput({txid:coin.txid,index:coin.vout,witnessUtxo:{script:script!,amount:BigInt(coin.value)},tapInternalKey});
 child.addOutput({script:script!,amount:BigInt(change)});
 const signed=await keys.bitcoin.sign(child);
 for(let i=1;i<signed.inputsLength;i++)signed.finalizeIdx(i);
 return signed.hex;
}

export type ExitFundingSession={
 keys:WalletKeys;feeWallet:OnchainWallet;provider:OnchainProvider;intents:Pick<IntentRepository,"getLockedVtxoOutpoints">;
 current:()=>void;replicas:RecoveryReplicas;records:Map<string,RecoveryHead>;abort:AbortController;
};

// One plan covers saved ancestors, the remaining parents and the payout.
// The journal still owns the exact child and its backup before change can
// fund another step. A historical payout is never replaced by a new quote.
export async function prepareExitFees(o:ExitFundingSession,materials:EscrowExitMaterial[],parent:Transaction,scope:string,
 retained?:{p:BitcoinDisputePreparation;feePlan:unknown}){
 const {accountID:account,recovery:key}=o.keys,feeAddress=o.feeWallet.address;
 const checkpoint={retryUnavailable:o.abort.signal};
 const walletFees=await feeRecords(account,key,feeAddress);o.current();
 // The journal must survive a failed backup even before the final payout
 // child exists. Older attempts keyed it by their already saved payout.
 const id=retained&&retained.feePlan===undefined?retained.p.id:scope;
 const prior=walletFees.filter(f=>f.budget?.id===id);
 const feeRate=retained?.p.feeRate??prior[0]?.feeRate??await o.provider.getFeeRate();o.current();
 if(!Number.isFinite(feeRate)||feeRate<1||feeRate>1000)throw new Error("Bitcoin fee estimate is unavailable. Try again.");
 const options={account,key,feeWallet:o.feeWallet,provider:o.provider,replicas:o.replicas,records:o.records,abort:o.abort,checkpoint,
  feeRate,maxFee:bitcoinExitFeeLimit,authority:async()=>o.current(),progress:()=>{}};
 const saved=new Map(prior.map(f=>[raw(f.parent).id,f]));
 const graph=await exitFeeParents(options,materials,saved);o.current();
 const {standaloneRoots}=graph,budget={id,limit:options.maxFee-graph.fixedFees};
 const existing:typeof graph.needed=[],remaining:Target[]=[],carry:Coin[]=[];
 let ancestorFee=graph.fixedFees;
 const parentIDs=new Set<string>();
 for(const item of graph.needed){
  const tx=item.parent;
  parentIDs.add(tx.id);
  const record=saved.get(tx.id);
  if(!record){remaining.push(item);continue;}
  if(record.parent!==tx.hex||record.outpoint!==item.material.outpoint||record.packageID!==packageIDFor(item.material)||
   !sameRecoveryValue(record.budget,budget)||record.feeRate!==feeRate)
   throw new Error("The saved unilateral exit fees differ from this trade. Restore the original fee review.");
  existing.push(item);carry.push(change(raw(record.child)));ancestorFee+=record.fee;
 }
 if(budget.limit<1||existing.length!==prior.length)throw new Error("Restore all saved unilateral exit fees before continuing.");
 if(walletFees.some(f=>f.budget?.id!==id&&parentIDs.has(raw(f.parent).id)))
  throw new Error("Another saved payment already covers an escrow transaction. Check again after it confirms.");
 const ancestors={feeSats:ancestorFee,children:carry.map(c=>c.txid),budget};
 if(retained?.feePlan!==undefined&&(remaining.length||retained.feePlan!==recoveryDigest({ancestors,standaloneRoots})))
  throw new Error("Restore all saved unilateral exit fees before continuing.");
 if(!retained)remaining.push({parent});
 const locked=await o.intents.getLockedVtxoOutpoints();o.current();
 const local=await localFinancialReservations(account,key);o.current();
 const reserved=reservedFeeCoins(walletFees);
 for(const input of [...locked,...reservedInputs(local)])reserved.add(`${input.txid}:${input.vout}`);
 const coins=remaining.length?await o.feeWallet.getCoins():[];o.current();
 const alreadyPaid=retained?bitcoinExitTotal(retained.p.feeSats,ancestorFee):ancestorFee;
 const quote=quoteExitFunding(o.feeWallet,coins,remaining,feeRate,alreadyPaid,!!retained,reserved,carry,options.maxFee);
 if(quote.funding)return {funding:quote.funding};

 // Replay verified journal entries first. Each new fee carries its own
 // parent and material, and consumes only the preceding signed change.
 let inputs=quote.inputs;
 let payout:Pick<BitcoinDisputePreparation,"child"|"feeSats"|"feeRate"|"feeAddress"|"feeRoots">|undefined=retained?.p;
 for(const item of [...existing,...quote.steps]){
  const step="fee" in item?item:undefined;
  if(item.material){
   const fee=await feeChild({...options,material:item.material,provider:graph.construction,feeBudget:budget,
    feeReview:step?undefined:ancestors.children,
    plannedFee:step?{inputs:inputs.map(point),sign:()=>signExitFee(o.keys,o.feeWallet,step,inputs)}:undefined,
    verifyFee:(child,roots)=>verifyBitcoinRoot(child,roots,feeAddress)},item.parent.hex);
   o.current();
   const child=raw(fee.child);
   if(step){
    if(fee.fee!==step.fee)throw new Error("The unilateral exit fee differs from its quote.");
    inputs=[change(child)];ancestors.children.push(child.id);ancestors.feeSats+=fee.fee;
   }else if(fee.child!==saved.get(item.parent.id)!.child)throw new Error("The saved unilateral exit fee changed.");
   graph.remember(child);
   continue;
  }
  if(!step||payout)throw new Error("The unilateral exit fee plan changed.");
  const childHex=await signExitFee(o.keys,o.feeWallet,step,inputs);o.current();
  const child=raw(childHex),feeRoots:Record<string,string>={};let inputValue=0n;
  for(const input of inputs){
   const source=Transaction.fromRaw(await graph.construction.getRawTransaction(input.txid));o.current();
   const output=source.getOutput(input.vout);
   if(source.id!==input.txid||output.amount!==BigInt(input.value)||hex(output.script!)!==hex(o.feeWallet.onchainP2TR.script!))throw new Error("Bitcoin fee prevouts differ.");
   feeRoots[source.id]=source.hex;inputValue+=output.amount;
  }
  await verifyBitcoinRoot(childHex,{[parent.id]:parent.hex,...feeRoots},feeAddress);o.current();
  await checkBitcoinInputs(graph.construction,child,parent);o.current();
  await checkRetainedBitcoinInputs(account,key,feeAddress,[child]);o.current();
  if(inputValue-child.getOutput(0).amount! !==BigInt(step.fee))throw new Error("The payout fee differs from its quote.");
  payout={child:childHex,feeSats:step.fee,feeRate,feeAddress,feeRoots};
 }
 if(!payout||ancestors.feeSats+payout.feeSats!==quote.totalFeeSats)throw new Error("The unilateral exit total changed.");
 return {ancestors,standaloneRoots,payout};
}
