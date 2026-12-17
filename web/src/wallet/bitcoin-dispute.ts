import {verifyActorMessage} from "../trade/signatures";
import {P2A,Transaction,TxWeightEstimator,getNetwork,timelockToSequence} from "@arkade-os/sdk";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR,NETWORK,hex,type Trade} from "../protocol";
import {CHAIN} from "../deployment";
import {binding,details,participant,payoutExecutor,rulingBundle,payouts,rulingUsesBitcoin,rulingDigest,verifyTradeConsent,verifiedTraderCommandBytes} from "../trade/model";
import {escrowPath} from "./contracts.gen";
import {escrowContract} from "./contracts";
import type {EscrowExitMaterial} from "./escrow-exit";
import {mergeExitRoots,verifyBitcoinRoot,verifyExitGraph} from "./exit";
import {rawTx,financialPSBT} from "./psbt";
import {MAX_RECOVERY_BYTES} from "./recovery";
import {sameRecoveryValue} from "./recovery-store";

// Reconstruct and verify the signed payout without signing or broadcasting.
export type BitcoinDisputePackage={
 format:"arket.bitcoin-dispute.v1";trade:string;generation:string;ruling:string;
 parent:string;child:string;feeSats:number;feeRate:number;feeAddress:string;
 materials:EscrowExitMaterial[];feeRoots:Record<string,string>;feeConsent:{actor:string;signature:string};
};
const allSignature=(value:Uint8Array)=>value.length===64||value.length===65&&value[64]===1;
const encode=(value:unknown)=>new TextEncoder().encode(JSON.stringify(value));
const packageLimit=MAX_RECOVERY_BYTES/2;
export const bitcoinExitFeeLimit=100_000;
export function bitcoinExitTotal(payout:number,ancestors:number){
 if(!Number.isSafeInteger(payout)||payout<1||!Number.isSafeInteger(ancestors)||ancestors<0||payout>bitcoinExitFeeLimit-ancestors)
  throw new Error("Bitcoin network fees are outside the unilateral exit limit.");
 return payout+ancestors;
}
function scope(trade:Trade){
 const d=details(trade);
 verifyTradeConsent(trade,d);
 // verifyTradeConsent authenticates the ruling for a dispute.
 if(d.outcome!=="dispute"||!d.ruling)throw new Error("Bitcoin settlement needs the signed ruling.");
 const executor=payoutExecutor(trade,d);
 if(!rulingUsesBitcoin(trade,d))throw new Error("Bitcoin dispute needs the designated trader's exact ruling consent.");
 // payouts validates current range, deposits, paired scripts and conservation.
 const outputs=payouts(trade,d),approved=financialPSBT(rulingBundle(trade,d).signedArkTx);
 if(approved.outputsLength!==outputs.length+1||outputs.some((out,i)=>approved.getOutput(i).amount!==out.amount||hex(approved.getOutput(i).script!)!==hex(out.script))||
  approved.getOutput(outputs.length).amount!==0n||hex(approved.getOutput(outputs.length).script!)!==hex(P2A.script))
  throw new Error("Bitcoin dispute awards differ from the platform's exact signed settlement.");
 const bitcoinOutputs=outputs.map(output=>{
  if(!output.owner)return output;
  const address=participant(trade,output.owner,d).bitcoinAddress;
  const tx=new Transaction();
  tx.addOutputAddress(address,output.amount,getNetwork(CHAIN.sdk));
  const script=tx.getOutput(0).script!;
  if(script.length!==34||script[0]!==0x51||script[1]!==32)throw new Error("Invalid signed Bitcoin payout address.");
  return {...output,script};
 });
 return {d,executor,outputs:bitcoinOutputs};
}
export const bitcoinDisputeFeeBytes=(value:Pick<BitcoinDisputePackage,"trade"|"generation"|"ruling"|"parent"|"child"|"feeSats"|"feeRate"|"feeAddress">)=>
 encode(["arket.bitcoin-dispute-fee.v1",NETWORK,COORDINATOR,value.trade,value.generation,value.ruling,value.parent,value.child,value.feeSats,value.feeRate,value.feeAddress]);
// The package independently authorizes its payout. Ancestor spending also needs
// the designated trader's exact reviewed fee children, not a copied state label.
export function verifyBitcoinAuthorization(trade:Trade){
 const d=details(trade),value=d.bitcoin,c=value?.consent?.command;
 const commandBytes=c&&verifiedTraderCommandBytes(trade.id,value.consent);
 if(!commandBytes||c.action!=="bitcoin"||c.actor!==participant(trade,payoutExecutor(trade)).actor||
  value.generation!==d.generation||value.ruling!==rulingDigest(d.ruling!)||value.digest!==hex(sha256(commandBytes)))throw new Error("Bitcoin settlement needs its exact signed fee approval.");
 const approved=JSON.parse(c.payload).bitcoin;
 if(!approved||!value.ancestors||approved.generation!==value.generation||approved.ruling!==value.ruling||approved.child!==value.child||approved.feeSats!==value.feeSats||approved.feeRate!==value.feeRate||approved.feeAddress!==value.feeAddress||
  !sameRecoveryValue(approved.ancestors,value.ancestors)||!sameRecoveryValue(approved.feeRoots,value.feeRoots)||
  hex(financialPSBT(approved.parent).unsignedTx)!==hex(financialPSBT(value.parent).unsignedTx)||financialPSBT(value.parent).id!==value.operation)
  throw new Error("Bitcoin settlement changed its exact signed fee approval.");
 bitcoinExitTotal(value.feeSats,value.ancestors.feeSats);
 return value;
}
export function bitcoinDisputeTemplate(trade:Trade){
 return buildBitcoinDisputeTemplate(trade,scope(trade));
}
function buildBitcoinDisputeTemplate(trade:Trade,{d,executor,outputs}:ReturnType<typeof scope>){
 const tx=new Transaction({version:3,lockTime:0});
 const delay={type:"seconds" as const,value:BigInt(d.delay)};
 const contract=escrowContract(binding(trade,"maker_bond",d));
 const leaf=contract.scripts[executor==="seller"?escrowPath.sellerExit:escrowPath.buyerExit];
 const selected=contract.findLeaf(hex(leaf)),sequence=timelockToSequence(delay);
 for(const lock of d.locks){
  tx.addInput({txid:lock.txid,index:lock.vout,sequence,
   witnessUtxo:{script:contract.pkScript,amount:BigInt(lock.value)},tapLeafScript:[selected]});
 }
 for(const output of outputs)tx.addOutput({script:output.script,amount:output.amount});
 tx.addOutput({script:P2A.script,amount:0n});
 return tx;
}
export async function verifyBitcoinDispute(trade:Trade,value:BitcoinDisputePackage){
 if(encode(value).length>packageLimit)throw new Error("Bitcoin dispute package exceeds its recovery size limit.");
 const approved=scope(trade),{d,executor,outputs}=approved,expected=buildBitcoinDisputeTemplate(trade,approved);
 if(Object.keys(value).some(key=>!["format","trade","generation","ruling","parent","child","feeSats","feeRate","feeAddress","materials","feeRoots","feeConsent"].includes(key)))
  throw new Error("Bitcoin dispute package contains unrelated data.");
 if(value.format!=="arket.bitcoin-dispute.v1"||value.trade!==trade.id||value.generation!==d.generation||value.ruling!==rulingDigest(d.ruling!)||
  !Array.isArray(value.materials)||value.materials.length!==d.locks.length||!value.feeRoots||typeof value.feeRoots!=="object"||Array.isArray(value.feeRoots)||
  !Number.isFinite(value.feeRate)||value.feeRate<1||!value.feeAddress)
  throw new Error("Bitcoin dispute package differs from the current signed ruling.");
 bitcoinExitTotal(value.feeSats,d.bitcoin ? d.bitcoin.ancestors.feeSats : 0);
 if(value.feeConsent?.actor!==participant(trade,executor).actor||!verifyActorMessage(value.feeConsent.actor,value.feeConsent.signature,bitcoinDisputeFeeBytes(value)))
  throw new Error("Bitcoin dispute network fee needs the designated trader's exact approval.");
 const parent=rawTx(value.parent),child=rawTx(value.child),sources:Record<string,string>={},ancestors=new Map<string,Transaction>();
 if(hex(parent.unsignedTx)!==hex(expected.unsignedTx))throw new Error("Bitcoin dispute payout changes its exact inputs, amounts or recipients.");
 for(const [index,lock]of d.locks.entries()){
  const material=value.materials[index];
  if(Object.keys(material).some(key=>!["kind","outpoint","script","value","package","roots","escrow","holder"].includes(key)))
   throw new Error("Bitcoin dispute ancestry contains unrelated data.");
  if(material.kind!=="escrow"||material.outpoint!==`${lock.txid}:${lock.vout}`||material.script!==lock.script||material.value!==lock.value||
   !sameRecoveryValue(material.escrow,binding(trade,lock.role,d)))
   throw new Error("Bitcoin dispute ancestry changes an original escrow binding.");
  const graph=await verifyExitGraph(material);
  mergeExitRoots(sources,material.roots);
  mergeExitRoots(sources,Object.fromEntries(graph.steps.flatMap(step=>step.kind==="bump"?[[step.parentTxid,step.parentHex]]:[])));
  for(const step of graph.steps)if(step.kind==="bump")ancestors.set(step.parentTxid,rawTx(step.parentHex));
  const witness=parent.getInput(index).finalScriptWitness,expectedLeaf=expected.getInput(index).tapLeafScript![0];
  // The VM checks signatures/control blocks too. Bind the selected leaf so an
  // alternative quorum cannot masquerade as the designated peer + arbiter.
  if(!witness||witness.length!==4||!allSignature(witness[0])||!allSignature(witness[1])||hex(witness.at(-2)!)!==hex(expectedLeaf[1].slice(0,-1)))
   throw new Error(`Bitcoin dispute requires the designated ${executor} and arbiter witnesses.`);
 }
 // Independently valid branches can still spend the same ancestor. Check the
 // combined closure, not just each output's graph in isolation.
 const spent=new Map<string,string>();
 if(ancestors.size>512)throw new Error("Bitcoin dispute ancestry exceeds its verification bound.");
 for(const tx of [...ancestors.values(),parent,child])for(let i=0;i<tx.inputsLength;i++){
  const input=tx.getInput(i),point=`${hex(input.txid!)}:${input.index}`,previous=spent.get(point);
  if(previous&&previous!==tx.id)throw new Error("Bitcoin dispute package contains conflicting input spends.");
  spent.set(point,tx.id);
 }
 const parentRoots=Object.fromEntries(d.locks.map(lock=>{
  if(!sources[lock.txid])throw new Error("Bitcoin dispute is missing its exact escrow ancestor.");
  return [lock.txid,sources[lock.txid]];
 }));
 await verifyBitcoinRoot(value.parent,parentRoots,value.feeAddress);
 const anchor=child.getInput(0),sponsorRoots:Record<string,string>={[parent.id]:value.parent},feeInputs=new Set<string>();let total=0n;
 const destination=new Transaction();destination.addOutputAddress(value.feeAddress,1n,getNetwork(CHAIN.sdk));
 if(hex(destination.getOutput(0).script!).slice(0,4)!=="5120"||destination.getOutput(0).script!.length!==34||
  parent.version!==3||parent.vsize>10000||child.version!==3||child.inputsLength<2||child.inputsLength>100||child.outputsLength!==1||
  !anchor.txid||hex(anchor.txid)!==parent.id||anchor.index!==parent.outputsLength-1||child.getOutput(0).amount!<330n||
  hex(child.getOutput(0).script!)!==hex(destination.getOutput(0).script!))throw new Error("Bitcoin dispute fee child changes its anchor or sponsor change.");
 for(let index=1;index<child.inputsLength;index++){
  const input=child.getInput(index),id=input.txid&&hex(input.txid),point=`${id}:${input.index}`;
  if(!id||input.index===undefined||id===parent.id||feeInputs.has(point)||d.locks.some(lock=>`${lock.txid}:${lock.vout}`===point)||!value.feeRoots[id])
   throw new Error("Bitcoin dispute fee inputs are missing, duplicated or overlap escrow.");
  const previous=rawTx(value.feeRoots[id]),output=previous.getOutput(input.index);
  if(input.finalScriptWitness?.length!==1||!allSignature(input.finalScriptWitness[0]))throw new Error("Bitcoin dispute fee signatures must bind every input and output.");
  if(previous.id!==id||!output?.amount||!output.script||hex(output.script)!==hex(destination.getOutput(0).script!))
   throw new Error("Bitcoin dispute fees must use the sponsor's separate owned inputs.");
  feeInputs.add(point);sponsorRoots[id]=value.feeRoots[id];total+=output.amount;
 }
 if(Object.keys(value.feeRoots).some(id=>!Object.hasOwn(sponsorRoots,id))||total-child.getOutput(0).amount! !==BigInt(value.feeSats))
  throw new Error("Bitcoin dispute fee differs from its exact signed funding.");
 const weight=TxWeightEstimator.create().addP2AInput();
 for(let index=1;index<child.inputsLength;index++)weight.addKeySpendInput(child.getInput(index).finalScriptWitness?.[0]?.length===64);
 weight.addOutputScript(child.getOutput(0).script!);
 if(Number(weight.vsize().value)>1000||value.feeSats<Math.ceil(value.feeRate*(parent.vsize+Number(weight.vsize().value))))
  throw new Error("Bitcoin dispute fee child exceeds relay limits or its approved estimate.");
 await verifyBitcoinRoot(value.child,sponsorRoots,value.feeAddress);
 return {parent,child,ancestors,feeSats:value.feeSats,poolSats:d.locks.reduce((sum,lock)=>sum+lock.value,0),
  awards:outputs.map(out=>({owner:out.owner??"arbiter",sats:Number(out.amount)}))};
}
