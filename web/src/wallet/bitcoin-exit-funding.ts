import {OnchainWallet,P2A,Transaction,TxWeightEstimator} from "@arkade-os/sdk";
import {hex} from "../protocol";
import type {WalletKeys} from "./keys";

export type ExitFunding={
 address:string;topUp:number;confirmed:number;pending:number;reserved:number;
 totalFeeSats:number;feeRate:number;payoutAlreadyFunded:boolean;
};

type Coin={txid:string;vout:number;value:number};
export type FeeStep={parent:Transaction;index:number;anchor:number;fee:number};
const minimumChange=546,minimumDeposit=330,maxChildVsize=1000;
const sum=(coins:Coin[])=>coins.reduce((n,coin)=>n+coin.value,0);
const point=(coin:Coin)=>`${coin.txid}:${coin.vout}`;

function feeStep(parent:Transaction,rate:number):FeeStep{
 const index=Array.from({length:parent.outputsLength},(_,i)=>i).find(i=>hex(parent.getOutput(i).script!)===hex(P2A.script));
 if(index===undefined)throw new Error("Missing fee anchor in the saved unilateral exit.");
 const size=TxWeightEstimator.create().addP2AInput().addKeySpendInput(true).addP2TROutput().vsize();
 return {parent,index,anchor:Number(parent.getOutput(index).amount),fee:Math.ceil(rate*(parent.vsize+Number(size.value)))};
}

// The coordinator confirms each parent and its child before starting the next
// pair. Only the first child needs external funds. Compute backwards so each
// intermediate output covers the rest of the route AND the SDK change floor.
export async function quoteExitFunding(wallet:OnchainWallet,parents:Transaction[],feeRate:number,alreadyPaid:number,
 payoutAlreadyFunded:boolean,reserved:ReadonlySet<string>,carry:Coin[],feeLimit:number){
 const rate=Math.max(OnchainWallet.MIN_FEE_RATE,feeRate);
 const steps=parents.map(parent=>feeStep(parent,rate));
 if(!steps.length)return {steps,inputs:[] as Coin[],totalFeeSats:alreadyPaid};
 const coins=await wallet.getCoins();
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
export async function signExitFee(keys:WalletKeys,wallet:OnchainWallet,step:FeeStep,inputs:Coin[]){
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
