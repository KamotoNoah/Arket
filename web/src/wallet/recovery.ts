import type { SimplePool } from "nostr-tools/pool";
import { onionHost, onionRelayRoundTrip, onionWebSocket, WalletRelayPool } from "../relay-route";
import {recordRecoveryCheck,timings} from "./timings";
import {RecoveryFailure} from "./types";
import { normalizeURL } from "nostr-tools/utils";
import type { Filter } from "nostr-tools/filter";
import {
  finalizeEvent,
  getPublicKey,
  verifyEvent,
  type Event,
  type EventTemplate,
  type VerifiedEvent,
} from "nostr-tools/pure";
import { decrypt, encrypt, getConversationKey } from "nostr-tools/nip44";
import {gzipSync,gunzipSync} from "fflate";
import {deserializeExitPackage} from "@arkade-os/sdk";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR,NETWORK,hex,toBase64,fromBase64} from "../protocol";
import {backupAuthTags} from "../release";

const KIND = 78;
const DOMAIN = "arket.recovery.v2";
export const RECOVERY_TAG = `${DOMAIN}:${NETWORK}:${COORDINATOR}`;
const PART_DOMAIN = `${RECOVERY_TAG}.part`;
const PART_SIZE = 30 * 1024;
const MAX_PARTS = 96;
export const MAX_RECOVERY_EVENT_BYTES = 48 * 1024;
// Bounds apply to the reconstructed record, not just its compressed wire size.
export const MAX_RECOVERY_BYTES = 2 * 1024 * 1024;
// Stay within the advertised 100-event cap of supported public replicas.
const PAGE_SIZE = 100;
// One delivery is bounded to at most 96 wraps by its own chunking, and a
// recipient realistically holds a few deliveries: one wider stored-delivery
// page covers complete deliveries even when every wrap shares a timestamp
// (NIP-01 cannot paginate a saturated second). Follow-up pages still walk the
// until cursor on new work only, bounded by the page budget.
const DELIVERY_PAGE = 512;
// Bounded catch-up work: a delivery wallet's reachable history is walked in
// pages, and the emitted-ID set that suppresses duplicates across the live
// stream and every relay stays bounded.
const MAX_DELIVERY_PAGES = 20;
const MAX_DELIVERY_SEEN = 20000;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_QUEUED = 64;
export type RecoveryRecord = {
  domain: typeof DOMAIN;
  network: typeof NETWORK;
  entity: string;
  revision: number;
  parent: string | null;
  payload: Record<string, unknown>;
};
// Immutable input bindings also belong in independent exit conflict checks.
export const escrowCommandPrefixes={pair_bond:"seller-funding:",renew_escrow:"renewal-sponsor:"} as const;
export function reservesWalletInputs(entity:string){
  return entity.startsWith(escrowCommandPrefixes.pair_bond)||entity.startsWith(escrowCommandPrefixes.renew_escrow);
}

export type RecoveryBundle = { event: Event; parts?: Event[] };
export type RecoveryHead = RecoveryBundle & { record: RecoveryRecord };
export const retryDelay = (attempt: number) => Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
export const relayRetryDelay=(attempt:number,random=Math.random)=>Math.min(60_000,retryDelay(attempt)+Math.round(retryDelay(attempt)*0.2*Math.max(0,Math.min(1,random()))));
const serviceBusyUntil = new Map<string, number>();
const activeReplicas = new Set<{ drainNow(): void }>();
export function noteServiceRelayActivity(relays: readonly string[], until: number) {
  for (const raw of relays) {
    let url: string;
    try { url = normalizeURL(raw); } catch { continue; }
    if (until <= Date.now()) serviceBusyUntil.delete(url);
    else serviceBusyUntil.set(url, Math.max(serviceBusyUntil.get(url) ?? 0, until));
  }
  if (until <= Date.now()) for (const replica of activeReplicas) replica.drainNow();
}
type RelayJob = { critical: boolean; relay:string; waitForRetry:boolean; start(): void; cancel(error?: Error): void };
type AuthSigner=(event:EventTemplate)=>Promise<VerifiedEvent>;
type HintRetry={after:(relay:string)=>number;failed:(relay:string)=>void;ready:(relay:string)=>void;
  authenticate?:(relay:string,connection:Awaited<ReturnType<SimplePool["ensureRelay"]>>)=>Promise<unknown>;
  authRequired?:(relay:string)=>void};
const authenticationRequired=(reason:string)=>/^(?:ERROR:\s*)?auth-required:/.test(reason);
export function verifyRelayDeployment(url:URL) {
  if(!["localhost","127.0.0.1","[::1]"].includes(url.hostname.replace(/\.$/,"")))return;
  const siblingPorts=NETWORK==="mainnet"?["8195","8196"]:["9101","9102"];
  if(siblingPorts.includes(url.port))throw new Error("Use a relay for this Arket deployment.");
}
export function validateReplicas(relays: string[]): string[] {
  if (relays.length < 2 || relays.length > 3)
    throw new Error("Configure two or three different recovery relays.");
  const normalized = relays.map((value) => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error("Use a valid recovery relay URL.");
    }
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !(
        url.protocol === "wss:" ||
        onionWebSocket(url) ||
        (url.protocol === "ws:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
    )
      throw new Error(
        "Use WSS, a v3 onion WebSocket, or localhost for development.",
      );
    verifyRelayDeployment(url);
    return normalizeURL(url.href);
  });
  if (new Set(normalized).size !== normalized.length)
    throw new Error("Configure different recovery relays.");
  return normalized;
}
// Resolve only the advertised app route. Persist absolute URLs with exact attempts.
export function configuredRecoveryRelays(relays:string[],origin=globalThis.location?.origin,installedRelay?:string):string[] {
 return validateReplicas(relays.map(relay=>{
  if(relay!=="/relay")return relay;
  if(installedRelay)return installedRelay;
  if(!origin)throw new Error("The app origin is required for its recovery relay.");
  const url=new URL(relay,origin);
  if(url.protocol!=="http:"&&url.protocol!=="https:")throw new Error("Invalid app origin.");
  url.protocol=url.protocol==="https:"?"wss:":"ws:";
  return url.href;
 }));
}
function validateRecord(record: RecoveryRecord) {
  if (
    record.domain !== DOMAIN ||
    record.network !== NETWORK ||
    !/^[a-z][a-z0-9:.-]{0,120}$/.test(record.entity) ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 1 ||
    (record.revision === 1
      ? record.parent !== null
      : !/^[0-9a-f]{64}$/.test(record.parent ?? "")) ||
    !record.payload ||
    Array.isArray(record.payload) ||
    typeof record.payload !== "object"
  )
    throw new Error("Invalid recovery record.");
  if (new TextEncoder().encode(JSON.stringify(record)).length > MAX_RECOVERY_BYTES)
    throw new Error("Recovery record is too large.");
}
function encodeRecord(record: RecoveryRecord) {
  validateRecord(record);
  let plaintext=JSON.stringify(record);
  // Large signed graphs contain repeated hex/JSON. Compress before NIP-44,
  // not after encryption; exact ciphertext is still saved once for all retries.
  if(new TextEncoder().encode(plaintext).length>16*1024) {
    let compressed=gzipSync(new TextEncoder().encode(plaintext),{mtime:0}),prefix="gzip:";
    const exits=record.payload.exits as {package:string;roots:Record<string,string>}[]|undefined;
    // Several outputs repeat a graph longer than gzip's 32 KiB window. Store
    // repeated immutable transactions once INSIDE this authenticated bundle.
    // No external dependency, extra relay fetch or changed signed bytes result.
    if(Array.isArray(exits)&&exits.length>1&&!plaintext.includes("~arket.tx.")){
      const counts=new Map<string,number>();
      for(const exit of exits)for(const raw of [...Object.values(exit.roots),...deserializeExitPackage(exit.package).steps.flatMap(step=>step.kind==="bump"?[step.parentHex]:[])])
        counts.set(raw,(counts.get(raw)??0)+1);
      const candidates=[...counts].filter(([raw,count])=>count>1&&raw.length>=512).map(([raw])=>raw).sort((a,b)=>b.length-a.length);
      if(candidates.length&&candidates.length<=512){
        let text=plaintext;const transactions:string[]=[];
        for(const raw of candidates)if(text.split(raw).length>2){text=text.replaceAll(raw,`~arket.tx.${transactions.length}~`);transactions.push(raw);}
        const packed=new TextEncoder().encode(JSON.stringify({text,transactions}));
        if(packed.length<=MAX_RECOVERY_BYTES){
          const candidate=gzipSync(packed,{mtime:0});
          if(candidate.length<compressed.length){compressed.fill(0);compressed=candidate;prefix="gzip-refs:";}else candidate.fill(0);
        }packed.fill(0);
      }
    }
    try{plaintext=prefix+toBase64(compressed);}
    finally{compressed.fill(0);}
  }
  return plaintext;
}
function signedEvent(key:Uint8Array,conversation:Uint8Array,plaintext:string,tags:string[][]) {
  return finalizeEvent({kind:KIND,created_at:Math.floor(Date.now()/1000),tags,content:encrypt(plaintext,conversation)},key);
}
export function recoveryEvent(key: Uint8Array, record: RecoveryRecord): Event {
  const plaintext=encodeRecord(record),pubkey = getPublicKey(key);
  const conversation = getConversationKey(key, pubkey);
  try {
    return signedEvent(key,conversation,plaintext,[["d",RECOVERY_TAG]]);
  } finally {
    conversation.fill(0);
  }
}
// Only NEW records use bounded storage parts. queueRecovery returns an existing
// record before this encoder: changing transport never rewrites pending bytes.
// Root and parts commit in one IndexedDB row, retaining every nonce/signature.
export function recoveryBundle(key:Uint8Array,record:RecoveryRecord):RecoveryBundle {
  const plaintext=encodeRecord(record),conversation=getConversationKey(key,getPublicKey(key));
  try {
    if(plaintext.length<=PART_SIZE)return {event:signedEvent(key,conversation,plaintext,[["d",RECOVERY_TAG]])};
    const parts:Event[]=[];
    for(let i=0;i<plaintext.length;i+=PART_SIZE)
      parts.push(signedEvent(key,conversation,`part:${plaintext.slice(i,i+PART_SIZE)}`,[["d",PART_DOMAIN]]));
    if(parts.length>MAX_PARTS)throw new Error("Recovery record needs too many storage parts.");
    const ids=parts.map(part=>part.id);
    const event=signedEvent(key,conversation,`chunks:${JSON.stringify({ids,length:plaintext.length})}`,
      [["d",RECOVERY_TAG],["t","recovery-manifest"],...ids.map(id=>["e",id,"","recovery-part"])]);
    return {event,parts};
  }finally{conversation.fill(0);}
}
function partIDs(event:Event) {
  const ids=event.tags.filter(tag=>tag[0]==="e"&&tag[3]==="recovery-part").map(tag=>tag[1]);
  const manifest=event.tags.some(tag=>tag[0]==="t"&&tag[1]==="recovery-manifest");
  if(manifest!==!!ids.length||ids.length>MAX_PARTS||new Set(ids).size!==ids.length||ids.some(id=>!(/^[0-9a-f]{64}$/.test(id))))
    throw new Error("Recovery storage manifest is invalid.");
  return ids;
}
function authenticate(author:string,value:Event,domain:string=RECOVERY_TAG) {
  // Reparse to avoid trusting an in-memory signature-verification cache after
  // mutation. Authentication always precedes decryption and schema validation.
  const event: Event = JSON.parse(JSON.stringify(value));
  if (
    JSON.stringify(event).length > MAX_RECOVERY_BYTES * 2 ||
    event.kind !== KIND ||
    event.pubkey !== author ||
    event.tags.filter(tag=>tag[0]==="d").length !== 1 ||
    !event.tags.some(tag=>tag.length===2 && tag[0]==="d" && tag[1]===domain) ||
    !verifyEvent(event)
  )
    throw new Error("Recovery signature is invalid.");
  return event;
}
function decodeRecord(author:string,conversation:Uint8Array,value:Event,parts:Map<string,Event>):RecoveryRecord {
  const event=authenticate(author,value);
  let plaintext=decrypt(event.content, conversation);
  const ids=partIDs(event);
  if(ids.length) {
    if(!plaintext.startsWith("chunks:"))throw new Error("Recovery storage manifest is invalid.");
    const manifest=JSON.parse(plaintext.slice(7));
    if(JSON.stringify(manifest.ids)!==JSON.stringify(ids)||!Number.isSafeInteger(manifest.length)||
      manifest.length<=PART_SIZE||manifest.length>MAX_PARTS*PART_SIZE)
      throw new Error("Recovery storage manifest is invalid.");
    plaintext=ids.map(id=>{
      const saved=parts.get(id);if(!saved)throw new RecoveryFailure("incomplete","Recovery storage parts are incomplete.");
      const part=authenticate(author,saved,PART_DOMAIN);
      if(new TextEncoder().encode(JSON.stringify(part)).length>MAX_RECOVERY_EVENT_BYTES)
        throw new Error("Recovery storage part is too large.");
      const text=decrypt(part.content,conversation);
      if(!text.startsWith("part:")||text.length>PART_SIZE+5)
        throw new Error("Recovery storage part is invalid.");
      return text.slice(5);
    }).join("");
    if(plaintext.length!==manifest.length)throw new Error("Recovery storage length differs.");
  }
  const references=plaintext.startsWith("gzip-refs:");
  if(plaintext.startsWith("gzip:")||references) {
    const data=fromBase64(plaintext.slice(plaintext.indexOf(":")+1));
    // Check the gzip length before allocation, then cap the actual inflater's
    // output too. A forged trailer cannot turn an audit into an unbounded unzip.
    if(data.length<18)throw new Error("Invalid compressed recovery record.");
    const size=new DataView(data.buffer).getUint32(data.length-4,true);
    if(size>MAX_RECOVERY_BYTES)throw new Error("Recovery record is too large.");
    const output=new Uint8Array(size+1); // One overflow byte detects a forged short trailer without allocating the full cap.
    try{const decoded=gunzipSync(data,{out:output});
      if(decoded.length!==size)throw new Error("Invalid compressed recovery size.");
      plaintext=new TextDecoder("utf-8",{fatal:true}).decode(decoded);}
    finally{data.fill(0);output.fill(0);}
  }
  if(references){
    const packed=JSON.parse(plaintext) as {text:string;transactions:string[]};
    if(typeof packed.text!=="string"||!Array.isArray(packed.transactions)||!packed.transactions.length||packed.transactions.length>512)
      throw new Error("Invalid recovery transaction references.");
    plaintext=packed.text;
    for(const [i,raw]of packed.transactions.entries()){
      if(typeof raw!=="string"||raw.length<512||!/^([0-9a-f]{2})+$/.test(raw))throw new Error("Invalid recovery transaction reference.");
      const marker=`~arket.tx.${i}~`,count=plaintext.split(marker).length-1;
      // Bound expansion BEFORE allocating it; compressed size is no authority
      // to expand an archive past the existing decoded-record/audit budgets.
      if(count<2||plaintext.length+count*(raw.length-marker.length)>MAX_RECOVERY_BYTES)
        throw new Error("Recovery record is too large or has invalid references.");
      plaintext=plaintext.replaceAll(marker,raw);
    }
    if(plaintext.includes("~arket.tx."))throw new Error("Invalid recovery transaction references.");
  }
  const record: RecoveryRecord = JSON.parse(plaintext);
  validateRecord(record);
  return record;
}
export function decodeRecovery(key: Uint8Array, value: Event, parts:Event[]=[]): RecoveryRecord {
  timings.recoveryDecodes++;
  const author = getPublicKey(key);
  const conversation = getConversationKey(key, author);
  try {
    return decodeRecord(author, conversation, value,new Map(parts.map(part=>[part.id,part])));
  } finally {
    conversation.fill(0);
  }
}
// Classification after authentication/schema validation, never spending authority.
// Share it with outbox admission so terminal observations cannot be stranded.
export function terminalRecoveryRecord(record:RecoveryRecord) {
  if(record.revision!==1||record.parent!==null)return false;
  const {entity,payload}=record;
  const financial=/^financial:([0-9a-f]{64}):(observed|boarding-aborted|superseded|admission-refused|sale-retired)$/.exec(entity);
  if(financial)return payload.stage===financial[2]&&(financial[2]==="superseded"
    ? typeof payload.replacement==="string"&&/^[0-9a-f]{64}$/.test(payload.replacement)
    : payload.arkTxid===financial[1]&&(financial[2]!=="admission-refused"||typeof payload.submitDigest==="string"&&/^[0-9a-f]{64}$/.test(payload.submitDigest)));
  const lightning=/^lightning-result:([0-9a-f]{64})$/.exec(entity);
  return !!lightning&&payload.id===lightning[1]&&typeof payload.funding==="string"&&/^[0-9a-f]{64}$/.test(payload.funding)&&
    (payload.outcome==="paid"||payload.outcome==="refunded");
}
// Equal imported packages are immutable documents, not terminal receipts. Their
// content-addressed namespace cannot retire an operation or release inputs.
export const recoveryDigest = (payload: Record<string, unknown>) =>
  hex(sha256(new TextEncoder().encode(JSON.stringify(payload))));
function immutableRecoveryDocument(record:RecoveryRecord){
 if(record.revision!==1||record.parent!==null)return false;
 if(record.entity.startsWith("exit:")&&(record.payload.kind==="exit"||record.payload.kind==="escrow"))
   return record.entity===`exit:${recoveryDigest(record.payload)}`;
 const pkg=record.payload.package as Record<string,unknown>|undefined;
 return record.payload.kind==="bitcoin-dispute-delivery"&&pkg?.format==="arket.bitcoin-dispute.v1"&&
  record.entity===`bitcoin-outcome:${pkg.trade}:${hex(sha256(new TextEncoder().encode(JSON.stringify(pkg))))}`;
}

export function recoveryHeads(
  key: Uint8Array,
  events: Iterable<Event>,
): Map<string, RecoveryHead> {
  const seen = new Map<string, RecoveryHead>();
  const children = new Map<string, string>();
  const heads = new Map<string, RecoveryHead>();
  const all=new Map([...events].map(event=>[event.id,event]));
  let decodedBytes=0;
  const author = getPublicKey(key);
  const conversation = getConversationKey(key, author);
  try {
    for (const event of all.values()) {
      if(event.tags.some(tag=>tag[0]==="d"&&tag[1]===PART_DOMAIN))continue;
      if (seen.has(event.id)) continue;
      const record = decodeRecord(author, conversation, event,all);
      decodedBytes+=new TextEncoder().encode(JSON.stringify(record)).length;
      if(decodedBytes>MAX_ARCHIVE_BYTES)throw new Error("Recovery archive exceeds the local audit budget.");
      const parent = `${record.entity}:${record.parent ?? "root"}`;
      const other=children.get(parent);
      if (other && other !== event.id){
        // Old and handed-over browsers can independently observe the same
        // completion, Lightning outcome or retirement by the same refund/ruling. These
        // immutable facts carry no new spending authorization;
        // retain both ciphertexts but select one head. Effect-bearing records,
        // changed facts and mutable histories still reject competing events.
        const previous=seen.get(other)?.record;
        if(!(terminalRecoveryRecord(record)||immutableRecoveryDocument(record))||JSON.stringify(previous)!==JSON.stringify(record))
          throw new RecoveryFailure("invalid","Recovery fork detected. Spending remains locked.");
      }
      children.set(parent, event.id);
      const parts=partIDs(event).map(id=>all.get(id)!);
      seen.set(event.id, { event, record,...(parts.length?{parts}:{}) });
    }
    for (const head of seen.values()) {
      const {event,record}=head;
      if (record.parent) {
        const previous = seen.get(record.parent)?.record;
        if (
          !previous ||
          previous.entity !== record.entity ||
          previous.revision + 1 !== record.revision
        )
          throw new RecoveryFailure("incomplete","Recovery history is incomplete.");
      }
      const current = heads.get(record.entity);
      if (!current || current.record.revision < record.revision || current.record.revision===record.revision&&event.id<current.event.id)
        heads.set(record.entity, head);
    }
    return heads;
  } finally {
    conversation.fill(0);
  }
}

class RecoveryWriteTimeout extends RecoveryFailure {
  constructor(relay:string){
    super("unavailable","Recovery relay did not acknowledge the saved record.",relay);
  }
}

// One SDK pool per unlocked wallet session. Publish/readback reuses connections;
// Explicit barriers require acknowledgement and exact readback from every
// selected replica. Routine wallet/trade replication uses the background outbox.
export class RecoveryReplicas {
  readonly relays: string[];
  readonly pool:SimplePool;
  private readonly ownsPool:boolean;
  private closed = false;
  private jobs: RelayJob[] = [];
  private running = new Set<{relay:string;background:boolean}>();
  private financialStarts = 0;
  private publications = new Map<string, { job: RelayJob; result: Promise<void> }>();
  private barriers = new Map<string,Promise<void>>();
  // An exact bundle on this route may already be stored despite a lost ACK.
  // Eviction only drops a read-before-resend hint; the durable outbox owns work.
  private uncertainCopies = new Set<string>();
  private stops = new Set<(()=>void)&{resume?:()=>void;wake?:()=>void}>();
  private known = new Set<string>();
  private retryTimer?:ReturnType<typeof setTimeout>;
  private retries = new Map<string,{attempt:number;after:number;early?:number}>();
  private retryAfter=(relay:string)=>this.retries.get(relay)?.after??0;
  private failed=(relay:string)=>{
    const state=this.retries.get(relay)??{attempt:0,after:0};
    // Concurrent readers/writers share one failure window, not one multiplier
    // per request. A different route remains independently usable.
    if(Date.now()>=state.after){
      if(state.early&&Date.now()>=state.early)state.early=undefined;
      state.after=Date.now()+relayRetryDelay(state.attempt++);this.retries.set(relay,state);
    }
  };
  private communicated=(relay:string)=>{if(Date.now()>=this.retryAfter(relay))this.retries.delete(relay);};
  // Transport admission only; this supplies no recovery/spending authority.
  get retryReady(){return !this.closed&&this.relays.some(relay=>Date.now()>=this.retryAfter(relay));}
  replicationReady(retained:readonly string[]){return !this.closed&&this.relays.some(relay=>!retained.includes(relay)&&Date.now()>=this.retryAfter(relay));}
  private remember(event: Event) {
    this.known.add(event.id);
    if (this.known.size > 512) this.known.delete(this.known.values().next().value!);
  }
  private readonly backupPool: SimplePool;
  private readonly signBackup?: AuthSigner;
  constructor(relays: string[],pool?:SimplePool, backupKey?: Uint8Array) {
    this.relays = validateReplicas(relays);
    this.pool=pool??new WalletRelayPool({enablePing:false,enableReconnect:false});this.ownsPool=!pool;
    // A NIP-42 identity belongs to its socket. Keep the backup author off
    // service and trade-recipient connections, including live subscriptions.
    this.backupPool = backupKey ? new WalletRelayPool({enablePing:false,enableReconnect:false}) : this.pool;
    if (backupKey) this.signBackup = async event => {
      if (this.closed || event.kind !== 22242) throw new Error("Invalid recovery authentication request.");
      return finalizeEvent({...event,tags:backupAuthTags(event.tags)}, backupKey);
    };
    activeReplicas.add(this);
  }
  drainNow(){if(!this.closed)this.drain();}
  resume(){
    if(this.closed)return;
    for(const state of this.retries.values())if(!state.early&&state.after>Date.now()){state.early=state.after;state.after=Date.now();}
    for(const stop of this.stops)stop.resume?.();
    this.drain();
  }
  // Foreground return: this device's conditions changed, so refusal backoff
  // restarts and every waiting route dials again now.
  wake(){
    if(this.closed)return;
    this.retries.clear();
    for(const stop of this.stops)stop.wake?.();
    this.drain();
  }
  matches(relays:readonly string[]) {
    return this.relays.length === relays.length && this.relays.every((url,index)=>url===relays[index]);
  }
  close() {
    this.closed = true;
    activeReplicas.delete(this);
    this.uncertainCopies.clear();
    clearTimeout(this.retryTimer);
    for (const stop of this.stops) stop();
    for (const job of this.jobs.splice(0)) job.cancel();
    if(this.backupPool!==this.pool)this.backupPool.destroy();
    if(this.ownsPool)this.pool.destroy();
  }
  private drain() {
    clearTimeout(this.retryTimer);
    // Background publication returns its retained copies to the outbox promptly.
    // Explicit checkpoints and reads may wait without occupying execution slots.
    this.jobs=this.jobs.filter(job=>{
      if(job.waitForRetry||job.critical||Date.now()>=this.retryAfter(job.relay))return true;
      job.cancel(new RecoveryFailure("unavailable","Recovery relay retry is pending.",job.relay));return false;
    });
    // Two slots remain available to financial checkpoints even if an audit or
    // background read stalls. Queued low-priority work yields between requests.
    this.jobs.sort((a, b) => Number(b.critical) - Number(a.critical));
    while (!this.closed && this.running.size < 4) {
      let background=0;
      for(const job of this.running)if(job.background)background++;
      // Leave one global slot for the other replica, including when every
      // request to this relay stalls. The same cap covers reads and writes.
      const available=(job:RelayJob)=>{
        if(Date.now()<this.retryAfter(job.relay))return false;
        if(!job.critical&&Date.now()<(serviceBusyUntil.get(job.relay)??0))return false;
        if(!job.critical&&background>=2)return false;
        let onRelay=0,backgroundOnRelay=0;
        for(const active of this.running)if(active.relay===job.relay){onRelay++;if(active.background)backgroundOnRelay++;}
        return onRelay<3&&(job.critical||backgroundOnRelay<1);
      };
      // Financial work normally goes first. After eight starts, admit one
      // waiting recovery job when capacity permits so a stream of checkpoints
      // cannot starve it forever; the two-background-job bound stays intact.
      const recovery=this.financialStarts>=8?this.jobs.findIndex(job=>!job.critical&&available(job)):-1;
      const index = recovery>=0?recovery:this.jobs.findIndex(available);
      if (index < 0) break;
      this.jobs.splice(index, 1)[0].start();
    }
    // Retry admission belongs to this same bounded queue. Waiting routes use
    // no execution slot and cannot consume the healthy route's read capacity.
    const next=Math.min(
      ...this.jobs.map(job=>this.retryAfter(job.relay)).filter(after=>after>Date.now()),
      ...this.jobs.filter(job=>!job.critical).map(job=>serviceBusyUntil.get(job.relay)??0).filter(after=>after>Date.now()),
    );
    if(!this.closed&&Number.isFinite(next))this.retryTimer=setTimeout(()=>this.drain(),Math.max(1,next-Date.now()));
  }
  private schedule<T>(relay:string,action: () => Promise<T>, critical = false,aborted?:()=>boolean,waitForRetry=true) {
    let job: RelayJob;
    const result = new Promise<T>((resolve, reject) => {
      job = { critical, relay,waitForRetry, cancel: (error = new Error("Recovery session closed.")) => reject(error), start: () => {
        if(aborted?.()){job.cancel();return;}
        const low = !job.critical;
        const active={relay,background:low};
        this.running.add(active);
        this.financialStarts=low?0:Math.min(8,this.financialStarts+1);
        void action().then(value=>{
          this.communicated(relay);resolve(value);
        },error=>{this.failed(relay);reject(error);}).finally(() => {
          this.running.delete(active);
          this.drain();
        });
      } };
      if (this.closed) job.cancel();
      // Bound retained work as well as active requests. Background callers keep
      // their exact records in the durable outbox; overload is never a readback.
      // Reserve a job per selected replica for each financial phase.
      else if (this.jobs.length >= MAX_QUEUED || !critical &&
        this.jobs.filter(job => !job.critical).length >= MAX_QUEUED - 2 * this.relays.length)
        job.cancel(new Error("Recovery queue is full. Retry the saved record."));
      else this.jobs.push(job);
    });
    // Defer starting until identical requests can join or promote the same job.
    queueMicrotask(() => this.drain());
    return { job: job!, result };
  }
  // One reconnect owner for live hints; bounded history uses the read owner.
  private hints(filter:(state:{since:number})=>Filter|Filter[],onEvent:(event:Event)=>void,onGap:((relay:string)=>void)|undefined,onDisconnect:((relay:string)=>void)|undefined,seen?:Set<string>,onReady?:(relay:string)=>void,
    route?:{pool:SimplePool;relay?:string;authenticate?:HintRetry["authenticate"];authRequired?:HintRetry["authRequired"]}){
    const close=relayHints(route?.pool??this.pool,route?.relay?[route.relay]:this.relays,()=>this.closed,filter,event=>{
      if(seen){if(seen.has(event.id))return;this.remember(event);}onEvent(event);
    },onGap,onDisconnect,onReady,undefined,{after:this.retryAfter,failed:this.failed,ready:this.communicated,...route});
    const stop=Object.assign(()=>{close();this.stops.delete(stop);},{resume:close.resume,wake:close.wake});this.stops.add(stop);return stop;
  }
  watch(author: string, onEvent: (event: Event) => void, onGap: () => void = () => {},onDisconnect:()=>void=()=>{}) {
    // The recovery hint stream keeps its own bounded dedup: own publication
    // echoes and reconnects never look like remote changes.
    return this.hints(
      state => ({ authors: [author], kinds: [KIND], "#d": [RECOVERY_TAG], since: state.since, limit: PAGE_SIZE }),
      onEvent, onGap, onDisconnect, this.known, undefined, {pool:this.backupPool, authenticate:this.signBackup ? (_url, connection)=>connection.auth(this.signBackup!) : undefined});
  }
  // Bounded delivery receiving for every known trade recipient: one stable
  // live hint stream plus one bounded historical traversal per relay through
  // the existing read owner. Recipients are never silently omitted; the key
  // budget bounds active work with an explicit failure instead. A relay
  // acknowledgement or empty result is never recipient receipt or settlement.
  // `onEvent` returns false when the receiver could not take the event
  // (assembly backpressure): the event is not remembered as seen and one
  // bounded follow-up catch-up is scheduled in this subscription's own owner.
  watchDeliveries(recipients: string[], onEvent: (event: Event) => boolean | void, onIncomplete: (recipients: string[]) => void = () => {},
    signAuth?:(recipient:string,event:EventTemplate)=>Promise<VerifiedEvent>, onChecked?: (recipients: string[]) => void) {
    const keys = [...new Set(recipients)];
    if (keys.some(key => !/^[0-9a-f]{64}$/.test(key)))
      throw new Error("Delivery subscriptions need known recipient chat keys.");
    if (!keys.length || keys.length > 256)
      throw new Error("Delivery subscriptions support up to two hundred fifty-six known recipients.");
    // Filters carry every recipient in bounded groups; relays match any.
    const groups: string[][] = [];
    for (let offset = 0; offset < keys.length; offset += 64) groups.push(keys.slice(offset, offset + 64));
    // Every subscriber owns its callbacks, its abort closure and its walks: a
    // replacement subscription never inherits the previous one's reads.
    let aborted = false;
    const stopped = () => aborted || this.closed;
    // Delivery dedup is owned here alone: NIP-59 gift wraps randomize their
    // timestamps, so the live stream cannot use a since cursor, and stored
    // history walks reach many of the same events. One bounded set per
    // subscription suppresses duplicates across its live stream and walks.
    // One dedup owner for this subscription's live stream and walks. A
    // backpressured event is forgotten so the next read can deliver it, and
    // retries back off: each consecutive refusal delays the next history pass
    // longer, while any accepted delivery resets the cadence. There is no
    // fixed-period scan.
    const seen = new Set<string>();
    const refusedRoutes=new Set<string>();
    let retry: ReturnType<typeof setTimeout> | undefined, refusals = 0;
    const emit = (event: Event,relay:string) => {
      if (stopped() || seen.has(event.id)) return;
      seen.add(event.id);
      if (seen.size > MAX_DELIVERY_SEEN) seen.delete(seen.values().next().value!);
      if (onEvent(event) !== false) { refusals = 0; return; }
      seen.delete(event.id);
      refusedRoutes.add(relay);
      for(const route of routes)if(route.relay===relay)for(const group of route.groups)
        if(event.tags.some(tag=>tag[0]==="p"&&group.includes(tag[1])))route.pending.set(group,true);
      if (!retry && !stopped())
        retry = setTimeout(() => { retry = undefined;const routes=[...refusedRoutes];refusedRoutes.clear();for(const relay of routes)catchUp(relay); }, retryDelay(Math.min(++refusals, 6)));
    };
    // One walk per relay and recipient group, with a retained follow-up: a
    // reconnect that asks again while a walk is reading is remembered and
    // served as soon as that walk finishes, never dropped.
    const walks = new Map<string, { running: Promise<void>; again: boolean }>();
    type Route={id:number;relay:string;groups:string[][];pending:Map<string[],boolean>;pool:SimplePool;recipient?:string;sign?:AuthSigner;stop?:()=>void;closed:boolean;live:boolean};
    let routeSerial=0;
    const routes=new Set<Route>(),protectedRelays=new Set<string>();
    // A recipient needs both live coverage and a finished history walk on
    // every relay. A protected relay has a separate route per recipient.
    const checked = (group: string[]) => {
      if (!onChecked || stopped()) return;
      const ready = group.filter(key => {
        let covered = 0;
        for (const route of routes) {
          if (route.recipient && route.recipient !== key) continue;
          if (!route.live || [...route.pending.keys()].some(pending => pending.includes(key))) return false;
          covered++;
        }
        return covered === this.relays.length;
      });
      if (ready.length) onChecked(ready);
    };
    const begin = (route:Route, group: string[]) => {
      if(route.closed||retry&&route.pending.get(group))return;
      const {relay}=route,id = `${route.id}\u0000${group.join(",")}`;
      const existing = walks.get(id);
      if (existing) { existing.again = true; return; } // One retained follow-up.
      route.pending.set(group,false);let complete=true;
      let entry: { running: Promise<void>; again: boolean };
      const incomplete=()=>{complete=false;if(!stopped()&&!route.closed)onIncomplete(group);};
      const running = this.walkRelay(relay, group, event=>emit(event,relay), incomplete, ()=>stopped()||route.closed,
        {pool:route.pool,sign:route.sign,authRequired:()=>protect(relay)})
        .then(()=>{
          // A pass started before a reconnect cannot clear the new gap.
          if(complete&&!route.closed&&!entry.again&&!route.pending.get(group)){
            route.pending.delete(group);
            checked(group);
          }
        })
        .catch(incomplete)
        .finally(() => {
          if (walks.get(id) !== entry) return;
          walks.delete(id); // Release the slot first so the follow-up can start.
          if (entry.again && !stopped()&&!route.closed) begin(route, group);
        });
      entry = { running, again: false };
      walks.set(id, entry);
    };
    const catchUp = (route?:string) => {
      if (stopped()) return;
      for(const current of routes)if(!route||current.relay===route)for(const group of current.pending.keys())begin(current,group);
    };
    const install=(relay:string,recipient?:string)=>{
      const ownGroups=recipient?[[recipient]]:groups;
      const route:Route={id:++routeSerial,relay,recipient,groups:ownGroups,pending:new Map(ownGroups.map(group=>[group,false])),
        pool:recipient?new WalletRelayPool({enablePing:false,enableReconnect:false}):this.pool,closed:false,live:false};
      if(recipient&&signAuth)route.sign=async event=>{
        if(stopped()||route.closed)throw new Error("Delivery subscription closed.");
        const signed=await signAuth(recipient,event);
        if(stopped()||route.closed)throw new Error("Delivery subscription closed.");
        return signed;
      };
      routes.add(route);let reconnect=false;
      route.stop=this.hints(()=>route.groups.map(group=>({kinds:[1059],"#p":group,limit:DELIVERY_PAGE})),
        event=>emit(event,relay),undefined,()=>{
          reconnect=true;
          route.live=false;
          for(const group of route.groups)route.pending.set(group,route.pending.get(group)??false);
          if(!stopped()&&!route.closed)onIncomplete(route.groups.flat());
        },undefined,()=>{
          route.live=true;
          if(reconnect){
            // An older walk may have completed after live coverage was lost.
            // Readiness reasserts that gap before joining its one follow-up.
            for(const group of route.groups)route.pending.set(group,route.pending.get(group)??false);
            catchUp(relay);
          }else{
            reconnect=true;
            checked(route.groups.flat());
          }
        },{pool:route.pool,relay,authRequired:recipient?undefined:()=>protect(relay),
          authenticate:route.sign?async(_relay,connection)=>connection.auth(route.sign!):undefined});
      for(const group of route.groups)begin(route,group);
    };
    const protect=(relay:string)=>{
      if(stopped()||protectedRelays.has(relay))return;
      protectedRelays.add(relay);
      for(const route of routes)if(route.relay===relay){route.closed=true;route.stop?.();routes.delete(route);}
      // NIP-42 authentication is connection scoped. Never authenticate several
      // trade recipients (or a wallet key) on one connection or mixed filter.
      if(signAuth)for(const recipient of keys)install(relay,recipient);
      else onIncomplete(keys);
    };
    for(const relay of this.relays)install(relay);
    const stop=Object.assign(() => {
      aborted = true;
      clearTimeout(retry);
      walks.clear();
      for(const route of routes){route.closed=true;route.stop?.();if(route.pool!==this.pool)route.pool.destroy();}routes.clear();
      this.stops.delete(stop);
    }, { resume:()=>catchUp(),wake: () => { clearTimeout(retry); retry = undefined; catchUp(); } });
    this.stops.add(stop);return stop;
  }
  private async walkRelay(relay: string, keys: string[], emit: (event: Event) => void, onIncomplete: () => void, aborted: () => boolean,
    route?:{pool:SimplePool;sign?:AuthSigner;authRequired:()=>void}) {
    const MAX_ATTEMPTS = 3;
    let until: number | undefined, pages = 0, widest = 0;
    const walked = new Set<string>();
    let attempts = 0;
    for (;;) {
      if (aborted()) return;
      let events: Event[];
      try {
        events = await this.schedule(relay, () => this.query(relay, {
          kinds: [1059], "#p": keys, limit: DELIVERY_PAGE, ...(until !== undefined ? { until } : {}),
        },route?{...route,closed:aborted}:undefined),false,aborted).result;
        attempts = 0;
      } catch {
        // Ownership is rechecked in rejection paths too: a stopped or replaced
        // subscriber reports nothing from a late failure.
        if (aborted()) return;
        // This relay's history is unavailable, not absent, and not complete.
        if (++attempts >= MAX_ATTEMPTS) { onIncomplete(); return; }
        await new Promise(resolve => setTimeout(resolve, retryDelay(attempts)));
        continue;
      }
      // Ownership is rechecked after the awaited read: a stopped or replaced
      // subscriber must not receive this page.
      if (aborted()) return;
      // Traversal progress counts events new to THIS relay's walk; overlap
      // with another relay is deduplication, never exhaustion.
      let fresh = 0;
      for (const event of events) {
        if (walked.has(event.id)) continue;
        walked.add(event.id);
        fresh++;
        emit(event);
      }
      if (!events.length) return; // This relay stores nothing more here.
      widest = Math.max(widest, events.length);
      const oldest = [...events].reduce((low, event) => Math.min(low, event.created_at), Infinity);
      if (!fresh) {
        // Nothing new from this page. Two very different cases end here: the
        // relay had nothing older (a narrower page than this walk has already
        // served), or the inclusive cursor cannot descend because the boundary
        // second is saturated. Only the second is unproven history — and it is
        // identified by the timestamp boundary, never by inferring a relay's
        // advertised capacity from one short result.
        if (events.length >= widest && until !== undefined && oldest === until) onIncomplete();
        return;
      }
      if (++pages >= MAX_DELIVERY_PAGES) { onIncomplete(); return; } // Resumable boundary, not history.
      // The cursor walks down the relay's newest-first order. The single
      // oldest event is excluded from it: a live arrival interleaved mid-page
      // can carry a randomized timestamp far below the page, and the excluded
      // slot keeps such an event from dragging the window past uncached
      // history (at most one repeated event per page).
      const ordered = [...events].sort((left, right) => right.created_at - left.created_at);
      until = (ordered[ordered.length - 2] ?? ordered[0])!.created_at;
    }
  }
  private async query(
    relay: string,
    filter: Filter & { limit: number },
    route?:{pool:SimplePool;sign?:AuthSigner;authRequired:()=>void;closed?:()=>boolean},
  ): Promise<Event[]> {
    // A cold connection has its own bounded wait. Starting the read deadline
    // before TLS/websocket setup gave a six-second handshake only five seconds
    // to finish, leaving healthy replicas with no actual readback window.
    let connection;
    const backup = !route && filter.kinds?.length === 1 && filter.kinds[0] === KIND;
    const sign = route?.sign ?? (backup ? this.signBackup : undefined);
    try{connection=await (route?.pool??(backup ? this.backupPool : this.pool)).ensureRelay(relay,{connectionTimeout:6000});}
    catch{throw new RecoveryFailure("unavailable","Recovery relay is unavailable.",relay);}
    if(this.closed||route?.closed?.())throw new RecoveryFailure("unavailable","Recovery relay is unavailable.",relay);
    const started=performance.now();timings.relayReads++;
    const readTime = onionHost(new URL(relay).hostname) ? onionRelayRoundTrip : 5000;
    const deadline = Date.now() + readTime;
    return new Promise((resolve, reject) => {
      let finished = false;
      let subscription: { close(reason?: string): void } | undefined;
      const events = new Map<string,Event>();
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        timings.relayReadMs+=performance.now()-started;
        clearTimeout(timer);
        subscription?.close("arket-read-finished");
        if (error) reject(error);
        else resolve([...events.values()]);
      };
      const timer = setTimeout(
        () => finish(new RecoveryFailure("unavailable","Recovery relay did not finish its readback.",relay)),
        readTime,
      );
      // nostr-tools also invokes oneose on its own timeout. Keep that timeout
      // past our deadline so an unavailable replica cannot look conclusively empty.
      let authenticated=false;
      const subscribe=()=>{if(finished)return;try {
          subscription = connection.subscribe([filter], {
            eoseTimeout: readTime + 1000, // The read deadline wins over synthetic EOSE.
            onevent: (event) => {
              if (finished) return;
              timings.readbackBytes+=new TextEncoder().encode(JSON.stringify(event)).length;
              // A live subscription echo may precede the same stored event's
              // historical replay/EOSE. Bound DISTINCT records, while retaining
              // exact-byte checks and counting every received payload's bytes.
              const previous=events.get(event.id);
              if(previous){
                if(previous.sig!==event.sig||previous.content!==event.content)
                  finish(new Error("Recovery relay returned conflicting bytes for one event ID."));
                return;
              }
              if (events.size >= filter.limit)
                finish(new Error("Recovery relay exceeded the read limit."));
              else events.set(event.id,event);
            },
            oneose: () =>
              finish(
                Date.now() >= deadline
                  ? new RecoveryFailure("unavailable","Recovery readback timed out.",relay)
                  : undefined,
              ),
            onclose: reason => {
              if(finished)return;
              if(authenticationRequired(reason)){
                if(sign&&!authenticated){authenticated=true;void connection.auth(sign).then(subscribe,()=>{
                  finish(new RecoveryFailure("unavailable","Recovery relay authentication failed.",relay));connection.close();
                });return;}
                route?.authRequired();
              }
              finish(new RecoveryFailure("unavailable","Recovery relay disconnected before readback completed.",relay));
            },
          });
          if (finished) subscription.close("arket-read-finished");
      } catch {finish(new RecoveryFailure("unavailable","Recovery relay is unavailable.",relay));}};
      subscribe();
    });
  }
  private async acknowledgeAt(relay: string, event: Event): Promise<void> {
    const started=performance.now();timings.relayPublications++;
    timings.backupBytes+=new TextEncoder().encode(JSON.stringify(event)).length;
    const backup = event.kind === KIND;
    const [accepted] = (backup ? this.backupPool : this.pool).publish([relay], event, { maxWait: 5000, onauth:backup ? this.signBackup : undefined });
    try{
      const reason = await accepted;
      if (reason.startsWith("connection failure:")) throw new Error(reason);
      recordRecoveryCheck?.(relay,{outcome:"acknowledged",elapsedMs:performance.now()-started});
    }catch(error){
      const timedOut=error instanceof Error&&error.message==="publish timed out";
      recordRecoveryCheck?.(relay,{
        outcome:timedOut?"write-timeout":"write-failed",
        elapsedMs:performance.now()-started,
      });
      if(timedOut)throw new RecoveryWriteTimeout(relay);
      throw new RecoveryFailure("unavailable","Recovery relay did not acknowledge the saved record.",relay);
    }finally{timings.relayPublishMs+=performance.now()-started;}
  }
  private async missingAt(relay:string,events:Event[],message:string):Promise<Event[]> {
    const missing:Event[]=[];
    for(let offset=0;offset<events.length;offset+=PAGE_SIZE){
      const batch=events.slice(offset,offset+PAGE_SIZE);
      const matches=await this.query(relay,{ids:batch.map(event=>event.id),...(batch.every(event=>event.kind===KIND)?{kinds:[KIND],authors:[batch[0]!.pubkey]}:{}),limit:batch.length}).catch(error=>{
        recordRecoveryCheck?.(relay,{outcome:"read-failed",expected:batch.length});
        throw error;
      });
      const readback=new Map(matches.map(event=>[event.id,event]));
      const before=missing.length;
      let invalid=false;
      for(const event of batch){
        const candidate=readback.get(event.id);
        if(!candidate)missing.push(event);
        else if(candidate.sig!==event.sig||candidate.content!==event.content||!verifyEvent(JSON.parse(JSON.stringify(candidate)))){
          invalid=true;break;
        }
      }
      const incomplete=invalid||missing.length!==before;
      recordRecoveryCheck?.(relay,{outcome:incomplete?"incomplete":"verified",expected:batch.length,returned:readback.size});
      if(invalid)throw new RecoveryFailure("incomplete",message,relay);
    }
    return missing;
  }
  private async verifyAt(relay:string,events:Event[],message="Recovery relay acknowledged a record without exact readback.") {
    if((await this.missingAt(relay,events,message)).length)throw new RecoveryFailure("incomplete",message,relay);
  }
  private publication(relay: string, event: Event, critical: boolean, aborted?:()=>boolean) {
    this.remember(event); // Own publication echoes are not remote changes.
    const key = `${relay}:${event.id}`;
    const existing = this.publications.get(key);
    if (existing) {
      existing.job.critical ||= critical;
      this.drain();
      return existing.result;
    }
    const scheduled = this.schedule(relay,() => this.acknowledgeAt(relay, event), critical,aborted,critical);
    const result = scheduled.result.finally(() => this.publications.delete(key));
    this.publications.set(key, { job: scheduled.job, result });
    return result;
  }
  private storageParts(event:Event,parts:Event[]) {
    const ids=partIDs(event),known=new Map(parts.map(part=>[part.id,part]));
    if(ids.length!==parts.length||known.size!==parts.length)throw new RecoveryFailure("incomplete","Recovery storage parts are incomplete.");
    if(parts.length&&new TextEncoder().encode(JSON.stringify(event)).length>MAX_RECOVERY_EVENT_BYTES)
      throw new Error("Recovery storage manifest is too large.");
    return ids.map(id=>{
      const part=known.get(id);if(!part)throw new RecoveryFailure("incomplete","Recovery storage parts are incomplete.");
      if(new TextEncoder().encode(JSON.stringify(part)).length>MAX_RECOVERY_EVENT_BYTES)
        throw new Error("Recovery storage part is too large.");
      authenticate(event.pubkey,part,PART_DOMAIN);
      return part;
    });
  }
  private async checkpointBundleAt(relay:string,event:Event,parts:Event[],critical:boolean,retryUnavailable?:AbortSignal) {
    const events=[event,...parts],copy=`${relay}:${event.id}`;
    let pending=parts,writeManifest=true;
    if(!critical&&this.uncertainCopies.has(copy)){
      const missing=await this.schedule(relay,()=>this.missingAt(relay,events,"Recovery relay returned invalid saved bytes."),false,undefined,false).result;
      if(!missing.length){this.uncertainCopies.delete(copy);return;}
      writeManifest=missing[0]===event;
      pending=writeManifest?missing.slice(1):missing;
    }
    // Only this checkpoint can reuse these ACKs. A retry still needs every
    // missing ACK and an exact readback of the entire bundle on this relay.
    const acknowledged=retryUnavailable && new Set<Event>();
    const publish=async(item:Event,stopped?:()=>boolean)=>{
      if(acknowledged?.has(item))return;
      try{await this.publication(relay,item,critical,stopped);acknowledged?.add(item);}
      catch(error){
        if(!critical&&!this.closed&&error instanceof RecoveryWriteTimeout){
          this.uncertainCopies.add(copy);
          if(this.uncertainCopies.size>MAX_QUEUED)this.uncertainCopies.delete(this.uncertainCopies.values().next().value!);
        }
        throw error;
      }
    };
    const save=async()=>{
      // Settle in-flight writes before retrying. Queued siblings of a failed
      // write must not start another cooldown before the retry can run.
      let next=0,failed=false,failure:unknown;
      const stopped=retryUnavailable && (()=>retryUnavailable.aborted||failed);
      await Promise.all(Array.from({length:Math.min(4,pending.length)},async()=>{
        while(next<pending.length&&!failed){
          try{await publish(pending[next++],stopped);}catch(error){if(!failed){failed=true;failure=error;}}
        }
      }));
      if(failed)throw failure;
      if(writeManifest)await publish(event,stopped);
      await this.schedule(relay,()=>this.verifyAt(relay,events),critical,stopped,critical).result;
    };
    try{await save();}
    catch(error){
      if(!retryUnavailable||this.closed||!(error instanceof RecoveryFailure)||error.issue.kind!=="unavailable")throw error;
      retryUnavailable.throwIfAborted();
      // Re-enter the critical queue once. Its per-relay backoff waits outside
      // the execution slots, leaving the healthy replicas free to make progress.
      await save();
    }
    this.uncertainCopies.delete(copy);
  }
  async checkpoint(event: Event, parts:Event[]=[], options?:{retryUnavailable:AbortSignal}): Promise<void> {
    parts=this.storageParts(event,parts);
    const key=options ? `${event.id}:retry` : event.id;
    const existing=this.barriers.get(key);if(existing)return existing;
    const started=performance.now();
    const result=Promise.allSettled(this.relays.map(relay=>this.checkpointBundleAt(relay,event,parts,true,options?.retryUnavailable))).then(results=>{
      options?.retryUnavailable.throwIfAborted();
      for(const result of results)if(result.status==="rejected")throw result.reason;
    }).finally(()=>{this.barriers.delete(key);timings.relayMs+=performance.now()-started;});
    this.barriers.set(key,result);
    return result;
  }
  // Explicit, trade-scoped readers reuse this pool/scheduler. No subscription,
  // archive fetch or implicit repair; callers must treat a saturated page as
  // incomplete and still checkpoint exact events before any financial effect.
  readEvents(relay:string,filter:Filter):Promise<Event[]> {
    if(!this.relays.includes(relay)||!Number.isSafeInteger(filter.limit)||!filter.limit||filter.limit<1||filter.limit>100)
      return Promise.reject(new Error("Recovery query exceeds its configured replica/page bounds."));
    return this.schedule(relay,()=>this.query(relay,{...filter,limit:filter.limit!})).result;
  }
  async replicate(event: Event, retained: string[], parts:Event[]=[], verified:(relay:string)=>Promise<void>=async()=>{}): Promise<string[]> {
    parts=this.storageParts(event,parts);
    const accepted = new Set(retained.filter(relay => this.relays.includes(relay)));
    await Promise.allSettled(this.relays.filter(relay => !accepted.has(relay)).map(async relay => {
      await this.checkpointBundleAt(relay,event,parts,false);
      if(this.closed)return;
      await verified(relay);
      accepted.add(relay);
    }));
    return [...accepted];
  }
  private async archive(
    relay: string,
    author: string,
  ): Promise<Map<string, Event>> {
    const events = new Map<string, Event>();
    let until: number | undefined;
    let bytes = 0;
    for (;;) {
      const page = await this.schedule(relay,() => this.query(relay, {
        authors: [author],
        kinds: [KIND],
        "#d": [RECOVERY_TAG],
        limit: PAGE_SIZE,
        ...(until === undefined ? {} : { until }),
      })).result;
      for (const event of page) {
        if (!Number.isSafeInteger(event.created_at) || event.created_at < 0)
          throw new Error("Invalid recovery timestamp.");
        if (!events.has(event.id)) {
          bytes += new TextEncoder().encode(JSON.stringify(event)).length;
          if (bytes > MAX_ARCHIVE_BYTES)
            throw new Error("Recovery archive exceeds the local audit budget.");
          events.set(event.id, event);
        }
      }
      if (page.length < PAGE_SIZE) break;
      const oldest = Math.min(...page.map((event) => event.created_at));
      // NIP-01 has no ID cursor. Keep the boundary second inclusive: subtracting
      // one would silently discard tied events. A saturated second cannot be
      // conclusively paginated with this API; fail instead of accepting a prefix.
      if (oldest === until)
        throw new RecoveryFailure("incomplete","Recovery relay cannot paginate a saturated timestamp.",relay);
      until = oldest;
    }
    // Parts have their own d tag: many chunks created in one second must not
    // saturate the archive's timestamp cursor. Fetch only signed root references.
    const ids=[...new Set([...events.values()].flatMap(event=>partIDs(authenticate(author,event))))];
    for(let offset=0;offset<ids.length;offset+=PAGE_SIZE){
      const batch=ids.slice(offset,offset+PAGE_SIZE);
      const parts=await this.schedule(relay,()=>this.query(relay,{ids:batch,kinds:[KIND],authors:[author],limit:batch.length})).result;
      for(const part of parts)if(!events.has(part.id)){
        bytes+=new TextEncoder().encode(JSON.stringify(part)).length;
        if(bytes>MAX_ARCHIVE_BYTES)throw new Error("Recovery archive exceeds the local audit budget.");
        events.set(part.id,part);
      }
    }
    return events;
  }
  private async history(
    key: Uint8Array,
    local: Event[] = [],
    original: string[] = [],
  ) {
    const urls=[...new Set([...this.relays,...original])];
    const results = await Promise.allSettled(
      urls.map(async relay=>{
        try{return await this.archive(relay,getPublicKey(key));}
        catch(error){throw error instanceof RecoveryFailure?error:new RecoveryFailure("invalid");}
      }),
    );
    const events = new Map(local.map((event) => [event.id, event]));
    for (const result of results) if (result.status === "fulfilled")
      for (const [id, event] of result.value) events.set(id, event);
    return { events, results, urls };
  }
  // A mutable context may start at revision one only after every configured
  // source has answered. A read used for offline exits cannot establish absence.
  async readContext(key:Uint8Array,entity:string){
    const {events,results}=await this.history(key);
    for(const result of results)if(result.status==="rejected")throw result.reason;
    return recoveryHeads(key,events.values()).get(entity);
  }
  // Independent Bitcoin recovery reads authenticated material without repair,
  // spending authority, a coordinator call or an Ark provider. Either replica
  // or locally retained material can suffice; this never certifies completeness.
  async read(key: Uint8Array, local: Event[] = []) {
    const { events } = await this.history(key, local);
    // An unrelated incomplete trade history must not withhold an independent
    // exit. Keep self-contained exit/Bitcoin retry records and immutable phase
    // facts as conflict evidence, without requiring a complete trade history.
    const author=getPublicKey(key),conversation=getConversationKey(key,author);
    let exits:Event[];
    try{exits = [...events.values()].filter(event => {
      try {
        const record = decodeRecord(author,conversation,event,events);
        const financial=/^financial:[0-9a-f]{64}:(submit|finalize|observed|superseded|admission-refused|sale-retired|boarding|boarding-recovery|boarding-finalize|boarding-aborted)$/.exec(record.entity);
        return record.revision === 1 && record.parent === null && (record.entity.startsWith("exit:") ||
          record.entity.startsWith("exit-combined:") || record.entity.startsWith("bitcoin:") || record.entity.startsWith("bitcoin-preparation:") || record.entity.startsWith("lightning:") ||
          reservesWalletInputs(record.entity) || record.entity.startsWith("lightning-send:") || !!financial&&financial[1]===record.payload.stage ||
          record.entity.startsWith("bitcoin-outcome:")&&record.payload.kind==="bitcoin-dispute-delivery");
      } catch { return false; }
    });}finally{conversation.fill(0);}
    const parts=[...events.values()].filter(event=>event.tags.some(tag=>tag[0]==="d"&&tag[1]===PART_DOMAIN));
    return recoveryHeads(key,[...exits,...parts]);
  }
  async restore(
    key: Uint8Array,
    local: Event[] = [],
    validate?: (heads: Map<string, RecoveryHead>) => unknown,
    original: string[] = [],
  ): Promise<Map<string, RecoveryHead>> {
    if(original.length)original=validateReplicas(original);
    // Replacement retains at least one readable original source. Candidate
    // connectivity alone cannot establish that an empty archive is complete.
    // Read each distinct location once; unavailable retired services are not
    // mandatory, but all available original records participate in validation.
    const { events, results: settled, urls } = await this.history(key, local, original);
    for (let index=0;index<settled.length;index++){
      const result=settled[index];
      if(result.status==="rejected"&&(index<this.relays.length||!(result.reason instanceof RecoveryFailure)||result.reason.issue.kind!=="unavailable"))
        throw result.reason;
    }
    if(original.length&&!original.some(relay=>settled[urls.indexOf(relay)]?.status==="fulfilled"))
      throw new RecoveryFailure("incomplete","Recovery replacement needs a readable original archive; local heads alone do not establish complete history.");
    const results = settled.slice(0,this.relays.length).flatMap(result => result.status === "fulfilled" ? [result.value] : []);
    // Validate the entire union BEFORE repairing either replica. This includes
    // local heads and pending events, so stale devices cannot overwrite a fork.
    let heads:Map<string,RecoveryHead>;
    try{heads=recoveryHeads(key,events.values());}
    catch(error){throw error instanceof RecoveryFailure?error:new RecoveryFailure("invalid");}
    await validate?.(heads);
    for (const event of [...events.values()].sort((a, b) => a.created_at - b.created_at))
      this.remember(event);
    await Promise.all(
      this.relays.map(async (relay, index) => {
        // Replacement certifies the selected set: acknowledge every exact
        // record on every selected service, including retained locations.
        // Ordinary unchanged audits still publish nothing.
        const missing = [...events.values()].filter(
          event => original.length || !results[index].has(event.id),
        );
        // Bounded repair concurrency shares the existing connection. Known
        // events are never republished; parents are repaired just like heads.
        for (let offset = 0; offset < missing.length; offset += 4) {
          const batch = await Promise.allSettled(
            missing
              .slice(offset, offset + 4)
              // Share ACKs with in-flight checkpoints. nostr-tools has one
              // resolver per relay/event: publishing it twice concurrently
              // replaces that resolver and can strand the earlier checkpoint.
              .map((event) => this.publication(relay, event, false)),
          );
          for (const result of batch)
            if (result.status === "rejected") throw result.reason;
        }
        if (missing.length || original.length) {
          // Re-read the entire known manifest on this repaired replica. Testing
          // just its heads (or the union of both relays) misses an evicted parent.
          const required = [...events.values()];
          for (let offset = 0; offset < required.length; offset += 100) {
            const batch = required.slice(offset, offset + 100);
            await this.schedule(relay,()=>this.verifyAt(relay,batch,"Recovery replica did not retain the complete history.")).result;
          }
        }
      }),
    );
    return heads;
  }
  // Phrase admission reads the original archives, without repair/publication,
  // writer authority or a financial readback barrier. Existing encrypted records
  // cannot be filtered by entity before decryption. Only restore pays this cost.
  async reservations(key:Uint8Array,local:Event[]=[]){
    const {events,results}=await this.history(key,local);
    for(const result of results)if(result.status==="rejected")throw result.reason;
    const heads=recoveryHeads(key,events.values());
    if(![...heads.keys()].some(entity=>entity.startsWith("financial:")))
      throw new RecoveryFailure("incomplete","The selected services returned no authenticated financial history. An empty response cannot establish this wallet’s old reservations; use its original device or recovery locations.");
    return heads;
  }
}

// Shared connection/session hints for recovery and the fixed service channel.
// Callers own bounded admission/dedup and SQL cursors; this owns reconnect only.
export function relayHints(pool:SimplePool,relays:string[],closed:()=>boolean,
 filter:(state:{since:number})=>Filter|Filter[],onEvent:(event:Event)=>void,
 onGap?:(relay:string)=>void,onDisconnect?:(relay:string)=>void,onReady?:(relay:string)=>void,
 onConnect?:(relay:string,connection:Awaited<ReturnType<SimplePool["ensureRelay"]>>)=>void,
 retry?:HintRetry, connectionTimeout=6000){
    const states = relays.map(relay => ({ relay, since: Math.floor(Date.now() / 1000) - 30,
      attempt: 0, early:false, retrying:false, generation:0, timer: undefined as ReturnType<typeof setTimeout> | undefined,
      authentication:undefined as Awaited<ReturnType<SimplePool["ensureRelay"]>>|undefined,
      connection:undefined as Awaited<ReturnType<SimplePool["ensureRelay"]>>|undefined,
      probe:undefined as (()=>void)|undefined,
      deadline: undefined as ReturnType<typeof setTimeout> | undefined,
      subscription: undefined as { close(reason?: string): void } | undefined }));
    let stopped = false;
    const open = (state: typeof states[number]) => {
      if (stopped || closed()) return;
      const generation=++state.generation;
      const owned=()=>!stopped&&!closed()&&state.generation===generation;
      let count = 0;
      let catchingUp = true;
      state.retrying=false;
      const reconnect = () => {
        if (!owned() || state.timer) return;
        clearTimeout(state.deadline);
        state.generation++; // Late synthetic EOSE/events belong to the closed pass.
        state.probe?.();state.probe=undefined;
        state.connection=undefined;
        state.authentication=undefined;
        state.retrying=true;
        retry?.failed(state.relay);
        onDisconnect?.(state.relay);
        const subscription=state.subscription;
        state.subscription = undefined;
        state.timer = setTimeout(() => {
          state.timer = undefined;
          state.early=false;open(state);
        }, retry?Math.max(1,retry.after(state.relay)-Date.now()):relayRetryDelay(state.attempt++));
        subscription?.close("arket-watch-retry");
      };
      if(Date.now()<(retry?.after(state.relay)??0)){
        state.retrying=true;
        state.timer=setTimeout(()=>{state.timer=undefined;open(state);},retry!.after(state.relay)-Date.now());return;
      }
      void pool.ensureRelay(state.relay, { connectionTimeout }).then(connection => {
        if (!owned()) return;
        state.connection=connection;
        const initial = filter(state);
        state.deadline=setTimeout(reconnect,6000);
        state.subscription = connection.subscribe(Array.isArray(initial) ? initial : [initial], {
          eoseTimeout: 7000, // Our six-second deadline invalidates synthetic EOSE.
          onevent: event => {
            if (!owned()) return;
            state.attempt=0;state.early=false;retry?.ready(state.relay);
            state.since = Math.max(state.since, Math.min(event.created_at, Math.floor(Date.now() / 1000)) - 30);
            if (catchingUp && ++count === PAGE_SIZE) onGap?.(state.relay); // Larger gaps require explicit audit.
            onEvent(event);
          },
          oneose: () => { if(!owned())return;clearTimeout(state.deadline);catchingUp = false; state.attempt = 0;state.early=false;retry?.ready(state.relay);onReady?.(state.relay); },
          onclose: reason=>{
            if(!owned())return;
            if(authenticationRequired(reason)){
              clearTimeout(state.deadline);
              if(retry?.authenticate){
                const refused=()=>{if(owned()){reconnect();connection.close();}};
                if(state.authentication===connection){refused();return;}
                state.authentication=connection;
                void retry.authenticate(state.relay,connection).then(()=>{
                  if(owned()){state.subscription=undefined;open(state);}
                },refused);return;
              }
              if(retry?.authRequired){retry.authRequired(state.relay);return;}
            }
            reconnect();
          },
        });
        if(owned())onConnect?.(state.relay,connection);
      }).catch(reconnect);
    };
    const stop = () => {
      if(stopped)return;
      stopped = true;
      for (const state of states) {
        clearTimeout(state.timer);
        clearTimeout(state.deadline);
        state.probe?.();state.probe=undefined;
        state.subscription?.close("arket-watch-stopped");
      }
    };
    const check=()=>{
      if(stopped||closed())return;
      // Demand-driven liveness, separate from service completion. A real EOSE
      // on a narrow empty query proves relay communication, even if the
      // coordinator is slow. Never turn a synthetic EOSE into that evidence.
      for(const state of states){
        const connection=state.connection,generation=state.generation;
        if(stopped||closed()||state.probe||state.retrying||!connection?.connected)continue;
        let subscription:{close:()=>void}|undefined,finished=false;
        const owned=()=>!stopped&&!closed()&&state.generation===generation&&state.connection===connection;
        const finish=(silent=false)=>{
          if(finished)return;finished=true;clearTimeout(timer);state.probe=undefined;subscription?.close();
          if(silent&&owned())connection.close();
        };
        const timer=setTimeout(()=>finish(true),6000);state.probe=()=>finish();
        try{
          const filters=filter(state);
          subscription=connection.subscribe((Array.isArray(filters)?filters:[filters]).map(value=>({...value,ids:["0".repeat(64)],limit:1})),
            {eoseTimeout:7000,oneose:()=>finish(),onevent:()=>finish(),onclose:()=>finish()});
          if(finished)subscription.close();
        }catch{finish(true);}
      }
    };
    for (const state of states) open(state);
    return Object.assign(stop,{check,resume:()=>{
      if(stopped||closed())return false;
      let resumed=false;
      for(const state of states)if(state.retrying&&state.timer&&!state.early){
        if(retry&&Date.now()<retry.after(state.relay))continue;
        state.early=true;clearTimeout(state.timer);state.timer=undefined;open(state);resumed=true;
      }
      return resumed;
    },wake:()=>{
      if(stopped||closed())return;
      for(const state of states){
        state.attempt=0;
        if(state.retrying&&state.timer){clearTimeout(state.timer);state.timer=undefined;state.early=false;open(state);}
      }
      check();
    }});
}
