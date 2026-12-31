import {releaseIdentity,webRelease,webOnionRelays,releaseDescriptor,readServiceMetadata,requireReleaseIdentity,verifyRelayDeployment} from "./release";
import {ARKET_RUMOR_KIND, matchesRumor, rumorTags, type MessageType} from "./arket-rumor";
import {timings} from "./wallet/timings";
import {relayHints,retryDelay,noteServiceRelayActivity} from "./wallet/recovery";
import {finalizeEvent,generateSecretKey,getPublicKey,verifyEvent,type Event} from "nostr-tools/pure";
import {createRumor,createSeal} from "nostr-tools/nip59";
import {encrypt,decrypt,getConversationKey} from "nostr-tools/nip44";
import type {SimplePool} from "nostr-tools/pool";
import {nativeTor} from "./tor-capability";
import {loopbackHost,onionHost,onionWebSocket,parseRelayURL,relayKey} from "./relay-url";
import {sendRelayFrame,WalletRelayPool} from "./relay-route";
import {normalizeURL} from "nostr-tools/utils";
import {sha256} from "@noble/hashes/sha2.js";
import {gzipSync} from "fflate";
import { hex, toBase64, fromBase64, NETWORK, COORDINATOR, TradeValidationError, type Receipt } from "./protocol";
import {diagnosticStage,diagnosticTap} from "./diagnostics/tap";
import {decodeGzipText} from "./gzip";
import {ServiceError} from "./service-error";
export {ServiceError};
import type { components } from "./api.gen";
export type ServiceConnection = components["schemas"]["ServiceConnection"];
type ServiceRequestHeader = components["schemas"]["ServiceRequestHeader"];
export type ServiceRequest = ServiceRequestHeader & {payload:string};
export type ServiceResponse = components["schemas"]["ServiceResponse"];
export type ServiceOperation = ServiceRequest["operation"];

const PART_CHARS = 16000;
const MAX_MESSAGE_CHARS = 12 * 1024 * 1024;
const MAX_EVENT_BYTES = 128 * 1024;
const MAX_HEADER_BYTES = 1024;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;
const MAX_EXPANSION = 32;
// Receivers reject expiries more than 120s ahead of their own clock.
// Leave room for skew when preparing new attempts, without touching saved seals.
const NEW_REQUEST_LIFETIME_SECONDS = 110;
export const replyToken = (id: string, index: number) => digest(`arket.reply.v1:${id}:${index}`);

function wrapServiceSeal(seal: Event, recipient: string, expires: number | undefined, token?: string) {
  const ephemeral = generateSecretKey();
  try {
    const tags = [["p", recipient]];
    if (expires !== undefined) tags.push(["expiration", String(Math.ceil(expires / 300) * 300)]);
    if (token) tags.push(["X", token]);
    return finalizeEvent({
      kind: 1059, tags, created_at: Math.floor(Date.now()/1000 - Math.random()*172800),
      content: encrypt(JSON.stringify(seal), getConversationKey(ephemeral, recipient)),
    }, ephemeral);
  } finally { ephemeral.fill(0); }
}

export const digest = (value: string) => hex(sha256(new TextEncoder().encode(value)));
export const serviceRequestDigest = (
  request: ServiceRequest,
  sessionBinding = digest(request.session ?? ""),
) =>
  digest(
    JSON.stringify([
      request.protocol,
      request.network,
      request.service,
      request.id,
      request.operation,
      request.digest,
      request.reply,
      request.expires,
      sessionBinding,
    ]),
  );
export const channelSessionBytes = (nonce: string, actor: string, channel: string) =>
  new TextEncoder().encode(
    JSON.stringify([
      "arket.session-channel.v1",
      NETWORK,
      COORDINATOR,
      nonce,
      actor,
      channel,
    ]),
  );

type Part = { g: string; i: number; n: number; t: string; e: number; r?: string };

function* serviceSeals(
  data: Uint8Array,
  secret: Uint8Array,
  recipient: string,
  expires: number,
  type: MessageType,
  reply?: string,
): Generator<Event> {
  const text = toBase64(data);
  if (text.length > MAX_MESSAGE_CHARS)
    throw new TradeValidationError("This service request exceeds the supported size.");
  const g = digest(text);
  const n = Math.ceil(text.length / PART_CHARS);
  for (let i = 0; i < n; i++) {
    const part: Part = {
      g,
      i,
      n,
      t: text.slice(i * PART_CHARS, (i + 1) * PART_CHARS),
      e: expires,
      r: reply,
    };
    const rumor = createRumor({ kind: ARKET_RUMOR_KIND, tags: rumorTags(type), content: JSON.stringify(part) }, secret);
    yield createSeal(rumor, secret, recipient);
  }
}

export function wrapServiceReply(
  value: ServiceResponse,
  secret: Uint8Array,
  recipient: string,
  expires = Math.floor(Date.now()/1000) + 120,
): Event[] {
  const data = new TextEncoder().encode(JSON.stringify(value));
  const reply = value.operation === "hint" ? undefined : value.id;
  return Array.from(serviceSeals(data, secret, recipient, expires, reply ? "reply" : "hint", reply), (seal, index) =>
    wrapServiceSeal(seal, recipient, expires, reply ? replyToken(reply, index) : undefined),
  );
}

function financialInput(operation: ServiceOperation, input: unknown) {
  switch (operation) {
    case "execute":
      return (input as components["schemas"]["WriterExecution"])?.authorization?.command?.action === "dispatch";
    case "take": {
      const take = input as components["schemas"]["TakeRequest"];
      return (take?.phase === "prepare" || take?.phase === "return") && take.signed?.command?.action === "match";
    }
    case "command":
      return ["funding", "publish", "activate_sale", "pair_bond", "payout", "release"].includes(
        (input as components["schemas"]["SignedTradeCommand"])?.command?.action,
      );
    default:
      return false;
  }
}

// The saved attempt exposes neither the sealed author nor the session. Its
// channel key is memory-only; a different channel reconciles the command first.
export function sealServiceRequest(
  fields: Omit<ServiceRequestHeader, "digest">,
  input: unknown,
  secret: Uint8Array,
) {
  const encoder = new TextEncoder();
  const payload = JSON.stringify(input);
  let body = encoder.encode(payload);
  if (!body.length || body.length > MAX_INPUT_BYTES)
    throw new TradeValidationError("This service request exceeds the supported size.");
  const header = {...fields, digest: hex(sha256(body))};
  const line = encoder.encode(JSON.stringify(header) + "\n");
  if (line.length > MAX_HEADER_BYTES + 1)
    throw new TradeValidationError("This service request exceeds the supported size.");
  // Only the exact input enters gzip. The session and reply key stay in
  // the separately delimited header, inside the same authenticated group.
  if (body.length >= 4096 && financialInput(header.operation, input)) {
    const packed = gzipSync(body, {mtime:0});
    if (packed.length < body.length && body.length <= packed.length * MAX_EXPANSION)
      body = packed;
  }
  const data = new Uint8Array(line.length + body.length);
  data.set(line);
  data.set(body, line.length);
  const key = getConversationKey(secret, getPublicKey(secret));
  const seals = Array.from(serviceSeals(data, secret, header.service, header.expires, "request"), (seal) =>
    encrypt(JSON.stringify(seal), key),
  );
  return {request: {...header, payload}, seals};
}

export function* serviceAttemptEvents(
  attempt: ServiceAttempt,
  secret: Uint8Array,
  expiration = false,
): Generator<Event> {
  const key = getConversationKey(secret, getPublicKey(secret));
  for (const cipher of attempt.seals) {
    const started = performance.now();
    let seal: Event;
    try {
      seal = JSON.parse(decrypt(cipher, key)) as Event;
      if (seal.kind !== 13 || seal.pubkey !== attempt.request.reply || !verifyEvent({ ...seal }))
        throw new Error("Invalid seal.");
    } catch {
      throw new ServiceError(
        400,
        "saved_attempt",
        "The saved service attempt could not be opened. Reconcile the original command.",
      );
    }
    const event = wrapServiceSeal(seal, attempt.route.service, expiration ? attempt.request.expires : undefined);
    const elapsed=performance.now()-started;timings.serviceWrapMs+=elapsed;
    if(elapsed>=50)diagnosticStage("service.wrap",started,{bytes:event.content.length});
    yield event;
  }
}

export function openService(
  event: Event,
  secret: Uint8Array,
  author?: string,
): { author: string; part: Part; type: MessageType } | undefined {
  if (
    new TextEncoder().encode(JSON.stringify(event)).length > MAX_EVENT_BYTES ||
    event.kind !== 1059 ||
    !verifyEvent({ ...event })
  )
    return;
  const p = event.tags.filter((tag) => tag[0] === "p");
  if (p.length !== 1 || p[0]!.length !== 2 || p[0]![1] !== getPublicKey(secret)) return;
  try {
    const seal: Event = JSON.parse(
      decrypt(event.content, getConversationKey(secret, event.pubkey)),
    );
    if (
      seal.kind !== 13 ||
      seal.tags.length ||
      (author && seal.pubkey !== author) ||
      !verifyEvent({ ...seal })
    )
      return;
    const rumor = JSON.parse(decrypt(seal.content, getConversationKey(secret, seal.pubkey)));

    const part: Part = JSON.parse(rumor.content);
    const now = Math.floor(Date.now() / 1000);
    const maxParts = Math.ceil(MAX_MESSAGE_CHARS / PART_CHARS);
    if (
      !/^[0-9a-f]{64}$/.test(part.g) ||
      !Number.isSafeInteger(part.n) ||
      part.n < 1 ||
      part.n > maxParts ||
      !Number.isSafeInteger(part.i) ||
      part.i < 0 ||
      part.i >= part.n ||
      typeof part.t !== "string" ||
      !part.t.length ||
      part.t.length > PART_CHARS ||
      (part.i < part.n - 1 && part.t.length !== PART_CHARS) ||
      !Number.isSafeInteger(part.e) ||
      part.e < now ||
      part.e > now + 120 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(part.t)
    )
      return;
    const type = rumor.tags?.[0]?.[1] === "arket.v1/hint" ? "hint" : part.r ? "reply" : "request";
    if (!matchesRumor(rumor, seal.pubkey, type)) return;
    const positions = event.tags.filter(tag => tag[0] === "X");
    if (part.r ? positions.length !== 1 || positions[0]![1] !== replyToken(part.r, part.i) : positions.length !== 0) return;
    return { author: seal.pubkey, part, type };
  } catch {
    return;
  }
}

function verifiedMessage(text:string,group:string){
  if (text.length > MAX_MESSAGE_CHARS || digest(text) !== group)
    throw new Error("Service response failed verification.");
  return fromBase64(text);
}

export class ServiceBackpressure extends Error {}
export class ServiceAssembly {
  private groups = new Map<string, { parts: Map<number, string>; n: number; e: number; r?: string }>();
  private reserved = 0;
  constructor(private bound = 64 * 1024 * 1024) {}
  prune(abandoned?: string) {
    const before = this.groups.size;
    if (!before) return false;
    const now = Math.floor(Date.now() / 1000);
    for (const [id, g] of this.groups)
      if (g.e < now || (abandoned !== undefined && g.r === abandoned)) {
        this.reserved -= g.n * PART_CHARS;
        this.groups.delete(id);
      }
    return this.groups.size < before;
  }
  protected assemble(author: string, p: Part) {
    this.prune();
    const id = author + p.g;
    let g = this.groups.get(id);
    // Hints and complete replies never occupy the multipart queue.
    if (!g && p.n === 1) return verifiedMessage(p.t, p.g);
    if (!g) {
      if (this.groups.size >= 64 || this.reserved + p.n * PART_CHARS > this.bound)
        throw new ServiceBackpressure("Service buffer busy. Retry the saved request.");
      g = { parts: new Map(), n: p.n, e: p.e, r: p.r };
      this.groups.set(id, g);
      this.reserved += p.n * PART_CHARS;
    }
    if (g.n !== p.n || g.e !== p.e || g.r !== p.r || (g.parts.has(p.i) && g.parts.get(p.i) !== p.t))
      throw new Error("Conflicting service response.");
    g.parts.set(p.i, p.t);
    if (g.parts.size !== g.n) return;
    const text = Array.from({ length: g.n }, (_, i) => g.parts.get(i)!).join("");
    this.groups.delete(id);
    this.reserved -= g.n * PART_CHARS;
    return verifiedMessage(text, p.g);
  }
  add(author: string, p: Part): unknown {
    const data=this.assemble(author,p);
    if(!data)return;
    // The gzip magic cannot prefix a JSON document. Hints stay uncompressed.
    return JSON.parse(p.r&&data[0]===0x1f&&data[1]===0x8b
      ?decodeGzipText(data,MAX_MESSAGE_CHARS*3/4)
      :new TextDecoder("utf-8",{fatal:true}).decode(data));
  }
  missing(author: string, reply: string) {
    this.prune();
    for (const [id, g] of this.groups)
      if (id.startsWith(author) && g.r === reply)
        return Array.from({ length: g.n }, (_, i) => i).filter((i) => !g.parts.has(i));
    return [];
  }
  clear() {
    this.groups.clear();
    this.reserved = 0;
  }
}
type ChangePage = {events:{seq:string;change:import("./protocol").Change}[];cursor:string;more:boolean};
const sequence = (value:string)=>typeof value==="string" && /^(0|[1-9][0-9]{0,17})$/.test(value);

// Check the whole page before publishing a single change. A complete page
// may skip invisible events. An unfinished one must make visible progress.
function validPage(page:ChangePage,after:string){
  if(!page || !Array.isArray(page.events) || page.events.length>100 || typeof page.more!=="boolean" ||
     !sequence(page.cursor) || !sequence(after))return false;
  let position=BigInt(after);
  const end=BigInt(page.cursor);
  if(end<position)return false;
  for(const event of page.events){
    if(!event?.change || !sequence(event.seq))return false;
    const next=BigInt(event.seq);
    if(next<=position || next>end)return false;
    position=next;
  }
  return !page.more || (page.events.length>0 && position===end);
}

type ServiceRelay=Awaited<ReturnType<SimplePool["ensureRelay"]>>;
type ServiceRoute={connection?:ServiceRelay;frames:number;gap:boolean;ready?:boolean;slowUntil?:number};
export type ServiceAttempt={request:ServiceRequest;seals:string[];route:ServiceConnection;sessionBinding?:string;retry?:true};
type RequestProbe={t0:number;op:string;retry:boolean;firstWriteAt?:number;firstChunkAt?:number;lastChunkAt?:number;reqBytes:number;replyBytes:number;frames:number;chunks:number;deferred:number;verifyMs:number;routes:number;writeFailures:number};
// One connection and request owner per unlocked worker (or memory-only operator).
// Its pool may be shared with background replicas; results require pinned seals.
export class CoordinatorChannel{
 readonly secret=generateSecretKey();readonly publicKey=getPublicKey(this.secret);
 private hints=new Map<()=>void,()=>void>();
 private pending=new Map<string,{request:ServiceRequest;binding:string;resolve:(r:ServiceResponse)=>void;reject:(e:Error)=>void;abort:AbortController;deferred?:boolean;reading?:boolean;again?:boolean;publish:()=>void;probe?:RequestProbe}>();
 private routes=new Map<string,ServiceRoute>();
 // Time since each route lost or sought its connection, for the recorder only.
 private routeSince=new Map<string,number>();
 private reported=new WeakSet<RequestProbe>();
 // One in-memory record per service attempt: phases and sizes, never content.
 // It reaches the opt-in recorder and is dropped when nothing is recording.
 private finish(probe:RequestProbe|undefined,outcome:string,status?:number){
  if(!probe||this.reported.has(probe))return;this.reported.add(probe);
  diagnosticStage("service.request",probe.t0,{op:probe.op,outcome,...(status===undefined?{}:{status}),
    ...(probe.firstWriteAt===undefined?{}:{publishMs:probe.firstWriteAt-probe.t0}),
    ...(probe.firstChunkAt===undefined?{}:{firstChunkMs:probe.firstChunkAt-probe.t0,lastChunkMs:probe.lastChunkAt!-probe.t0}),
    verifyMs:probe.verifyMs,reqBytes:probe.reqBytes,replyBytes:probe.replyBytes,frames:probe.frames,chunks:probe.chunks,routes:probe.routes,deferred:probe.deferred,retry:probe.retry?1:0,writeFailures:probe.writeFailures});
 }
 private writeBytes=0;
 private pendingBytes=0;
 private routeHeadStart=4000;
 private assembly=new ServiceAssembly();private stop?:ReturnType<typeof relayHints>;private closed=false;session?:string;
 constructor(readonly connection:ServiceConnection,readonly pool:SimplePool=new WalletRelayPool(),private readonly ownsPool=true,torRoute?:(ready:boolean)=>void){
  if(releaseIdentity)requireReleaseIdentity(connection,releaseIdentity);
  if(connection.network!==NETWORK||connection.coordinator!==COORDINATOR||!/^[0-9a-f]{64}$/.test(connection.service)||connection.relays.length<1||connection.relays.length>3)throw new Error("Invalid service connection.");
  for(const url of connection.relays){
    verifyRelayDeployment(new URL(url));
    this.routes.set(url,{frames:0,gap:true});this.routeSince.set(url,performance.now());
  }
  const wake=(url:string)=>{const route=this.routes.get(url)!;if(!route.ready)diagnosticStage("relay.ready",this.routeSince.get(url)??performance.now(),{route:this.connection.relays.indexOf(url)});route.ready=true;torRoute?.(true);for(const id of this.pending.keys())this.readReply(id);if(route.gap)for(const hint of this.hints.keys())hint();};
  // Each pending request owns indexed reply recovery. Replaying all wrappers
  // at connection startup can fill the socket before that read gets its turn.
  this.stop=relayHints(pool,connection.relays,()=>this.closed,()=>({kinds:[1059],"#p":[this.publicKey],limit:0}),event=>this.receive(event),undefined,url=>{
   const route=this.routes.get(url)!;route.connection=undefined;if(route.ready)route.gap=true;route.ready=false;
   if(![...this.routes.values()].some(route=>route.ready))torRoute?.(false);
   this.routeSince.set(url,performance.now());diagnosticStage("relay.lost",performance.now(),{route:this.connection.relays.indexOf(url)});
   for(const pending of this.pending.values())pending.publish();
  },wake,(url,relay)=>{
   this.routes.get(url)!.connection=relay;
   for(const pending of this.pending.values())pending.publish();
  },undefined,torRoute?30000:undefined);
 }
 private identity?:{actor:string;sign:(nonce:string)=>string;guard:()=>void};
 private authentication?:Promise<ServiceResponse>;
 private sessionReceipt?:ServiceResponse;
 private grants?:Map<string,{token:string|undefined;work:Promise<void>;sign:(nonce:string)=>string;guard:()=>void}>;
 private grantChallenge?:{actor:string;token:string;started:number;work:Promise<{nonce:string}>};
 bindSession(actor:string,sign:(nonce:string)=>string,guard:()=>void){
  if(this.identity&&this.identity.actor!==actor)throw new Error("Service account changed.");
  guard();this.identity={actor,sign,guard};
 }
 invalidateSession(){this.session=undefined;this.sessionReceipt=undefined;}
 authenticateSession():Promise<ServiceResponse>{
  const identity=this.identity;
  if(!identity)throw new Error("Service session is not bound to this wallet.");
  if(this.closed)throw new Error("Service session closed.");identity.guard();
  if(this.session&&this.sessionReceipt)return Promise.resolve(this.sessionReceipt);
  if(this.authentication)return this.authentication;
  const work=(async()=>{
   const challenge=await this.call<{nonce:string;network:string;coordinator:string}>("challenge");identity.guard();
   if(challenge.network!==NETWORK||challenge.coordinator!==COORDINATOR)throw new Error("Unexpected platform.");
   const response=await this.once("authenticate",{nonce:challenge.nonce,public_key:identity.actor,signature:identity.sign(challenge.nonce)});identity.guard();
   if(response.status!==200)throw new ServiceError(response.status,"session_required","Reconnect to renew trade access.");
   const result=JSON.parse(response.payload);if(typeof result.token!=="string"||!result.session)throw new Error("Invalid service session.");
   this.session=result.token;this.sessionReceipt={...response,payload:JSON.stringify(result.session)};
   return this.sessionReceipt;
  })().finally(()=>{if(this.authentication===work)this.authentication=undefined;});
  this.authentication=work;return work;
 }
 // Warm a single empty challenge on an existing session. The actor is a
 // local cache key only. Granting access still requires a separate signature.
 prepareGrant(actor:string){
  const token=this.session;
  if(!token||this.grantChallenge||this.grants?.get(actor)?.token===token)return;
  this.identity?.guard();
  const abort=new AbortController();
  const ready=this.grantChallenge={actor,token,started:Date.now(),work:this.call<{nonce:string}>("challenge",{},abort.signal)};
  // A failed prefetch must not poison a later grant. Once consumed, the
  // signing path owns the original promise and still reports any failure.
  void ready.work.catch(()=>{if(this.grantChallenge===ready)this.grantChallenge=undefined;});
  return ()=>{if(this.grantChallenge===ready){this.grantChallenge=undefined;abort.abort();}};
 }
 async grant(actor:string,sign:(nonce:string)=>string,guard:()=>void=()=>{},
             attach?:(proof:components["schemas"]["SessionProof"])=>Promise<void>){
  for(let retry=0;retry<2;retry++){
   guard();this.identity?.guard();if(this.identity)await this.authenticateSession();guard();
   const token=this.session,map=this.grants??=new Map();let entry=map.get(actor);
   if(!entry||entry.token!==token){
    const work=(async()=>{
     const ready=this.grantChallenge?.actor===actor?this.grantChallenge:undefined;
     if(ready)this.grantChallenge=undefined;
     // Single use. Leave room within the coordinator's two-minute expiry
     // for a slow authorization, including after an app suspension.
     const age=ready?Date.now()-ready.started:-1;
     const challenge=await (ready&&ready.token===token&&age>=0&&age<90_000?ready.work:this.call<{nonce:string}>("challenge"));
     guard();this.identity?.guard();
     if(this.session!==token)throw new ServiceError(409,"session_changed","Service session changed.");
     const proof={nonce:challenge.nonce,public_key:actor,signature:sign(challenge.nonce)};
     // Only the creator of this grant can attach it to a preparation. Other
     // readers share its confirmation. A token replacement must never replay
     // a preparation that already received a reply.
     if(attach&&!retry)await attach(proof);
     else await this.call("authorize",proof);
     guard();this.identity?.guard();
     if(this.session!==token)throw new ServiceError(409,"session_changed","Service session changed.");
    })();
    entry={token,work,sign,guard};map.set(actor,entry);
   }
   try{await entry.work;guard();if(this.session===token)return;}
   catch(error){if(map.get(actor)===entry)map.delete(actor);if(!(error instanceof ServiceError)||error.code!=="session_changed"&&error.status!==401)throw error;
    if(error.status===401&&this.identity&&this.session===token)this.invalidateSession();if(retry)throw error;
   }
  }
  throw new TradeValidationError("Service session changed. Retry this saved action.");
 }
 // Observation may repeat after an actual token replacement. Business effects
 // retain their signed-command/receipt owner and never use this read retry.
 async read(operation:"trade"|"snapshot"|"chat"|"case_chat",payload:unknown,authorize:()=>Promise<unknown>,guard:()=>void=()=>{}){
  for(let retry=0;retry<2;retry++){
   guard();if(this.identity)await this.authenticateSession();await authorize();guard();this.identity?.guard();const token=this.session;
   const response=await this.once(operation,payload,undefined,guard);guard();this.identity?.guard();
   if(this.session===token&&response.status!==401)return response;
   if(retry){if(this.session!==token)throw new Error("Service session changed. Retry the read.");return response;}
   if(response.status===401&&this.session===token&&this.identity)this.invalidateSession();
   if(operation==="snapshot")for(const [actor,entry]of this.grants??[])await this.grant(actor,entry.sign,this.identity?.guard??entry.guard);
  }
  throw new Error("Service session changed. Retry the read.");
 }
 resume(){if(this.closed)return;this.stop?.resume();for(const hint of this.hints.keys())hint();if(this.pending.size)this.stop?.check();}
 // Foreground return: restart relay backoff, redial waiting routes now and
 // probe every idle socket so a connection lost while suspended is replaced.
 wake(){if(this.closed)return;this.stop?.wake();for(const hint of this.hints.keys())hint();if(this.pending.size)this.stop?.check();}
 private receive(event:Event){
  if(this.closed || (!this.pending.size && event.tags.some(tag=>tag[0]==="X")))return;
  const started=performance.now();
  const opened=openService(event,this.secret,this.connection.service);
  const verifiedAt=performance.now(),verifyMs=verifiedAt-started;
  timings.serviceVerifyMs+=verifyMs;
  // A slow device shows up here before any network wait: unwrap and seal checks.
  if(verifyMs>=50)diagnosticStage("service.verify",started,{kind:opened?"accepted":"other",bytes:event.content.length});
  if(!opened || opened.type==="request")return;
  const replyID=opened.part.r;
  if(replyID&&!this.pending.has(replyID)||!replyID&&opened.part.n!==1)return;
  const probe=replyID?this.pending.get(replyID)?.probe:undefined;
  if(probe){probe.verifyMs+=verifyMs;probe.firstChunkAt??=verifiedAt;probe.lastChunkAt=verifiedAt;probe.replyBytes+=event.content.length;probe.chunks++;}
  let value:ServiceResponse|undefined;
  try{value=this.assembly.add(opened.author,opened.part) as ServiceResponse|undefined;}catch(error){if(error instanceof ServiceBackpressure&&replyID){const pending=this.pending.get(replyID);if(pending){pending.deferred=true;if(pending.probe)pending.probe.deferred++;}}return;}
  if(!value)return;
  this.resumeDeferred();
  if(value.protocol!=="arket.service.v1"||value.network!==NETWORK||value.service!==this.connection.service)return;
  if((value.operation==="hint")!==(opened.type==="hint")||typeof value.status!=="number")return;
  if(value.operation==="hint"){for(const hint of this.hints.keys())hint();return;}
  const pending=this.pending.get(value.id);if(!pending||value.digest!==pending.binding||value.operation!==pending.request.operation)return;
  pending.resolve(value);
 }
 private resumeDeferred(){
  for(const [id,pending]of this.pending)if(pending.deferred){pending.deferred=false;this.readReply(id);}
 }
 private readReply(id:string){
  const pending=this.pending.get(id);if(!pending||this.closed)return;if(pending.reading){pending.again=true;return;}pending.reading=true;
  const started=performance.now();let events=0;
  const owned=()=>!this.closed&&this.pending.get(id)===pending&&!pending.abort.signal.aborted;
  void Promise.all(this.connection.relays.map(async url=>{
   const relay=this.routes.get(url)?.connection;if(!relay?.connected||!owned())return;
   const read=async(filters:Parameters<ServiceRelay["subscribe"]>[0],limit:number)=>await new Promise<void>(resolve=>{
    timings.serviceReplyReads++;
    let sub:{close:()=>void}|undefined,count=0,finished=false;
    const finish=()=>{if(finished)return;finished=true;pending.abort.signal.removeEventListener("abort",finish);sub?.close();resolve();};
    pending.abort.signal.addEventListener("abort",finish,{once:true});
    try{sub=relay.subscribe(filters,{eoseTimeout:6000,oneose:finish,onclose:finish,onevent:event=>{if(owned()&&++count<=limit){timings.serviceReplyEvents++;events++;this.receive(event);}else finish();}});if(!owned())finish();}
    catch{finish();}
   });
   const partial=this.assembly.missing(this.connection.service,id);
   if(!partial.length)await read([{kinds:[1059],"#p":[this.publicKey],"#X":[replyToken(id,0)],limit:1}],1);
   // Fresh wrappers may fill a page with the same logical chunks. Query only
   // missing positions: one result per indexed position, in bounded batches.
   const missing=partial.length?partial:this.assembly.missing(this.connection.service,id);
   for(let i=0;i<missing.length&&owned();i+=32){
    const positions=missing.slice(i,i+32);
    await read(positions.map(index=>({kinds:[1059],"#p":[this.publicKey],"#X":[replyToken(id,index)],limit:1})),positions.length);
   }
  })).catch(()=>{}).finally(()=>{pending.reading=false;diagnosticStage("service.replyRead",started,{op:pending.request.operation,events});if(pending.again&&owned()){pending.again=false;this.readReply(id);}});
 }
 prepare(operation:ServiceOperation,payload:unknown):ServiceAttempt{
  const started=performance.now();
  const {request,seals}=sealServiceRequest({
   protocol:"arket.service.v1",network:NETWORK,service:this.connection.service,id:crypto.randomUUID(),operation,
   reply:this.publicKey,expires:Math.floor(Date.now()/1000)+NEW_REQUEST_LIFETIME_SECONDS,session:this.session,
  },payload,this.secret);
  diagnosticStage("service.prepare",started,{op:operation,chunks:seals.length});
  return {request,seals,route:this.connection};
 }
 // Retain only the current frame if a library write outlives its caller.
 // Whole attempts belong to pending requests; a blocked route has its own cap.
 private async writeFrame(route:ServiceRoute,relay:ServiceRelay,encoded:string,signal:AbortSignal){
  const bytes=new TextEncoder().encode(encoded).length;
  if(bytes>MAX_EVENT_BYTES+16)throw new Error("This service frame exceeds the supported size.");
  if(route.frames>=16||this.writeBytes+bytes>64*1024*1024)throw new ServiceBackpressure("Service route busy.");
  route.frames++;this.writeBytes+=bytes;
  const started=performance.now();
  let submitted:Promise<void>;
  try{signal.throwIfAborted();submitted=sendRelayFrame(relay,encoded,signal);}catch(error){submitted=Promise.reject(error);}
  const write=submitted.finally(()=>{
   timings.serviceWriteMs+=performance.now()-started;
   route.frames--;this.writeBytes-=bytes;
   if(!this.closed)for(const pending of this.pending.values())pending.publish();
  });
  let abort!:()=>void;
  const stopped=new Promise<never>((_,reject)=>{abort=()=>reject(signal.reason);signal.addEventListener("abort",abort,{once:true});if(signal.aborted)abort();});
  try{await Promise.race([write,stopped]);}finally{signal.removeEventListener("abort",abort);}
 }
 async send(attempt:ServiceAttempt,lifetime?:AbortSignal,beforeSend?:()=>void):Promise<ServiceResponse>{
  // Requests above the coordinator's stored catch-up page need time to replay
  // and verify hundreds of wrappers before the coordinator can send a reply.
  const remaining=Math.max(0,attempt.request.expires*1000-Date.now());
  const deadline=AbortSignal.timeout(Math.min(remaining,attempt.seals.length>512?45000:20000));
  const signal=lifetime?AbortSignal.any([lifetime,deadline]):deadline;
  if(this.closed||attempt.request.reply!==this.publicKey||attempt.route.service!==this.connection.service||attempt.request.expires<=Date.now()/1000||attempt.sessionBinding!==undefined&&attempt.sessionBinding!==digest(this.session??""))throw new TradeValidationError("Service session changed. Resume the original command.");
  if(this.pending.has(attempt.request.id))throw new ServiceError(409,"channel_busy","This exact request is already awaiting its reply.");
  const pendingBytes=attempt.seals.reduce((sum,seal)=>sum+Math.ceil(seal.length*4/3)+1024,0);
  if(this.pending.size>=16||this.pendingBytes+pendingBytes>64*1024*1024)throw new TradeValidationError("Service is busy. Retry shortly.");
  const started=performance.now();
  const probe:RequestProbe|undefined=diagnosticTap.stage?{t0:started,op:attempt.request.operation,retry:attempt.retry===true,reqBytes:0,replyBytes:0,frames:0,chunks:0,deferred:0,verifyMs:0,routes:0,writeFailures:0}:undefined;
  this.pendingBytes+=pendingBytes;
  const abortPublication=new AbortController(),published=new Map<string,ServiceRelay>();
  const publicationSignal=AbortSignal.any([signal,abortPublication.signal]);
  let resolve!:(reply:ServiceResponse)=>void,reject!:(error:Error)=>void;
  const response=new Promise<ServiceResponse>((yes,no)=>{resolve=yes;reject=no;});
  const owned=()=>!this.closed&&!publicationSignal.aborted&&this.pending.get(attempt.request.id)?.abort===abortPublication;
  const {operation,id}=attempt.request;
  const retry=attempt.retry;attempt.retry=true;
  const freshAction=!retry&&(operation==="command"||operation==="take"||operation==="writer"||operation==="execute");
  // Avoid queueing multiple copies of a large signed request on the same
  // uplink. All routes still receive replies. A fresh wrapper on another
  // route carries the identical sealed attempt, with the same send guard.
  const largeAction=freshAction&&pendingBytes>=8*1024&&attempt.route.relays.length>1;
  let lead=largeAction
   ?attempt.route.relays.map(url=>this.routes.get(url)).find(r=>r?.ready&&r.connection?.connected&&!r.frames&&(r.slowUntil??0)<=started)
   :undefined;
  const releaseLead=()=>{
   if(!lead||!owned())return;
   lead.slowUntil=performance.now()+30000;
   lead=undefined;
   publish();
  };
  const publish=()=>{
   if(!owned())return;
   if(lead&&!lead.connection?.connected){releaseLead();return;}
   let connected=0;
   for(const url of attempt.route.relays){
    const route=this.routes.get(url),relay=route?.connection;
    if(!route||!relay?.connected||(lead&&route!==lead))continue;
    connected++;
    if(route.frames>=16||published.get(url)===relay)continue;
    published.set(url,relay);
    void(async()=>{
     let index=0;
     for(const event of serviceAttemptEvents(attempt,this.secret,this.connection.expirationRelays?.some(route=>normalizeURL(route)===normalizeURL(url)))){
      if(!owned()||route.connection!==relay||!relay.connected)return;
      try{beforeSend?.();}catch(error){this.finish(probe,"aborted");reject(error instanceof Error?error:new Error("Service request interrupted."));abortPublication.abort();return;}
      const frame=JSON.stringify(["EVENT",event]);
      if(probe){probe.firstWriteAt??=performance.now();probe.frames++;probe.reqBytes+=frame.length;}
      await this.writeFrame(route,relay,frame,publicationSignal);
      if(++index%4===0)await new Promise<void>(resolve=>setTimeout(resolve,0));
     }
    })().catch(error=>{
     if(probe&&!publicationSignal.aborted)probe.writeFailures++;
     if(error instanceof ServiceError){reject(error);abortPublication.abort();}
     else if(route===lead)releaseLead();
    });
   }
   if(probe)probe.routes=connected;
  };
  this.pending.set(attempt.request.id,{request:attempt.request,binding:serviceRequestDigest(attempt.request,attempt.sessionBinding),resolve,reject,abort:abortPublication,publish,probe});
  noteServiceRelayActivity(attempt.route.relays,operation==="execute"?"execute":"request");
  const abort=()=>{this.finish(probe,deadline.aborted?"deadline":"aborted");if(deadline.aborted)this.stop?.check();reject(signal.reason instanceof Error?signal.reason:new Error("Service request interrupted."));};
  signal.addEventListener("abort",abort,{once:true});if(signal.aborted)abort();
  // A relay can store the coordinator's reply but miss its live delivery.
  // Read its indexed wrapper independently of outbound route selection.
  const catchUp=freshAction?setTimeout(()=>{
   if(owned()&&!this.pending.get(id)?.reading)this.readReply(id);
  },4000):undefined;
  const fallback=lead?setTimeout(releaseLead,this.routeHeadStart):undefined;
  // Native relays acknowledge stored duplicate requests without broadcasting
  // them again. A resumed attempt needs its retained reply, not another effect.
  try{
   if(retry)this.readReply(id);
   publish();
   const result=await response;
   // The last upload may have used a different link. The verified persona
   // grant samples this one before the draft, as the claim does for funding.
   if(largeAction||operation==="authorize"&&attempt.route.relays.length>1)
    this.routeHeadStart=Math.min(6000,Math.max(2500,4*(performance.now()-started)));
   this.finish(probe,result.status>=400?"refused":"ok",result.status);
   if(result.status===401&&attempt.request.session===this.session)this.invalidateSession();
   return result;
  }
  finally{clearTimeout(fallback);clearTimeout(catchUp);this.finish(probe,"ended");signal.removeEventListener("abort",abort);abortPublication.abort();this.pending.delete(id);this.pendingBytes-=pendingBytes;if(!this.pending.size)noteServiceRelayActivity(attempt.route.relays,"idle");}
 }
 // A request can outlive a single transmission. Keep its partial reply until
 // the last local retry finishes, including when a guard stops the next send.
 // Durable commands use sendSaved instead, since they can resume after return.
 async withAttempt(operation:ServiceOperation,payload:unknown,use:(
   send:(signal?:AbortSignal,beforeSend?:()=>void)=>Promise<ServiceResponse>,
   snapshot:()=>SavedServiceAttempt,
 )=>Promise<ServiceResponse>){
  const attempt=this.prepare(operation,payload);
  try{return await use((signal,guard)=>this.send(attempt,signal,guard),()=>savedServiceAttempt(attempt));}
  finally{if(this.assembly.prune(attempt.request.id))this.resumeDeferred();}
 }
 // Return the raw reply for callers that interpret status or verify receipts.
 once(operation:ServiceOperation,payload:unknown,signal?:AbortSignal,beforeSend?:()=>void){
  return this.withAttempt(operation,payload,send=>send(signal,beforeSend));
 }
 async call<T>(operation:ServiceOperation,payload:unknown={},signal?:AbortSignal):Promise<T>{
  return this.unpack<T>(await this.once(operation,payload,signal));
 }
 private unpack<T>(response:ServiceResponse):T{
  let result;try{result=JSON.parse(response.payload);}catch{throw new TradeValidationError("The authenticated service reply was unreadable. Saved work is retained.");}
  if(response.status>=400)throw new ServiceError(response.status,result.code??"unavailable",result.message??"The trade service could not complete this request.");
  return (response.status===204?undefined:result) as T;
 }
 observedThrough?:string;
 observe(after:string,onChange:(change:import("./protocol").Change)=>void,onState:(error?:Error)=>void,idle=()=>false,
   retainMatch?:(receipt:Receipt)=>Promise<boolean>){
  this.observedThrough=after;
  let stopped=false,cursor=after,running=false,again=false,attempt=0;
  let retry:ReturnType<typeof setTimeout>|undefined;
  const abort=new AbortController();
  const owned=()=>!stopped&&!this.closed;
  const refresh=async()=>{
   // A hidden installed wallet with no open commitments can defer public
   // listing hints. Keep the authenticated cursor for one replay on wake.
   if(!owned()||idle())return;
   clearTimeout(retry);
   if(running){again=true;return;}
   running=true;
   let passAt=performance.now();
   try{
    do{
     again=false;passAt=performance.now();
     // A cursor read covers every route's earlier gap. Reconnect EOSE is
     // only a hint; it need not repeat a read already admitted elsewhere.
     for(const route of this.routes.values())route.gap=false;
     timings.serviceCursorReads++;
     const callAt=performance.now();
     const response=await this.once("changes",{after:cursor},abort.signal);
     const page=this.unpack<ChangePage>(response);
     if(!owned())return;
     if(!validPage(page,cursor))throw new ServiceError(400,"invalid_cursor","Invalid market cursor.");
     diagnosticStage("service.cursor",callAt,{events:page.events.length,more:page.more?1:0});
     for(const event of page.events){
      const {detail,update}=event.change;
      if(detail){
        // The maker receives no separate completion reply for an approved pairing.
        const pairing=update?.source==="you"&&update.action==="complete"&&update.state==="matched"&&detail.state==="matched";
        if(event.change.kind!=="trade_changed"||!update||update.source!=="peer"&&!pairing||
          update.seq!==event.seq||detail.event_seq!==event.seq||detail.id!==event.change.trade_id||detail.revision!==event.change.revision)
          delete event.change.detail;
      }
      // A sender's detail alone is never a receipt. Only substitute the
      // exact live result after the wallet has verified and saved it.
      const receipt=response.matchReceipt,trade=receipt?.trade;
      if(retainMatch&&receipt&&(trade?.state==="matched"||trade?.state==="funded")&&event.change.kind==="trade_changed"&&
        update?.source==="you"&&update.action==="match"&&update.state===trade.state&&
        update.seq===event.seq&&update.trade_id===event.change.trade_id&&trade.event_seq===event.seq&&
        trade.id===event.change.trade_id&&trade.revision===event.change.revision&&typeof trade.details==="string"){
        try{
          if(await retainMatch(receipt))event.change.detail=trade;
        }catch{/* The ordinary participant read and status probe still own recovery. */}
        if(!owned())return;
      }
      onChange(event.change);
      cursor=event.seq;
     }
     cursor=page.cursor;
     this.observedThrough=cursor;
     again||=page.more;
     attempt=0;
     onState();
     // If the wallet went idle during this read, keep its verified cursor.
     // The next wake picks up any remaining pages from that exact position.
     if(idle()){again=false;return;}
    }while(again&&owned());
    if(owned())retry=setTimeout(wake,5*60_000);
   }catch(error){
    if(!owned())return;
    onState(error instanceof Error?error:new Error("Market updates unavailable."));
    const transient=!(error instanceof ServiceError)||error.status===408||error.status===429||error.status>=500;
    diagnosticStage("service.cursor",passAt,{outcome:transient?"retry":"failed"});
    if(transient&&!again)retry=setTimeout(()=>void refresh(),retryDelay(attempt++));
    if(!transient)again=false;
   }finally{
    running=false;
    if(again&&owned())void refresh();
   }
  };
  const wake=()=>{void refresh();};
  const stop=()=>{stopped=true;clearTimeout(retry);abort.abort();this.hints.delete(wake);};
  this.hints.set(wake,stop);
  wake();
  return stop;
 }
 // The command owner has already checked its authoritative receipt, if any.
 // Only a new attempt needs a commit before its first disclosure.
 async sendSaved(operation:ServiceOperation,payload:unknown,saved:SavedServiceAttempt|undefined,
  persist:(attempt:SavedServiceAttempt)=>Promise<void>,guard:()=>void){
  guard();
  if(saved&&(saved.request.network!==NETWORK||saved.route.network!==NETWORK||saved.route.service!==this.connection.service||saved.request.service!==this.connection.service))
    throw new TradeValidationError("Saved service request belongs to a different deployment.");
  if(saved&&saved.replyBinding===digest(this.publicKey)&&saved.sessionBinding===digest(this.session??"")&&
    saved.request.operation===operation&&saved.request.expires>Date.now()/1000&&saved.request.digest===digest(JSON.stringify(payload))){
   return this.send(restoreServiceAttempt(saved,payload,this.publicKey),undefined,guard);
  }
  const attempt=this.prepare(operation,payload),retained=savedServiceAttempt(attempt);
  await persist(retained);guard();
  if(retained.sessionBinding!==digest(this.session??""))throw new TradeValidationError("Service session changed. Resume the original command.");
  return this.send(attempt,undefined,guard);
 }

 close(){this.closed=true;noteServiceRelayActivity(this.connection.relays,"idle");for(const stop of this.hints.values())stop();this.hints.clear();this.stop?.();this.secret.fill(0);for(const p of this.pending.values()){this.finish(p.probe,"closed");p.abort.abort();p.reject(new Error("Service session closed."));}this.pending.clear();this.assembly.clear();if(this.ownsPool)this.pool.destroy();}
}
export async function fetchServiceConnection(base:string,proxiedTor=false,signal?:AbortSignal):Promise<ServiceConnection>{
 const descriptor=new URL("/service.json",base);
 const data=await (webRelease?releaseDescriptor(base,webRelease,signal):readServiceMetadata(descriptor,signal));
 if(!data||!Array.isArray(data.relays)||data.relays.length>3||data.relays.some((url:unknown)=>typeof url!=="string"))
   throw new Error("The coordinator has invalid relay routes.");
 const {torRelays,onionRelays,...config}=data as ServiceConnection&{torRelays?:string[]};
 const onionOrigin=onionHost(descriptor.hostname);
 const localRelay=descriptor.protocol==="https:"||descriptor.protocol==="http:"?new URL("/relay",(webRelease?.origin??descriptor.origin).replace(/^http/,"ws")).href:undefined;
 const routes=config.relays.map(relay=>{
   if(!relay.startsWith("/"))return relay;
   if(relay!=="/relay"||!localRelay)throw new Error("Invalid same-origin service relay route.");
   return new URL(relay,localRelay).href;
 });
 const expiration=config.expirationRelays;
 if(expiration)config.expirationRelays=expiration.map(url=>url==="/relay"&&localRelay?localRelay:new URL(url).href);
 if(proxiedTor){
   if(!Array.isArray(torRelays)||!torRelays.length||torRelays.length>3)
     throw new Error("Configure one to three installed Tor relays.");
   const seen=new Set<string>();
   config.relays=torRelays.map(value=>{
     const route=parseRelayURL(value),key=relayKey(route);
     if(seen.has(key)||loopbackHost(route.hostname)||!(route.protocol==="wss:"||onionWebSocket(route)))
       throw new Error("Use distinct WSS or v3 onion WebSocket addresses for installed Tor relays.");
     seen.add(key);
     return route.href;
   });
   return config;
 }
 const twins=webOnionRelays(data);
 // Replace only the paired prefix. Tor Browser carries the remaining WSS
 // connections through exits. NIP-40 stays with its original store.
 if(onionOrigin&&twins.length){
   if(descriptor.protocol!=="http:")throw new Error("Onion WebSocket routes require the pinned HTTP onion site.");
   config.relays=routes.map((url,i)=>twins[i]?.href??new URL(url).href);
   if(expiration)config.expirationRelays=config.relays.filter((_,i)=>expiration.includes(data.relays[i]));
   return config;
 }
 const isOnion=(route:string)=>onionHost(new URL(route).hostname);
 if(onionOrigin){
   // An onion origin does not prove that the browser proxies clearnet too.
   const priority=(route:string)=>route===localRelay?0:1;
   config.relays=[...new Set(routes.filter(isOnion))].sort((a,b)=>priority(a)-priority(b));
 }else{
   config.relays=routes.filter(route=>!isOnion(route));
 }
 if(!config.relays.length)throw new Error("No coordinator relay is configured for this connection.");
 return config;
}
// Cache one opening attempt per session. A rejected description must not
// supply recovery routes or prevent a retry from reading corrected metadata.
let active: {abort:AbortController; ready:Promise<CoordinatorChannel>; channel?:CoordinatorChannel} | undefined;
let currentPool:SimplePool|undefined;
export function coordinatorPool(){return currentPool??=new WalletRelayPool();}
export const defaultCoordinatorRelay=()=>active?.channel?.connection.relays[0];
export function coordinator(torRoute?:(ready:boolean)=>void):Promise<CoordinatorChannel>{
 if(active)return active.ready;
 const abort=new AbortController();
 // WebViews with custom protocols can serialize their origin as "null".
 const ready=fetchServiceConnection(globalThis.location.href,nativeTor,abort.signal).then(config=>{
   if(active?.abort!==abort)throw new Error("Service session closed.");
   const pool=coordinatorPool();
   const channel=new CoordinatorChannel(config,pool,false,torRoute&&(up=>{if(active?.abort===abort)torRoute(up);}));
   active.channel=channel;
   // Reuse matching warm sockets across locks. Close routes that rotated.
   const routes=new Set(config.relays.map(url=>normalizeURL(url)));
   pool.close([...pool.listConnectionStatus().keys()].filter(url=>!routes.has(url)));
   return channel;
 }).catch(error=>{
   if(active?.abort===abort)closeCoordinator();
   throw error;
 });
 active={abort,ready};
 return ready;
}
export function wakeCoordinator(){
 const session=active;
 void session?.ready.then(channel=>{if(active===session)channel.wake();},()=>{});
}
export function closeCoordinator(){
 const session=active;
 active=undefined;
 if(session?.channel)session.channel.close();
 else session?.abort.abort(new Error("Service session closed."));
}

export type ServiceAccess=Pick<CoordinatorChannel,"publicKey"|"prepareGrant"|"grant"|"read"|"once"|"withAttempt"|"sendSaved">;

// Persist ciphertext and routing only. The existing owner already retains the
// inner command; session tokens and a second plaintext copy do not belong here.
export type SavedServiceAttempt=Pick<ServiceAttempt,"seals"|"route">&{replyBinding:string;sessionBinding:string;request:Omit<ServiceRequest,"payload"|"session"|"reply">};
export function savedServiceAttempt(attempt:ServiceAttempt):SavedServiceAttempt{
 const {payload,session,reply,...request}=attempt.request;
 return {seals:attempt.seals,route:attempt.route,request,replyBinding:digest(reply),sessionBinding:attempt.sessionBinding??digest(session??"")};
}
export function restoreServiceAttempt(attempt:SavedServiceAttempt,payload:unknown,reply:string):ServiceAttempt{
 const encoded=JSON.stringify(payload);
 if(digest(encoded)!==attempt.request.digest)throw new TradeValidationError("The saved service attempt belongs to different command bytes.");
 if(digest(reply)!==attempt.replyBinding)throw new TradeValidationError("Service session changed. Resume the original command.");
 return {seals:attempt.seals,route:attempt.route,sessionBinding:attempt.sessionBinding,retry:true,request:{...attempt.request,payload:encoded,reply}};
}
