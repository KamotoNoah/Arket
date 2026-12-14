import {DisputeDeliveryStorageError} from "./relay-delivery";
import {P2A,SingleKey,Transaction,TxWeightEstimator,getNetwork,timelockToSequence,type OnchainProvider} from "@arkade-os/sdk";
import {schnorr} from "@noble/curves/secp256k1.js";
import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {encrypt,decrypt,getConversationKey} from "nostr-tools/nip44";
import {gzipSync,gunzipSync} from "fflate";
import {COORDINATOR,NETWORK,hex,unhex,toBase64,fromBase64,type Trade} from "../protocol";
import {CHAIN} from "../deployment";
import {binding,details,participant,payoutExecutor,rulingBundle,payouts,rulingUsesBitcoin,rulingDigest,verifyTradeConsent,tradeCommandBytes} from "../trade/model";
import {escrowPath} from "./contracts.gen";
import {escrowContract} from "./contracts";
import type {EscrowExitMaterial} from "./escrow-exit";
import {mergeExitRoots,verifyBitcoinRoot,verifyExitGraph} from "./exit";
import {verifyRuling} from "./dispute";
import {financialPSBT} from "./psbt";
import {tradeKeys,type WalletKeys} from "./keys";
import {MAX_RECOVERY_BYTES,decodeRecovery,recoveryBundle,type RecoveryRecord} from "./recovery";
import {admitRecoveryRecord,recoveryDigest,recoveryRecord,sameRecoveryValue} from "./recovery-store";

// Read-only policy verification and encrypted delivery. No wallet owner or
// financial signing/broadcast path; construction and script checks reuse SDK/VM.
export type BitcoinDisputePackage={
 format:"arket.bitcoin-dispute.v1";trade:string;generation:string;ruling:string;
 parent:string;child:string;feeSats:number;feeRate:number;feeAddress:string;
 materials:EscrowExitMaterial[];feeRoots:Record<string,string>;feeConsent:{actor:string;signature:string};
};
export type BitcoinDisputeSummary={parent:string;child:string;feeSats:number;poolSats:number;
 awards:{owner:"buyer"|"seller"|"arbiter";sats:number}[]};
export type BitcoinDisputeObservation={state:"pending"|"confirmed"|"conflict";parentPresent:boolean;childPresent:boolean;parentConfirmed:boolean;childConfirmed:boolean};
export type BitcoinDisputeDelivery={format:"arket.bitcoin-dispute-delivery.v1";trade:string;generation:string;ruling:string;
 recipient:string;digest:string;ciphers:string[];signature:string};
export {DisputeDeliveryStorageError} from "./relay-delivery";
const bytes=(value:string)=>{
 if(typeof value!=="string"||!value.length||value.length%2||!/^[a-f0-9]+$/.test(value))throw new Error("Bitcoin dispute package contains invalid bytes.");
 return unhex(value);
};
const raw=(value:string)=>Transaction.fromRaw(bytes(value));
const allSignature=(value:Uint8Array)=>value.length===64||value.length===65&&value[64]===1;
const encode=(value:unknown)=>new TextEncoder().encode(JSON.stringify(value));
const packageLimit=MAX_RECOVERY_BYTES/2;
export const bitcoinExitFeeLimit=100_000;
export function bitcoinExitTotal(payout:number,ancestors:number){
 if(!Number.isSafeInteger(payout)||payout<1||!Number.isSafeInteger(ancestors)||ancestors<0||payout>bitcoinExitFeeLimit-ancestors)
  throw new Error("Bitcoin network fees are outside the unilateral exit limit.");
 return payout+ancestors;
}
function bounded(value:unknown,limit=packageLimit){
 const encoded=encode(value);if(encoded.length>limit)throw new Error("Bitcoin dispute package exceeds its delivery limit.");return encoded;
}
function scope(trade:Trade){
 const d=details(trade);
 verifyTradeConsent(trade,d);
 verifyRuling(trade,undefined,d);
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
 if(!value||!c||c.action!=="bitcoin"||c.actor!==participant(trade,payoutExecutor(trade)).actor||c.trade_id!==trade.id||c.network!==NETWORK||c.coordinator!==COORDINATOR||
  value.generation!==d.generation||value.ruling!==rulingDigest(d.ruling!)||value.digest!==hex(sha256(tradeCommandBytes(c)))||
  !ed25519.verify(bytes(value.consent.signature),tradeCommandBytes(c),bytes(c.actor)))throw new Error("Bitcoin settlement needs its exact signed fee approval.");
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
 for(const lock of d.locks){
  tx.addInput({txid:lock.txid,index:lock.vout,sequence:timelockToSequence(delay),
   witnessUtxo:{script:contract.pkScript,amount:BigInt(lock.value)},tapLeafScript:[contract.findLeaf(hex(leaf))]});
 }
 for(const output of outputs)tx.addOutput({script:output.script,amount:output.amount});
 tx.addOutput({script:P2A.script,amount:0n});
 return tx;
}
export async function verifyBitcoinDispute(trade:Trade,value:BitcoinDisputePackage):Promise<BitcoinDisputeSummary>{
 return (await verifyDisputePackage(trade,value)).summary;
}
async function verifyDisputePackage(trade:Trade,value:BitcoinDisputePackage){
 bounded(value);
 const approved=scope(trade),{d,executor,outputs}=approved,expected=buildBitcoinDisputeTemplate(trade,approved);
 if(Object.keys(value).some(key=>!["format","trade","generation","ruling","parent","child","feeSats","feeRate","feeAddress","materials","feeRoots","feeConsent"].includes(key)))
  throw new Error("Bitcoin dispute package contains unrelated data.");
 if(value.format!=="arket.bitcoin-dispute.v1"||value.trade!==trade.id||value.generation!==d.generation||value.ruling!==rulingDigest(d.ruling!)||
  !Array.isArray(value.materials)||value.materials.length!==d.locks.length||!value.feeRoots||typeof value.feeRoots!=="object"||Array.isArray(value.feeRoots)||
  !Number.isFinite(value.feeRate)||value.feeRate<1||!value.feeAddress)
  throw new Error("Bitcoin dispute package differs from the current signed ruling.");
 bitcoinExitTotal(value.feeSats,d.bitcoin?.ancestors?.feeSats??0);
 if(value.feeConsent?.actor!==participant(trade,executor).actor||!ed25519.verify(bytes(value.feeConsent.signature),bitcoinDisputeFeeBytes(value),bytes(value.feeConsent.actor)))
  throw new Error("Bitcoin dispute network fee needs the designated trader's exact approval.");
 const parent=raw(value.parent),child=raw(value.child),sources:Record<string,string>={},ancestors=new Map<string,Transaction>();
 if(hex(parent.unsignedTx)!==hex(expected.unsignedTx))throw new Error("Bitcoin dispute payout changes its exact inputs, amounts or recipients.");
 for(const [index,lock]of d.locks.entries()){
  const material=value.materials[index];
  if(Object.keys(material).some(key=>!["kind","outpoint","script","value","package","roots","escrow","holder"].includes(key)))
   throw new Error("Bitcoin dispute ancestry contains unrelated data.");
  if(material.kind!=="escrow"||material.outpoint!==`${lock.txid}:${lock.vout}`||material.script!==lock.script||material.value!==lock.value||
   !sameRecoveryValue(material.escrow,binding(trade,lock.role)))
   throw new Error("Bitcoin dispute ancestry changes an original escrow binding.");
  const graph=await verifyExitGraph(material);
  mergeExitRoots(sources,material.roots);
  mergeExitRoots(sources,Object.fromEntries(graph.steps.flatMap(step=>step.kind==="bump"?[[step.parentTxid,step.parentHex]]:[])));
  for(const step of graph.steps)if(step.kind==="bump")ancestors.set(step.parentTxid,raw(step.parentHex));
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
  const previous=raw(value.feeRoots[id]),output=previous.getOutput(input.index);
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
 const summary:BitcoinDisputeSummary={parent:parent.id,child:child.id,feeSats:value.feeSats,poolSats:d.locks.reduce((sum,lock)=>sum+lock.value,0),
  awards:outputs.map(out=>({owner:out.owner??"arbiter",sats:Number(out.amount)}))};
 return {summary,ancestors};
}
// Explicit observation only: no signature, broadcast, retries or fence changes.
export async function observeBitcoinDispute(trade:Trade,value:BitcoinDisputePackage,provider:OnchainProvider,current:()=>void=()=>{}):Promise<BitcoinDisputeObservation>{
 const snapshot=structuredClone(value);
 const {summary,ancestors}=await verifyDisputePackage(structuredClone(trade),snapshot);
 return observeVerifiedDispute(snapshot,summary,provider,current,ancestors.values());
}
// The closure owns an immutable, authenticated invocation. Callers cannot supply
// a summary to bypass verification; observation always fetches fresh chain data.
export async function bitcoinDisputeVerification(trade:Trade,value:BitcoinDisputePackage){
 const snapshot=structuredClone(value),summary=await verifyBitcoinDispute(structuredClone(trade),snapshot);
 return {summary:structuredClone(summary),observe:(provider:OnchainProvider,current:()=>void=()=>{})=>observeVerifiedDispute(snapshot,summary,provider,current)};
}
async function observeVerifiedDispute(value:BitcoinDisputePackage,verified:BitcoinDisputeSummary,provider:OnchainProvider,current:()=>void,ancestors?:Iterable<Transaction>):Promise<BitcoinDisputeObservation>{
 const parent=raw(value.parent),child=raw(value.child);
 current();
 const status=async(id:string,expected:string)=>{
  try{
   const result=await provider.getTxStatus(id);
   current();
   if(typeof result.confirmed!=="boolean"||result.confirmed&&(!Number.isSafeInteger(result.blockHeight)||result.blockHeight!<1))throw new Error("Bitcoin dispute confirmation is incomplete.");
   if(hex(await provider.getRawTransaction(id))!==expected)throw new Error("Bitcoin dispute observed transaction differs from its exact package.");
   current();
   return {present:true,confirmed:result.confirmed};
  }catch(error){if((error as {status?:number}).status===404)return {present:false,confirmed:false};throw error;}
 };
 const [payout,fee]=await Promise.all([status(verified.parent,value.parent),status(verified.child,value.child)]);
 const observation={parentPresent:payout.present,childPresent:fee.present,parentConfirmed:payout.confirmed,childConfirmed:fee.confirmed};
 if(fee.present&&!payout.present)throw new Error("The saved Bitcoin fee child is present but its exact payout is unavailable. Retry observation.");
 current();
 const spends=new Map<string,Awaited<ReturnType<OnchainProvider["getTxOutspends"]>>|null>();let allObserved=true;
 for(const [tx,present,confirmed]of [[parent,payout.present,payout.confirmed],[child,fee.present,fee.confirmed]] as const)for(let index=0;index<tx.inputsLength;index++){
  const input=tx.getInput(index),id=hex(input.txid!);
  let observations=spends.get(id);if(observations===undefined){
   // An unpublished ancestor has no outspends yet. The pinned provider gives
   // 404 for its status but 500 for outspends; establish absence first, without
   // interpreting that 500 as unspent or cancellation. Dispatch still checks
   // actual inputs freshly after unrolling, and a present payout needs all reads.
   if(!present){
    if(id===parent.id&&!payout.present){spends.set(id,null);allObserved=false;continue;}
    try{await provider.getTxStatus(id);current();}
    catch(error){current();if((error as {status?:number}).status!==404)throw error;spends.set(id,null);allObserved=false;continue;}
   }
   try{observations=await provider.getTxOutspends(id);spends.set(id,observations);}
   catch(error){current();if(!present&&(error as {status?:number}).status===404){allObserved=false;continue;}throw error;}
  }
  if(observations===null){allObserved=false;continue;}
  current();
  const observed=observations[input.index!];
  // Some providers omit spender IDs. Independently fetched, exact confirmed
  // transaction bytes already bind these inputs; mempool presence does not.
  if(!observed||typeof observed.spent!=="boolean"||observed.spent&&!/^[a-f0-9]{64}$/.test(observed.txid??"")&&!(confirmed&&observed.txid===undefined))throw new Error("Bitcoin dispute input observation is incomplete.");
  if(observed.spent&&observed.txid!==undefined&&observed.txid!==tx.id)return {state:"conflict",...observation};
  if(observed.spent&&!present)throw new Error("Bitcoin inputs report the saved transaction but its exact bytes are unavailable. Retry observation.");
  if(!observed.spent)allObserved=false;
 }
 if(!payout.present&&ancestors)for(const tx of ancestors)for(let index=0;index<tx.inputsLength;index++){
  const input=tx.getInput(index),id=hex(input.txid!);
  let observations=spends.get(id);
  if(observations===undefined){
   try{await provider.getTxStatus(id);current();}
   catch(error){current();if((error as {status?:number}).status!==404)throw error;spends.set(id,null);continue;}
   observations=await provider.getTxOutspends(id);current();
   spends.set(id,observations);
  }
  if(!observations)continue;
  const spend=observations[input.index!];
  if(!spend||typeof spend.spent!=="boolean")
   throw new Error("Bitcoin dispute ancestor observation is incomplete.");
  if(!spend.spent)continue;
  const spenderID=spend.txid;
  if(!spenderID||!/^[a-f0-9]{64}$/.test(spenderID))throw new Error("Bitcoin dispute ancestor spender is missing.");
  if(spenderID===tx.id)continue;
  const confirmed=await provider.getTxStatus(spenderID);current();
  if(typeof confirmed.confirmed!=="boolean"||confirmed.confirmed&&(!Number.isSafeInteger(confirmed.blockHeight)||confirmed.blockHeight!<1))
   throw new Error("Bitcoin dispute ancestor confirmation is incomplete.");
  if(!confirmed.confirmed)continue;
  const spender=Transaction.fromRaw(await provider.getRawTransaction(spenderID));current();
  if(spender.id!==spenderID||!Array.from({length:spender.inputsLength},(_,i)=>spender.getInput(i))
   .some(prevout=>hex(prevout.txid!)===id&&prevout.index===input.index))
   throw new Error("Bitcoin dispute ancestor spender does not match its reported input.");
  return {state:"conflict",...observation};
 }
 return {state:payout.confirmed&&fee.confirmed&&allObserved?"confirmed":"pending",...observation};
}
const deliveryBytes=(value:Omit<BitcoinDisputeDelivery,"signature">)=>encode([value.format,NETWORK,COORDINATOR,value.trade,value.generation,value.ruling,value.recipient,value.digest,value.ciphers]);
export async function sealBitcoinDispute(trade:Trade,value:BitcoinDisputePackage,secret:Uint8Array,role:"buyer"|"seller"):Promise<BitcoinDisputeDelivery>{
 await verifyBitcoinDispute(trade,value);
 const identity=SingleKey.fromPrivateKey(secret),d=details(trade),recipient=participant(trade,role);
 if(hex(await identity.xOnlyPublicKey())!==d.arbiter)throw new Error("Bitcoin dispute delivery needs the platform key for this trade.");
 const plaintext=bounded(value),packed=toBase64(gzipSync(plaintext,{mtime:0}));
 const conversation=getConversationKey(secret,recipient.chat);
 try{
  const count=Math.ceil(packed.length/16000),ciphers:string[]=[];
  if(count>96)throw new Error("Bitcoin dispute package exceeds its delivery limit.");
  for(let index=0;index<count;index++)ciphers.push(encrypt(JSON.stringify({index,count,text:packed.slice(index*16000,(index+1)*16000)}),conversation));
  const message:Omit<BitcoinDisputeDelivery,"signature">={format:"arket.bitcoin-dispute-delivery.v1",trade:trade.id,generation:d.generation,
   ruling:rulingDigest(d.ruling!),recipient:recipient.actor,digest:hex(sha256(plaintext)),ciphers};
  const delivery={...message,signature:hex(await identity.signMessage(sha256(deliveryBytes(message))))};
  bounded(delivery,MAX_RECOVERY_BYTES-1024);return delivery;
 }finally{plaintext.fill(0);conversation.fill(0);}
}
export async function openBitcoinDispute(trade:Trade,delivery:BitcoinDisputeDelivery,keys:WalletKeys){
 bounded(delivery,MAX_RECOVERY_BYTES-1024);
 const {d}=scope(trade),own=tradeKeys(keys,trade.id);
 try{
  if(delivery.format!=="arket.bitcoin-dispute-delivery.v1"||delivery.trade!==trade.id||delivery.generation!==d.generation||delivery.ruling!==rulingDigest(d.ruling!)||
   delivery.recipient!==own.actor||!Array.isArray(delivery.ciphers)||!delivery.ciphers.length||delivery.ciphers.length>96||
   delivery.ciphers.some(cipher=>typeof cipher!=="string"||cipher.length>32768)||!/^[a-f0-9]{64}$/.test(delivery.digest)||
   !schnorr.verify(bytes(delivery.signature),sha256(deliveryBytes(delivery)),bytes(d.arbiter)))
   throw new Error("Bitcoin dispute delivery authentication or recipient differs.");
  if(Object.keys(delivery).some(key=>!["format","trade","generation","ruling","recipient","digest","ciphers","signature"].includes(key)))
   throw new Error("Bitcoin dispute delivery contains unrelated data.");
  const conversation=getConversationKey(own.chat,d.arbiter);
  try{
   const packed=delivery.ciphers.map((cipher,index)=>{
    const part=JSON.parse(decrypt(cipher,conversation));
    if(part.index!==index||part.count!==delivery.ciphers.length||typeof part.text!=="string"||part.text.length>16000)
     throw new Error("Bitcoin dispute delivery parts are missing or reordered.");
    return part.text;
   }).join("");
   const compressed=fromBase64(packed);
   if(compressed.length<18)throw new Error("Bitcoin dispute compressed delivery is invalid.");
   const size=new DataView(compressed.buffer).getUint32(compressed.length-4,true);
   if(size>packageLimit)throw new Error("Bitcoin dispute package exceeds its delivery limit.");
   const buffer=new Uint8Array(size+1),plaintext=gunzipSync(compressed,{out:buffer});
   try{
    if(plaintext.length!==size)throw new Error("Bitcoin dispute compressed delivery size differs.");
    if(hex(sha256(plaintext))!==delivery.digest)throw new Error("Bitcoin dispute delivery content differs.");
    const value=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plaintext)) as BitcoinDisputePackage;
    return {value,summary:await verifyBitcoinDispute(trade,value)};
   }finally{buffer.fill(0);compressed.fill(0);}
  }finally{conversation.fill(0);}
 }finally{own.persona.fill(0);own.chat.fill(0);}
}
// Cheap authenticated binding check before any decrypt/verify work: the
// arbiter's signature covers the exact trade, generation, ruling, recipient
// and digest, so this alone authenticates which package a delivery carries.
export function authenticateDeliveryBinding(trade: Trade, delivery: BitcoinDisputeDelivery, ownActor: string) {
  const d = details(trade);
  if (!d.ruling) throw new Error("Bitcoin dispute delivery needs the trade's signed ruling.");
  if (delivery.format !== "arket.bitcoin-dispute-delivery.v1" || delivery.trade !== trade.id ||
    delivery.generation !== d.generation || delivery.ruling !== rulingDigest(d.ruling) ||
    delivery.recipient !== ownActor || !Array.isArray(delivery.ciphers) || !delivery.ciphers.length || delivery.ciphers.length > 96 ||
    delivery.ciphers.some(cipher => typeof cipher !== "string" || cipher.length > 32768) ||
    !/^[a-f0-9]{64}$/.test(delivery.digest) || !/^[a-f0-9]{128}$/.test(delivery.signature) ||
    Object.keys(delivery).some(key => !["format", "trade", "generation", "ruling", "recipient", "digest", "ciphers", "signature"].includes(key)) ||
    !schnorr.verify(bytes(delivery.signature), sha256(deliveryBytes(delivery)), bytes(d.arbiter)))
    throw new Error("Bitcoin dispute delivery authentication or recipient differs.");
}
// An authenticated incoming file or relay arrival may add only this exact
// delivery to the recipient's existing recovery store. It cannot overwrite
// trade/financial records, mark a payment complete, release inputs or grant
// spending authority. File and relay imports share this one path; identical
// in-flight work for one trade coalesces, and the one-package-per-trade guard
// is enforced atomically at commit, outside the financial queue.
const deliveryAdmissions = new WeakMap<WalletKeys, Map<string, Promise<{ summary?: BitcoinDisputeSummary; duplicate?: true }>>>();
const deliveryQueues = new Map<string, Promise<void>>();
export function retainBitcoinDispute(trade: Trade, delivery: BitcoinDisputeDelivery, keys: WalletKeys, current: () => void) {
  // Authenticate THIS caller's exact binding before any coalescing: a forged
  // delivery asserting a valid digest must never ride a concurrent valid
  // attempt's shared verification. The refusal is a rejected promise, not a
  // synchronous throw, so parallel callers keep their own outcomes.
  const own = tradeKeys(keys, trade.id);
  try {
    authenticateDeliveryBinding(trade, delivery, own.actor);
    return retainCoalesced(trade, delivery, keys, current);
  } catch (error) {
    return Promise.reject(error);
  } finally { own.persona.fill(0); own.chat.fill(0); }
}
function retainCoalesced(trade: Trade, delivery: BitcoinDisputeDelivery, keys: WalletKeys, current: () => void) {
  const slot = `${keys.accountID}:${trade.id}`, identity = `${slot}:${delivery.digest}`;
  let admissions = deliveryAdmissions.get(keys);
  if (!admissions) deliveryAdmissions.set(keys, admissions = new Map());
  // Identical in-flight work shares one pass; competing packages for one
  // trade serialize outside the financial queue so the atomic guard sees
  // them in a deterministic order.
  const running = admissions.get(identity);
  if (running) return running;
  const chain = deliveryQueues.get(slot) ?? Promise.resolve();
  const attempt = chain.catch(() => {}).then(() => admitBitcoinDisputeDelivery(trade, delivery, keys, current));
  const tail = attempt.then(() => {}, () => {});
  deliveryQueues.set(slot, tail);
  admissions.set(identity, attempt);
  void tail.finally(() => {
    admissions.delete(identity);
    if (deliveryQueues.get(slot) === tail) deliveryQueues.delete(slot);
  });
  return attempt;
}
async function admitBitcoinDisputeDelivery(trade: Trade, delivery: BitcoinDisputeDelivery, keys: WalletKeys, current: () => void): Promise<{ summary?: BitcoinDisputeSummary; duplicate?: true }> {
  current();
  const own = tradeKeys(keys, trade.id);
  try { authenticateDeliveryBinding(trade, delivery, own.actor); } finally { own.persona.fill(0); own.chat.fill(0); }
  const entity = `bitcoin-outcome:${trade.id}:${delivery.digest}`;
  // Fast duplicate path: the canonical record authenticates without
  // decrypting or verifying the unchanged package again.
  const existing = await recoveryRecord(keys.accountID, entity).catch(cause => {
    throw new DisputeDeliveryStorageError("Could not read the dispute recovery record.", { cause });
  });
  current();
  if (existing) {
    const record = decodeRecovery(keys.recovery, existing.event, existing.parts);
    if (record.revision !== 1 || record.parent !== null || record.payload.kind !== "bitcoin-dispute-delivery" ||
      hex(sha256(bounded(record.payload.package))) !== delivery.digest)
      throw new Error("A different Bitcoin dispute package is already retained. Its exact signatures and reservations are preserved.");
    return { duplicate: true };
  }
  const opened = await openBitcoinDispute(trade, delivery, keys);
  current();
  // The encrypted record bytes are prepared before the write transaction; the
  // commit itself only re-checks the guard and stores. A competing valid
  // import that committed during verification wins deterministically.
  const payload = { kind: "bitcoin-dispute-delivery", package: opened.value };
  const digest = recoveryDigest(payload);
  const prepared = { entity, ...recoveryBundle(keys.recovery, { domain: "arket.recovery.v2", network: NETWORK, entity, revision: 1, parent: null, payload } as RecoveryRecord), digest, pending: 1 as const, background: 1 as const };
  const outcome = await admitRecoveryRecord(keys.accountID, `bitcoin-outcome:${trade.id}:`, entity, prepared,
    saved => saved.digest === digest, current).catch(cause => {
    current();
    throw new DisputeDeliveryStorageError("Could not retain the dispute recovery record.", { cause });
  });
  current();
  if (outcome.state === "conflict")
    throw new Error("A different Bitcoin dispute package is already retained. Its exact signatures and reservations are preserved.");
  if (outcome.state === "duplicate") return { duplicate: true };
  return { summary: opened.summary };
}
