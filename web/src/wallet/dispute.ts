import {SingleKey} from "@arkade-os/sdk";
import {encrypt,decrypt,getConversationKey} from "nostr-tools/nip44";
import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {NETWORK,COORDINATOR,hex,unhex,type Trade} from "../protocol";
import {
  chatCommitment,
  chatTranscriptDigest,
  details,
  roleOf,
  tradeCommandBytes,
  verifyDispute,
  verifyRuling,
  type SignedTradeCommand,
} from "../trade/model";
import {tradeKeys,type WalletKeys} from "./keys";
export {verifyDispute,verifyRuling,chatCommitment,chatTranscriptDigest} from "../trade/model";

const bytes=unhex;
export type SelectedEvidence={statement:string;chatDisclosure:"all"|"none";messages:{id:string;actor:string;text:string;salt:string;proof:SignedTradeCommand}[]};
function verifyChatDisclosure(trade:Trade,value:SelectedEvidence){
 const d=details(trade),boundary=d.disputeTranscript??[],ids=value.messages.map(m=>m.id);
 if(value.chatDisclosure==="none"){
  if(value.messages.length)throw new Error("Financial evidence must disclose no chat or the complete frozen chat.");
  return;
 }
 if(value.chatDisclosure!=="all"||ids.length!==boundary.length||ids.some((id,i)=>id!==boundary[i])||
  chatTranscriptDigest(value.messages.map(message=>message.proof))!==d.disputeTranscriptDigest)
  throw new Error("Financial evidence omits or changes the complete frozen chat.");
 for(const message of value.messages){
  const proof=message.proof,c=proof?.command;
  if(!c||c.command_id!==message.id||c.actor!==message.actor||c.action!=="chat"||c.trade_id!==trade.id||
   c.network!==NETWORK||c.coordinator!==COORDINATOR||!roleOf(trade,c.actor)||!ed25519.verify(bytes(proof.signature),tradeCommandBytes(c),bytes(c.actor)))
   throw new Error("Financial evidence frozen chat authentication is invalid.");
  const p=JSON.parse(c.payload);
  if(typeof p.cipher!=="string"||p.commitment!==chatCommitment(trade,c.actor,message.text,message.salt,d))
   throw new Error("Financial evidence chat text differs from its signed opening.");
 }
}
const evidenceBytes=1572864;
export function encryptEvidence(keys:WalletKeys,trade:Trade,value:SelectedEvidence){
 const d=details(trade);
 verifyDispute(trade,d);
 if(!value.statement.trim()||value.statement.length>4000||!(["all","none"] as const).includes(value.chatDisclosure))
  throw new Error("Financial evidence needs one statement and either the complete frozen chat or no chat.");
 verifyChatDisclosure(trade,value);
 const own=tradeKeys(keys,trade.id),conversation=getConversationKey(own.chat,d.arbiter);
 try{
  // Openings only: frozen signed ciphertexts already belong to the coordinator.
  // Independent NIP-44 parts stay below its plaintext bound, including Unicode.
  const text=JSON.stringify({domain:"arket.dispute-evidence.v3",network:NETWORK,coordinator:COORDINATOR,trade:trade.id,generation:d.generation,
    dispute:d.dispute!.command.command_id,author:own.actor,statement:value.statement,chatDisclosure:value.chatDisclosure,
    messages:value.messages.map(({id,actor,text,salt})=>({id,actor,text,salt}))});
  const chars=Array.from(text),count=Math.ceil(chars.length/8000),ciphers:string[]=[];
  if(count>64)throw new Error("The complete dispute statement exceeds its delivery limit.");
  for(let index=0;index<count;index++)ciphers.push(encrypt(JSON.stringify({index,count,text:chars.slice(index*8000,(index+1)*8000).join("")}),conversation));
  if(ciphers.reduce((sum,cipher)=>sum+cipher.length,0)>evidenceBytes)throw new Error("The complete dispute statement exceeds its delivery limit.");
  return ciphers;
 }
 finally{own.persona.fill(0);own.chat.fill(0);conversation.fill(0);}
}
export function decryptEvidence(secret:Uint8Array,trade:Trade,s:SignedTradeCommand,proofs:SignedTradeCommand[]=[]):SelectedEvidence{
 const d=details(trade),c=s.command,person=c.actor===d.maker.actor?d.maker:d.taker;
 if(!person||c.action!=="evidence"||c.trade_id!==trade.id||c.network!==NETWORK||c.coordinator!==COORDINATOR||
  !ed25519.verify(bytes(s.signature),tradeCommandBytes(c),bytes(c.actor)))throw new Error("Financial evidence signature is invalid.");
 const p=JSON.parse(c.payload),conversation=getConversationKey(secret,person.chat);
 try{
  if(!Array.isArray(p.ciphers)||!p.ciphers.length||p.ciphers.length>64||p.ciphers.some((part:unknown)=>typeof part!=="string"||part.length<80||part.length>65536)||
    p.ciphers.reduce((sum:number,part:string)=>sum+part.length,0)>evidenceBytes)throw new Error("Financial evidence delivery parts are invalid.");
  const text=p.ciphers.map((cipher:string,index:number)=>{
    const part=JSON.parse(decrypt(cipher,conversation));
    if(part.index!==index||part.count!==p.ciphers.length||typeof part.text!=="string")throw new Error("Financial evidence delivery parts are missing or reordered.");
    return part.text;
  }).join("");
  const value=JSON.parse(text);
  if(value.domain!=="arket.dispute-evidence.v3"||value.network!==NETWORK||value.coordinator!==COORDINATOR||value.trade!==trade.id||value.generation!==d.generation||
   value.dispute!==d.dispute?.command.command_id||value.author!==c.actor||p.generation!==d.generation||p.dispute!==value.dispute||typeof value.statement!=="string"||value.statement.length>4000||
   !value.statement.trim()||!Array.isArray(value.messages)||!(["all","none"] as const).includes(value.chatDisclosure)||p.chatDisclosure!==value.chatDisclosure)
   throw new Error("Financial evidence scope differs.");
  const ids=value.messages.map((m:SelectedEvidence["messages"][number])=>m.id),boundary=d.disputeTranscript??[];
  if(value.chatDisclosure==="none"&&(ids.length||p.chatIDs?.length)||value.chatDisclosure==="all"&&
    (ids.length!==boundary.length||ids.some((id:string,i:number)=>id!==boundary[i])||JSON.stringify(p.chatIDs)!==JSON.stringify(boundary)))
    throw new Error("Financial evidence omits or reorders the frozen chat transcript.");
  const frozen=new Map(proofs.map(proof=>[proof.command.command_id,proof]));
  value.messages=value.messages.map((message:SelectedEvidence["messages"][number])=>({...message,proof:frozen.get(message.id)}));
  verifyChatDisclosure(trade,value);
  return value;
 }finally{conversation.fill(0);}
}
export async function arbiterCommand(identity:SingleKey,trade:Pick<Trade,"id"|"revision">,action:"review"|"ruling"|"admin",payload:unknown):Promise<SignedTradeCommand>{
 const command:SignedTradeCommand["command"]={command_id:crypto.randomUUID(),actor:hex(await identity.xOnlyPublicKey()),trade_id:trade.id,expected_revision:trade.revision,
  action,payload:JSON.stringify(payload),network:NETWORK,coordinator:COORDINATOR};
 return {command,signature:hex(await identity.signMessage(sha256(tradeCommandBytes(command))))};
}
