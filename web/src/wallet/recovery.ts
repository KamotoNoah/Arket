import type { SimplePool } from "nostr-tools/pool";
import { onionHost, onionWebSocket } from "../relay-url";
import { onionRelayRoundTrip, WalletRelayPool } from "../relay-route";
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
import {gzipSync} from "fflate";
import {decodeGzipText} from "../gzip";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR,NETWORK,hex,toBase64,fromBase64} from "../protocol";
import {backupAuthTags,canonicalRecoveryRelay,pinnedOnion,webRelease,verifyRelayDeployment} from "../release";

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
const activeReplicas = new Set<RecoveryReplicas>();
export function noteServiceRelayActivity(relays: readonly string[], phase: "request" | "execute" | "idle") {
  const until=phase==="idle"?0:Date.now()+(phase==="execute"?300:1200);
  for (const raw of relays) {
    let url: string;
    try { url = normalizeURL(pinnedOnion ? canonicalRecoveryRelay(new URL(raw)).href : raw); } catch { continue; }
    if (!until) serviceBusyUntil.delete(url);
    else serviceBusyUntil.set(url, Math.max(serviceBusyUntil.get(url) ?? 0, until));
  }
  // Once execution has its turn on the wire, the next wait can be the
  // operator's. Copies can make progress without waiting for its reply.
  if (phase!=="request") for (const replica of activeReplicas) replica.drainNow(until);
}
type RelayWork = "copy" | "audit" | "checkpoint";
type RelayJob = { work:RelayWork; relay:string; start(): void; cancel(error?: Error): void };
type AuthSigner=(event:EventTemplate)=>Promise<VerifiedEvent>;
type RecoveryConnection = Awaited<ReturnType<SimplePool["ensureRelay"]>>;
type HintRetry={after:(relay:string)=>number;failed:(relay:string)=>void;ready:(relay:string)=>void;
  authenticate:(relay:string,connection:RecoveryConnection,previous?:string)=>Promise<void>};
const authenticationRequired=(reason:string)=>/^(?:ERROR:\s*)?auth-required:/.test(reason);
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
    return normalizeURL(canonicalRecoveryRelay(url).href);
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
  const url=new URL(relay,pinnedOnion?webRelease!.origin:origin);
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
}
function checkRecordSize(bytes:number) {
  if(bytes>MAX_RECOVERY_BYTES)throw new Error("Recovery record is too large.");
}
function encodeRecord(record: RecoveryRecord) {
  validateRecord(record);
  const plaintext=JSON.stringify(record);
  const bytes=new TextEncoder().encode(plaintext);
  try {
    checkRecordSize(bytes.length);
    // Signed trade records are also nested in recovery envelopes. Compact
    // their repeated terms before encryption, while leaving small records alone.
    if(bytes.length<=16*1024&&(bytes.length<2048||record.payload.protocol!=="arket.market.v1"))return plaintext;
    const compressed=gzipSync(bytes,{mtime:0});
    try{
      if(bytes.length<=16*1024&&5+4*Math.ceil(compressed.length/3)>=bytes.length)return plaintext;
      return "gzip:"+toBase64(compressed);
    }
    finally{compressed.fill(0);}
  } finally {bytes.fill(0);}
}
function signedEvent(key:Uint8Array,conversation:Uint8Array,plaintext:string,tags:string[][]) {
  return finalizeEvent({kind:KIND,created_at:Math.floor(Date.now()/1000),tags,content:encrypt(plaintext,conversation)},key);
}
// Root and parts commit together. A pending retry reuses every nonce and signature.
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
function serializeRecoveryEvent(event:Event){
  const json=JSON.stringify(event);
  if(new TextEncoder().encode(json).length>MAX_RECOVERY_EVENT_BYTES)
    throw new Error("Recovery event is too large.");
  return json;
}
function authenticate(author:string,value:Event,domain:string=RECOVERY_TAG) {
  // Reparse to avoid trusting an in-memory signature-verification cache after
  // mutation. Authentication always precedes decryption and schema validation.
  const event: Event = JSON.parse(serializeRecoveryEvent(value));
  if (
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
      const text=decrypt(part.content,conversation);
      if(!text.startsWith("part:")||text.length>PART_SIZE+5)
        throw new Error("Recovery storage part is invalid.");
      return text.slice(5);
    }).join("");
    if(plaintext.length!==manifest.length)throw new Error("Recovery storage length differs.");
  }
  if(plaintext.startsWith("gzip:")) {
    const data=fromBase64(plaintext.slice(5));
    try{plaintext=decodeGzipText(data,MAX_RECOVERY_BYTES);}
    finally{data.fill(0);}
  } else checkRecordSize(new TextEncoder().encode(plaintext).length);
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
export const financialEntity=/^financial:([0-9a-f]{64}):(submit|finalize|observed|superseded|admission-refused|sale-retired)$/;

// Classification after authentication/schema validation, never spending authority.
// Share it with outbox admission so terminal observations cannot be stranded.
export function terminalRecoveryRecord(record:RecoveryRecord) {
  if(record.revision!==1||record.parent!==null)return false;
  const {entity,payload}=record;
  const financial=/^financial:([0-9a-f]{64}):(observed|superseded|admission-refused|sale-retired)$/.exec(entity);
  return !!financial&&payload.stage===financial[2]&&(financial[2]==="superseded"
    ? typeof payload.replacement==="string"&&/^[0-9a-f]{64}$/.test(payload.replacement)
    : payload.arkTxid===financial[1]&&(financial[2]!=="admission-refused"||typeof payload.submitDigest==="string"&&/^[0-9a-f]{64}$/.test(payload.submitDigest)));
}
// Identical outcome and exit packages are immutable documents, not terminal receipts. Their
// content-addressed namespace cannot retire an operation or release inputs.
export const recoveryDigest = (payload: Record<string, unknown>) =>
  hex(sha256(new TextEncoder().encode(JSON.stringify(payload))));
function immutableRecoveryDocument(record:RecoveryRecord){
 if(record.revision!==1||record.parent!==null)return false;
 if(record.entity.startsWith("exit:")&&(record.payload.kind==="exit"||record.payload.kind==="escrow"))
   return record.entity===`exit:${recoveryDigest(record.payload)}`;
 return bitcoinOutcomeID(record)!==undefined;
}

export function bitcoinOutcomeID(record:RecoveryRecord) {
 const pkg=record.payload.package as Record<string,unknown>|undefined;
 if(record.payload.kind!=="bitcoin-outcome"||record.revision!==1||record.parent!==null||
    pkg?.format!=="arket.bitcoin-dispute.v1"||typeof pkg.trade!=="string")return;
 const id=recoveryDigest(pkg);
 if(record.entity===`bitcoin-outcome:${pkg.trade}:${id}`)return id;
}

// SDK swaps carry the terms for unilateral claims and refunds. Unlike signed
// exit documents, swap state can advance through several revisions.
function exitEvidence(record:RecoveryRecord) {
  const {entity,payload,revision,parent}=record;
  if(entity.startsWith("rfq:"))return true;
  if(revision!==1||parent!==null)return false;
  const financial=financialEntity.exec(entity);
  return entity.startsWith("exit:") || entity.startsWith("exit-combined:") ||
    entity.startsWith("bitcoin:") || entity.startsWith("bitcoin-preparation:") ||
    reservesWalletInputs(entity) || !!financial&&financial[2]===payload.stage ||
    bitcoinOutcomeID(record)!==undefined;
}

export function recoveryHeads(
  key: Uint8Array,
  events: Iterable<Event>,
  scope: "archive" | "exit" = "archive",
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
      let record:RecoveryRecord;
      try { record=decodeRecord(author,conversation,event,all); }
      catch(error) {
        if(scope==="exit")continue;
        throw error;
      }
      if(scope==="exit"&&!exitEvidence(record))continue;
      decodedBytes+=new TextEncoder().encode(JSON.stringify(record)).length;
      if(decodedBytes>MAX_ARCHIVE_BYTES)throw new Error("Recovery archive exceeds the local audit budget.");
      const parent = `${record.entity}:${record.parent ?? "root"}`;
      const other=children.get(parent);
      if (other && other !== event.id){
        // Two browsers can independently observe the same completion or
        // retirement by the same refund or ruling. These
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
    const incomplete=new Set<string>();
    for (const head of seen.values()) {
      const {event,record}=head;
      if (record.parent) {
        const previous = seen.get(record.parent)?.record;
        // A missing swap ancestor withholds that swap's terms without
        // blocking unrelated exits. Full restore always needs every parent.
        if (!previous && scope==="exit") {
          incomplete.add(record.entity);
          continue;
        }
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
    for(const entity of incomplete)heads.delete(entity);
    return heads;
  } finally {
    conversation.fill(0);
  }
}

// Only recovery connections enter this map. Snapshot the accepted challenge
// when sending a request so concurrent refusals can share one AUTH.
const authentications = new WeakMap<RecoveryConnection,{challenge:string;accepted:boolean}>();
function acceptedChallenge(connection:RecoveryConnection){
  const current=authentications.get(connection);
  return current?.accepted ? current.challenge : undefined;
}
const authRequired = Symbol("authenticate this request");
function authFailure(relay:string){
  return new RecoveryFailure("unavailable","Recovery relay authentication failed.",relay,"auth-failed");
}

class RecoveryPool extends WalletRelayPool {
  constructor(private readonly sign:AuthSigner){super("recovery");}

  // nostr-tools 2.24.1 updates the challenge but caches the first successful
  // AUTH until disconnect. Invalidate only that cache on a changed challenge.
  readonly authenticate = async (relay:string, connection:RecoveryConnection, previous?:string) => {
    const deadline=performance.now()+connection.publishTimeout;
    let timer:ReturnType<typeof setTimeout>|undefined;
    for(let pass=0;pass<2;pass++){
      // A relay can deliver its challenge just after the refusal. Only wait
      // when no usable challenge has arrived, within the same AUTH budget.
      let delay=8;
      while(connection.connected && performance.now()<deadline &&
        (!connection["challenge"] || connection["challenge"]===previous)){
        await new Promise(resolve=>setTimeout(resolve,delay));
        delay=Math.min(delay*2,128);
      }
      const challenge=connection["challenge"];
      if(!connection.connected)throw authFailure(relay);
      if(!challenge||typeof challenge!=="string"||challenge===previous){
        connection.close();
        throw authFailure(relay);
      }
      let state=authentications.get(connection);
      // An older AUTH can time out after another request has already
      // authenticated the replacement challenge on this socket.
      if(state?.challenge===challenge&&state.accepted)return;
      if(performance.now()>=deadline)throw authFailure(relay);
      if(state?.challenge!==challenge){
        if(state)connection["authPromise"]=undefined;
        state={challenge,accepted:false};
        authentications.set(connection,state);
      }
      try {
        // The SDK timeout starts only after signing. An obsolete reply cannot
        // authorize a replay or tear down a newer authentication.
        await Promise.race([connection.auth(this.sign),new Promise<never>((_,reject)=>{
          timer=setTimeout(reject,Math.max(1,deadline-performance.now()));
        })]);
        if(connection["challenge"]!==challenge)continue;
        state.accepted=true;
        return;
      } catch {
        if(connection["challenge"]!==challenge)continue;
        if(connection.connected)connection.close();
        throw authFailure(relay);
      } finally {clearTimeout(timer);}
    }
    throw authFailure(relay);
  };

  // Both reads and writes may be replayed once, only on explicit demand
  // from the original socket. A second refusal retires its stale AUTH.
  async request<T>(relay:string, connection:RecoveryConnection, send:()=>Promise<T>){
    for(let pass=0;;pass++){
      const previous=acceptedChallenge(connection);
      try{return await send();}
      catch(error){
        if(error!==authRequired&&!(error instanceof Error&&authenticationRequired(error.message)))throw error;
        if(pass){
          if(connection.connected&&connection["challenge"]===previous)connection.close();
          throw authFailure(relay);
        }
        await this.authenticate(relay,connection,previous);
      }
    }
  }

  // The generic publisher can resolve a failed dial as a string and only
  // handles one spelling of auth-required.
  override publish(relays:string[],event:Event,_options?:Parameters<SimplePool["publish"]>[2]){
    return relays.map(async relay=>{
      const connection=await this.ensureRelay(relay,{connectionTimeout:4000}).catch(()=>{
        throw new RecoveryFailure("unavailable","Recovery relay is unavailable.",relay,"connect-failed");
      });
      return this.request(relay,connection,()=>connection.publish(event));
    });
  }
}

// One SDK pool per unlocked wallet session. Publish/readback reuses connections;
// Explicit barriers require acknowledgement and exact readback from every
// selected replica. Routine wallet/trade replication uses the background outbox.
export class RecoveryReplicas {
  readonly relays: string[];
  readonly pool:RecoveryPool;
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
  private copyPause?:{until:number};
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
  readonly #key:Uint8Array;
  private readonly author:string;
  constructor(relays: string[], backupKey: Uint8Array) {
    this.#key = backupKey;
    this.author = getPublicKey(backupKey);
    this.relays = validateReplicas(relays);
    // NIP-42 authenticates the socket. Coordinator traffic has its own pool.
    this.pool = new RecoveryPool(async event => {
      if (this.closed || event.kind !== 22242) throw new Error("Invalid recovery authentication request.");
      return finalizeEvent({...event,tags:backupAuthTags(event.tags)}, this.#key);
    });
    activeReplicas.add(this);
  }
  drainNow(resumeBy=0){
    if(this.closed)return;
    if(resumeBy&&this.copyPause)this.copyPause.until=Math.min(this.copyPause.until,resumeBy);
    this.drain();
  }
  // Give signed funding messages first use of a slow uplink. Only automatic
  // replica traffic yields. Reads, required checkpoints and work on the wire
  // continue. The queue's own timer bounds the wait even if funding stalls.
  deferAutomaticCopies(){
    if(this.closed||this.copyPause&&this.copyPause.until>Date.now())return;
    const pause=this.copyPause={until:Date.now()+10_000};
    return ()=>{
      if(this.copyPause!==pause)return;
      this.copyPause=undefined;
      this.drainNow();
    };
  }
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
    this.pool.destroy();
  }
  private drain() {
    clearTimeout(this.retryTimer);
    // A deadline that blocks admission must also arm the next wakeup, even
    // if the clock crosses it while we scan the queue.
    const now=Date.now();
    // Background publication returns its retained copies to the outbox promptly.
    // Explicit checkpoints and reads may wait without occupying execution slots.
    this.jobs=this.jobs.filter(job=>{
      if(job.work!=="copy"||now>=this.retryAfter(job.relay))return true;
      job.cancel(new RecoveryFailure("unavailable","Recovery relay retry is pending.",job.relay,"cooldown"));return false;
    });
    const readyAt=(job:RelayJob)=>Math.max(this.retryAfter(job.relay),
      job.work==="checkpoint"?0:serviceBusyUntil.get(job.relay)??0,job.work==="copy"?this.copyPause?.until??0:0);
    // Two slots remain available to financial checkpoints even if an audit or
    // background read stalls. Queued low-priority work yields between requests.
    this.jobs.sort((a, b) => Number(b.work==="checkpoint") - Number(a.work==="checkpoint"));
    while (!this.closed && this.running.size < 4) {
      let background=0;
      for(const job of this.running)if(job.background)background++;
      // Leave one global slot for the other replica, including when every
      // request to this relay stalls. The same cap covers reads and writes.
      const available=(job:RelayJob)=>{
        if(now<readyAt(job))return false;
        if(job.work!=="checkpoint"&&background>=2)return false;
        let onRelay=0,backgroundOnRelay=0;
        for(const active of this.running)if(active.relay===job.relay){onRelay++;if(active.background)backgroundOnRelay++;}
        return onRelay<3&&(job.work==="checkpoint"||backgroundOnRelay<1);
      };
      // Financial work normally goes first. After eight starts, admit one
      // waiting recovery job when capacity permits so a stream of checkpoints
      // cannot starve it forever; the two-background-job bound stays intact.
      const recovery=this.financialStarts>=8?this.jobs.findIndex(job=>job.work!=="checkpoint"&&available(job)):-1;
      const index = recovery>=0?recovery:this.jobs.findIndex(available);
      if (index < 0) break;
      this.jobs.splice(index, 1)[0].start();
    }
    // Retry admission belongs to this same bounded queue. Waiting routes use
    // no execution slot and cannot consume the healthy route's read capacity.
    const next=Math.min(...this.jobs.map(readyAt).filter(after=>after>now));
    if(!this.closed&&Number.isFinite(next))this.retryTimer=setTimeout(()=>this.drain(),Math.max(1,next-Date.now()));
  }
  private schedule<T>(relay:string,action: () => Promise<T>, work:RelayWork="audit",aborted?:()=>boolean) {
    let job: RelayJob;
    const result = new Promise<T>((resolve, reject) => {
      job = { work, relay, cancel: (error = new Error("Recovery session closed.")) => reject(error), start: () => {
        if(aborted?.()){job.cancel();return;}
        const low = job.work!=="checkpoint";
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
      else if (this.jobs.length >= MAX_QUEUED || work!=="checkpoint" &&
        this.jobs.filter(job => job.work!=="checkpoint").length >= MAX_QUEUED - 2 * this.relays.length)
        job.cancel(new Error("Recovery queue is full. Retry the saved record."));
      else this.jobs.push(job);
    });
    // Defer starting until identical requests can join or promote the same job.
    queueMicrotask(() => this.drain());
    return { job: job!, result };
  }
  // One reconnect owner for live hints; bounded history uses the read owner.
  watch(onEvent: (event: Event) => void, onGap: () => void = () => {}, onDisconnect: () => void = () => {}) {
    const close = relayHints(this.pool, this.relays, () => this.closed,
      state => ({ authors: [this.author], kinds: [KIND], "#d": [RECOVERY_TAG], since: state.since, limit: PAGE_SIZE }),
      event => {
        // Ignore our own publications and repeats after reconnecting.
        if (this.known.has(event.id)) return;
        this.remember(event);
        onEvent(event);
      }, onGap, onDisconnect, undefined, undefined, {
        after: this.retryAfter, failed: this.failed, ready: this.communicated,
        authenticate: this.pool.authenticate,
      });
    const stop = Object.assign(() => { close(); this.stops.delete(stop); }, { resume: close.resume, wake: close.wake });
    this.stops.add(stop);
    return stop;
  }
  private async query(relay:string, filter:Filter & {limit:number}):Promise<Event[]> {
    const connection=await this.pool.ensureRelay(relay,{connectionTimeout:6000}).catch(()=>{
      recordRecoveryCheck?.(relay,{outcome:"connect-failed"});
      throw new RecoveryFailure("unavailable","Recovery relay is unavailable.",relay,"connect-failed");
    });
    const started=performance.now();timings.relayReads++;
    try {
      return await this.pool.request(relay,connection,()=>this.readPage(relay,connection,filter));
    }catch(error){
      recordRecoveryCheck?.(relay,{outcome:error instanceof RecoveryFailure?error.issue.reason??"read-failed":"read-failed"});
      throw error;
    }finally{timings.relayReadMs+=performance.now()-started;}
  }
  // Each REQ owns its timer, events and end marker. A CLOSED subscription can
  // still emit a synthetic EOSE while AUTH or its replacement is in flight.
  private readPage(relay:string, connection:RecoveryConnection, filter:Filter & {limit:number}) {
    const budget=pinnedOnion||onionHost(new URL(relay).hostname)?onionRelayRoundTrip:5000;
    // Verifying a full page can take longer than one round trip on a busy
    // device. Only new records buy time, at most one more round trip per page.
    let deadline=performance.now()+budget;
    const stopAt=deadline+(filter.limit>1?budget:0);
    return new Promise<Event[]>((resolve,reject)=>{
      let done=false,subscription:{close(reason?:string):void}|undefined;
      const events=new Map<string,Event>();
      const finish=(error?:Error|typeof authRequired)=>{
        if(done)return;
        done=true;clearTimeout(timer);
        subscription?.close("arket-read-finished");
        if(error)reject(error);else resolve([...events.values()]);
      };
      const timeout=()=>finish(new RecoveryFailure("unavailable","Recovery relay did not finish its readback.",relay,"read-timeout"));
      const arm=(due:number,delay:number):ReturnType<typeof setTimeout>=>setTimeout(()=>{
        const remaining=deadline-performance.now();
        if(deadline>due&&remaining>0)timer=arm(deadline,remaining);
        else timeout();
      },delay);
      let timer=arm(deadline,budget);
      try{
        if(this.closed||connection.connected===false){
          finish(new RecoveryFailure("unavailable","Recovery relay is unavailable.",relay,"disconnected"));
          return;
        }
        const sub=connection.subscribe([{...filter,kinds:[KIND],authors:[this.author]}],{
          eoseTimeout:2*budget+1000,
          onevent:event=>{
            if(done)return;
            const now=performance.now();
            if(now>=deadline)return timeout();
            timings.readbackBytes+=new TextEncoder().encode(JSON.stringify(event)).length;
            const previous=events.get(event.id);
            if(previous){
              if(previous.sig!==event.sig||previous.content!==event.content)
                finish(new Error("Recovery relay returned conflicting bytes for one event ID."));
            }else if(events.size>=filter.limit)finish(new Error("Recovery relay exceeded the read limit."));
            else {
              events.set(event.id,event);
              deadline=Math.min(stopAt,now+budget);
            }
          },
          oneose:()=>{if(performance.now()>=deadline)timeout();else finish();},
          onclose:reason=>{
            subscription=undefined; // CLOSED already released the subscription.
            if(done)return;
            if(authenticationRequired(reason))return finish(authRequired);
            const refused=connection.connected&&reason!=="relay connection closed by us";
            finish(new RecoveryFailure("unavailable",refused?"Recovery relay refused the read.":"Recovery relay disconnected before readback completed.",relay,refused?"read-refused":"disconnected"));
          },
        });
        if(!done)subscription=sub;
        else if(!sub.closed)sub.close("arket-read-finished");
      }catch{finish(new RecoveryFailure("unavailable","Recovery relay is unavailable.",relay,"disconnected"));}
    });
  }
  private async acknowledgeAt(relay: string, event: Event): Promise<void> {
    const started=performance.now();timings.relayPublications++;
    timings.backupBytes+=new TextEncoder().encode(JSON.stringify(event)).length;
    try{
      await this.pool.publish([relay],event)[0];
      recordRecoveryCheck?.(relay,{outcome:"acknowledged",elapsedMs:performance.now()-started});
    }catch(error){
      const timedOut=error instanceof Error&&error.message==="publish timed out";
      recordRecoveryCheck?.(relay,{outcome:timedOut?"write-timeout":"write-failed",elapsedMs:performance.now()-started});
      if(error instanceof RecoveryFailure)throw error;
      const uncertain=timedOut||error instanceof Error&&/^relay connection (closed|failed)$/.test(error.message);
      throw new RecoveryFailure("unavailable","Recovery relay did not acknowledge the saved record.",relay,uncertain?"write-unacked":"write-refused");
    }finally{timings.relayPublishMs+=performance.now()-started;}
  }
  private async missingAt(relay:string,events:Event[],message:string):Promise<Event[]> {
    const missing:Event[]=[];
    for(let offset=0;offset<events.length;offset+=PAGE_SIZE){
      const batch=events.slice(offset,offset+PAGE_SIZE);
      const matches=await this.query(relay,{ids:batch.map(event=>event.id),limit:batch.length});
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
  private publication(relay: string, event: Event, work:RelayWork, aborted?:()=>boolean) {
    this.remember(event); // Own publication echoes are not remote changes.
    const key = `${relay}:${event.id}`;
    const existing = this.publications.get(key);
    if (existing) {
      if(work==="checkpoint"||existing.job.work==="copy")existing.job.work=work;
      this.drain();
      return existing.result;
    }
    const scheduled = this.schedule(relay,() => this.acknowledgeAt(relay, event), work,aborted);
    const result = scheduled.result.finally(() => this.publications.delete(key));
    this.publications.set(key, { job: scheduled.job, result });
    return result;
  }
  private storageParts(event:Event,parts:Event[]) {
    if(event.kind!==KIND||event.pubkey!==this.author)throw new RecoveryFailure("invalid","Expected a backup for this wallet.");
    const ids=partIDs(event),known=new Map(parts.map(part=>[part.id,part]));
    if(ids.length!==parts.length||known.size!==parts.length)throw new RecoveryFailure("incomplete","Recovery storage parts are incomplete.");
    serializeRecoveryEvent(event);
    return ids.map(id=>{
      const part=known.get(id);if(!part)throw new RecoveryFailure("incomplete","Recovery storage parts are incomplete.");
      authenticate(event.pubkey,part,PART_DOMAIN);
      return part;
    });
  }
  private async checkpointBundleAt(relay:string,event:Event,parts:Event[],work:"copy"|"checkpoint",retryUnavailable?:AbortSignal) {
    const events=[event,...parts],copy=`${relay}:${event.id}`;
    let pending=parts,writeManifest=true;
    if(work==="copy"&&this.uncertainCopies.has(copy)){
      const missing=await this.schedule(relay,()=>this.missingAt(relay,events,"Recovery relay returned invalid saved bytes."),"copy").result;
      if(!missing.length){this.uncertainCopies.delete(copy);return;}
      writeManifest=missing[0]===event;
      pending=writeManifest?missing.slice(1):missing;
    }
    // Only this checkpoint can reuse these ACKs. A retry still needs every
    // missing ACK and an exact readback of the entire bundle on this relay.
    const acknowledged=retryUnavailable && new Set<Event>();
    const publish=async(item:Event,stopped?:()=>boolean)=>{
      if(acknowledged?.has(item))return;
      try{await this.publication(relay,item,work,stopped);acknowledged?.add(item);}
      catch(error){
        if(work==="copy"&&!this.closed&&error instanceof RecoveryFailure&&error.issue.reason==="write-unacked"){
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
      await this.schedule(relay,()=>this.verifyAt(relay,events),work,stopped).result;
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
    const result=Promise.allSettled(this.relays.map(relay=>this.checkpointBundleAt(relay,event,parts,"checkpoint",options?.retryUnavailable))).then(results=>{
      options?.retryUnavailable.throwIfAborted();
      for(const result of results)if(result.status==="rejected")throw result.reason;
    }).finally(()=>{this.barriers.delete(key);timings.relayMs+=performance.now()-started;});
    this.barriers.set(key,result);
    return result;
  }
  async replicate(event: Event, retained: string[], parts:Event[]=[], verified:(relay:string)=>Promise<void>=async()=>{}): Promise<string[]> {
    parts=this.storageParts(event,parts);
    const accepted = new Set(retained.filter(relay => this.relays.includes(relay)));
    await Promise.allSettled(this.relays.filter(relay => !accepted.has(relay)).map(async relay => {
      await this.checkpointBundleAt(relay,event,parts,"copy");
      if(this.closed)return;
      await verified(relay);
      accepted.add(relay);
    }));
    return [...accepted];
  }
  private async archive(relay: string): Promise<Map<string, Event>> {
    const events = new Map<string, Event>();
    const references = new Set<string>();
    let until: number | undefined;
    let bytes = 0;
    for (;;) {
      const page = await this.schedule(relay,() => this.query(relay, {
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
          // Authenticate one page at a time. A synchronous pass over the
          // whole archive can starve another replica's pending read deadline.
          const root = authenticate(this.author, event);
          for (const id of partIDs(root)) references.add(id);
          events.set(root.id, root);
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
    const ids=[...references];
    for(let offset=0;offset<ids.length;offset+=PAGE_SIZE){
      const batch=ids.slice(offset,offset+PAGE_SIZE);
      const parts=await this.schedule(relay,()=>this.query(relay,{ids:batch,limit:batch.length})).result;
      for(const part of parts)if(!events.has(part.id)){
        bytes+=new TextEncoder().encode(JSON.stringify(part)).length;
        if(bytes>MAX_ARCHIVE_BYTES)throw new Error("Recovery archive exceeds the local audit budget.");
        events.set(part.id,part);
      }
    }
    return events;
  }
  private async history(
    local: Event[] = [],
    original: string[] = [],
  ) {
    const urls=[...new Set([...this.relays,...original])];
    const results = await Promise.allSettled(
      urls.map(async relay=>{
        try{return await this.archive(relay);}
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
  async readHead(entity:string){
    const {events,results}=await this.history();
    for(const result of results)if(result.status==="rejected")throw result.reason;
    return recoveryHeads(this.#key,events.values()).get(entity);
  }
  // Independent Bitcoin recovery reads authenticated material without repair,
  // spending authority, a coordinator call or an Ark provider. Either replica
  // or locally retained material can suffice; this never certifies completeness.
  async read(local: Event[] = []) {
    const { events } = await this.history(local);
    return recoveryHeads(this.#key,events.values(),"exit");
  }
  async restore(
    local: Event[] = [],
    validate?: (heads: Map<string, RecoveryHead>) => unknown,
    original: string[] = [],
  ): Promise<Map<string, RecoveryHead>> {
    if(original.length)original=validateReplicas(original);
    // Replacement retains at least one readable original source. Candidate
    // connectivity alone cannot establish that an empty archive is complete.
    // Read each distinct location once; unavailable retired services are not
    // mandatory, but all available original records participate in validation.
    const { events, results: settled, urls } = await this.history(local, original);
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
    try{heads=recoveryHeads(this.#key,events.values());}
    catch(error){throw error instanceof RecoveryFailure?error:new RecoveryFailure("invalid");}
    await validate?.(heads);
    for (const event of [...events.values()].sort((a, b) => a.created_at - b.created_at))
      this.remember(event);
    const repairs=await Promise.allSettled(
      this.relays.map(async (relay, index) => {
        // Replacement certifies the selected set: acknowledge every exact
        // record on every selected service, including retained locations.
        // Ordinary unchanged audits still publish nothing.
        const missing = [...events.values()].filter(
          event => original.length || !results[index].has(event.id),
        );
        // Only one background write can run per relay. An audit may wait
        // through cooldown. Outbox work still returns promptly to durable storage.
        let canRecover=!original.length;
        for(const event of missing){
          try{await this.publication(relay,event,"audit");}
          catch(error){
            // A lost OK during routine repair is ambiguous. Exact verification
            // below must still succeed. Replacements always require every OK.
            if(!canRecover||this.closed||!(error instanceof RecoveryFailure)||error.issue.reason!=="write-unacked")throw error;
            canRecover=false;
          }
        }
        if (missing.length || original.length) {
          // Re-read the entire known manifest on this repaired replica. Testing
          // just its heads (or the union of both relays) misses an evicted parent.
          const required = [...events.values()];
          for (let offset = 0; offset < required.length; offset += PAGE_SIZE) {
            const batch = required.slice(offset, offset + PAGE_SIZE);
            const verify=()=>this.schedule(relay,()=>this.verifyAt(relay,batch,"Recovery replica did not retain the complete history.")).result;
            try{await verify();}
            catch(error){
              // Only repeat a read after transport loss, once per repaired
              // store. Keep the queue's cooldown and never replay a write.
              if(!canRecover||this.closed||!(error instanceof RecoveryFailure)||error.issue.reason!=="disconnected")throw error;
              canRecover=false;
              await verify();
            }
          }
        }
      }),
    );
    // Keep ownership of every in-flight repair until it settles. Releasing
    // the borrowed reader earlier can race the outbox or the next audit.
    for(const result of repairs)if(result.status==="rejected")throw result.reason;
    return heads;
  }
}

// Shared connection/session hints for recovery and the fixed service channel.
// Callers own bounded admission/dedup and SQL cursors; this owns reconnect only.
export function relayHints(pool:SimplePool,relays:string[],closed:()=>boolean,
 filter:(state:{since:number})=>Filter,onEvent:(event:Event)=>void,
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
      let catchingUp = true, ended=false;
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
        const previous = retry && acceptedChallenge(connection);
        state.deadline=setTimeout(reconnect,6000);
        state.subscription = connection.subscribe([initial], {
          eoseTimeout: 7000, // Our six-second deadline invalidates synthetic EOSE.
          onevent: event => {
            if (ended||!owned()) return;
            state.attempt=0;state.early=false;retry?.ready(state.relay);
            state.since = Math.max(state.since, Math.min(event.created_at, Math.floor(Date.now() / 1000)) - 30);
            if (catchingUp && ++count === PAGE_SIZE) onGap?.(state.relay); // Larger gaps require explicit audit.
            onEvent(event);
          },
          oneose: () => { if(ended||!owned())return;state.authentication=undefined;clearTimeout(state.deadline);catchingUp = false; state.attempt = 0;state.early=false;retry?.ready(state.relay);onReady?.(state.relay); },
          onclose: reason=>{
            if(ended||!owned())return;
            ended=true;state.subscription=undefined;state.connection=undefined;
            if(authenticationRequired(reason)){
              clearTimeout(state.deadline);
              if(retry){
                if(state.authentication===connection){
                  reconnect();
                  if(connection.connected&&connection["challenge"]===previous)connection.close();
                  return;
                }
                state.authentication=connection;
                void retry.authenticate(state.relay,connection,previous).then(()=>{
                  if(owned())open(state);
                },reconnect);return;
              }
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
          subscription=connection.subscribe([{...filters,ids:["0".repeat(64)],limit:1}],
            {eoseTimeout:7000,oneose:()=>finish(),onevent:()=>finish(),onclose:()=>{subscription=undefined;finish();}});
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
