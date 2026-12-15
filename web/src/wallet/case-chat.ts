import {ed25519} from "@noble/curves/ed25519.js";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {decrypt,encrypt,getConversationKey} from "nostr-tools/nip44";
import {COORDINATOR,NETWORK,hex,unhex,type Trade} from "../protocol";
import type {ServiceAccess} from "../service";
import {details,verifyTradeConsent} from "../trade/model";
import {signTrade,tradeChatKey,tradeIdentity,type WalletKeys} from "./keys";
import type {CaseChatEntry,CaseChatPage,WalletCommand} from "./types";

const domain="arket.case-chat.v1";
const encoder=new TextEncoder();
const isID=(id:unknown):id is string=>typeof id==="string"&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const isTimestamp=(value:unknown)=>typeof value==="string"&&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(value)&&Number.isFinite(Date.parse(value));
const isMessage=(text:unknown):text is string=>typeof text==="string"&&text.length<=2000&&!!text.trim()&&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]/u.test(text)&&encoder.encode(text).length<=2000;
type Thread={trade:string;dispute:string;participant:string};
type Author=CaseChatEntry["author"];
type EncryptedEntry=Omit<CaseChatEntry,"text">&{cipher:string;signature:string};
type Command=Extract<WalletCommand,{method:"caseChat"}>;
export class CaseChatError extends Error {}

// A poll normally carries the identical signed trade. Remember only the digest
// and public routing fields for that wallet. No message or secret is cached.
const checked=new WeakMap<WalletKeys,{digest:string;thread:Thread;closed:boolean}>();
function scope(keys:WalletKeys,arbiter:string,trade:Trade){
  const digest=hex(sha256(encoder.encode(JSON.stringify([arbiter,trade]))));
  const previous=checked.get(keys);
  if(previous?.digest===digest)return previous;
  const d=details(trade),dispute=d.dispute?.command.command_id;
  if(!["disputed","adjudicating","resolved"].includes(trade.state)||!isID(dispute)||
    !/^[0-9a-f]{64}$/.test(arbiter)||d.arbiter!==arbiter)throw new CaseChatError("Reopen this dispute to verify its arbiter.");
  const {actor,chatPublicKey}=tradeIdentity(keys,trade.id);
  const person=actor===trade.maker?d.maker:actor===trade.taker?d.taker:undefined;
  if(!person||person.actor!==actor||person.chat!==chatPublicKey)throw new CaseChatError("This wallet cannot open that conversation.");
  verifyTradeConsent(trade,d,{arbiter});
  const thread={trade:trade.id,dispute,participant:actor};
  const verified={digest,thread,closed:trade.state!=="disputed"||!!d.ruling||!!d.priorRuling};
  checked.set(keys,verified);
  return verified;
}

// This domain is distinct from both a trade command and an evidence submission.
function signedBytes(thread:Thread,arbiter:string,author:Author,id:string,cipher:string){
  return encoder.encode([domain,NETWORK,COORDINATOR,thread.trade,thread.dispute,thread.participant,arbiter,author,id,cipher].join("\n"));
}
function withKey<T>(keys:WalletKeys,thread:Thread,arbiter:string,use:(key:Uint8Array)=>T):T{
  const raw=tradeChatKey(keys,thread.trade);
  let key:Uint8Array|undefined;
  try{
    key=getConversationKey(raw,arbiter);
    return use(key);
  }finally{raw.fill(0);key?.fill(0);}
}

function openEntry(row:EncryptedEntry,thread:Thread,arbiter:string,key:Uint8Array):CaseChatEntry{
  const {id,author,cipher,signature,createdAt}=row;
  const invalid=()=>new CaseChatError("Could not verify a message in this dispute.");
  if(!isID(id)||(author!=="trader"&&author!=="arbiter")||!isTimestamp(createdAt)||
    typeof cipher!=="string"||cipher.length<132||cipher.length>8192||!/^[A-Za-z0-9+/]+={0,2}$/.test(cipher)||
    typeof signature!=="string"||!/^[0-9a-f]{128}$/.test(signature))throw invalid();
  const signed=signedBytes(thread,arbiter,author,id,cipher);
  const valid=author==="trader"?ed25519.verify(unhex(signature),signed,unhex(thread.participant)):
    schnorr.verify(unhex(signature),sha256(signed),unhex(arbiter));
  if(!valid)throw invalid();
  const clear=JSON.parse(decrypt(cipher,key));
  if(clear.domain!==domain||clear.trade!==thread.trade||clear.dispute!==thread.dispute||
    clear.participant!==thread.participant||clear.id!==id||clear.author!==author||!isMessage(clear.text))throw invalid();
  return {id,author,createdAt,text:clear.text};
}

export async function caseChat(channel:Pick<ServiceAccess,"read"|"prepare"|"send">,keys:WalletKeys,arbiter:string,
  {trade,after,message}:Command,grant:()=>Promise<unknown>,guard:()=>void):Promise<CaseChatPage>{
  guard();
  const {thread,closed}=scope(keys,arbiter,trade);
  if(after!==undefined&&!isID(after))throw new CaseChatError("Reopen the conversation to refresh its history.");
  let response;
  if(message){
    if(closed)throw new CaseChatError("This conversation closed when the arbiter ruled.");
    const {id,text}=message;
    if(!isID(id)||!isMessage(text))throw new CaseChatError("Enter a message of up to 2,000 bytes.");
    await grant();
    guard();
    const cipher=withKey(keys,thread,arbiter,key=>encrypt(JSON.stringify({domain,...thread,author:"trader",id,text}),key));
    const signature=signTrade(signedBytes(thread,arbiter,"trader",id,cipher),keys,thread.trade);
    // A lost reply may be retried explicitly with the same ID. Only reads
    // participate in the channel's automatic session replacement retry.
    response=await channel.send(channel.prepare("case_chat",{...thread,after,message:{id,cipher,signature}}));
  }else{
    response=await channel.read("case_chat",{...thread,after},grant,guard);
  }
  guard();
  const page=JSON.parse(response.payload);
  if(response.status!==200){
    switch(page?.code){
      case "case_chat_closed": throw new CaseChatError("This conversation closed when the arbiter ruled.");
      case "case_chat_full": throw new CaseChatError("You’ve reached the message limit for this dispute.");
      case "case_chat_cursor": throw new CaseChatError("Reopen the conversation to refresh its history.");
      case "case_chat_conflict": throw new CaseChatError("This message ID was already used. Check the conversation before sending again.");
      default: throw new CaseChatError("Could not reach the arbiter conversation. Try again.");
    }
  }
  if(typeof page?.closed!=="boolean"||!Array.isArray(page.messages)||page.messages.length>200)
    throw new CaseChatError("Could not verify the conversation.");
  const seen=new Set<string>();
  const messages:CaseChatEntry[]=page.messages.length?withKey(keys,thread,arbiter,key=>page.messages.map((row:EncryptedEntry)=>{
    if(seen.has(row.id))throw new CaseChatError("Could not verify the conversation.");
    seen.add(row.id);
    return openEntry(row,thread,arbiter,key);
  })):[];
  if(message&&!messages.some(row=>row.id===message.id&&row.author==="trader"&&row.text===message.text))
    throw new CaseChatError("Message delivery is unconfirmed. Retry to check it.");
  return {messages,closed:closed||page.closed};
}
