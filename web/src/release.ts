import { sha3_256 } from "@noble/hashes/sha3.js";
import { loopbackHost, onionHost, onionRelayURLs, parseRelayURL, relayKey, validOnionHost, webRelayURLs } from "./relay-url.ts";
import { validateTreasuryPin } from "./treasury-pin.ts";
import type {components} from "./api.gen.ts";
type Network=components["schemas"]["DeploymentNetwork"];
type ReleaseIdentity={network:Network;coordinator:string;service:string;treasuryDescriptor?:string};
type WebProxyPreview=ReleaseIdentity&{backupAuthRelay?:string};
type WebRelease={origin:string;onionOrigin?:string}&ReleaseIdentity;
const v3Onion = (host: string) => validOnionHost(host, sha3_256);

// Replaced at build time in both the browser and worker bundles.
declare const __ARKET_WEB_RELEASE__:WebRelease|null;
declare const __ARKET_WEB_PROXY_PREVIEW__:WebProxyPreview|null;
declare const __ARKET_NATIVE_BACKUP_AUTH_RELAYS__:Record<string,string>;
const fixedRelease=typeof __ARKET_WEB_RELEASE__==="undefined"?null:__ARKET_WEB_RELEASE__;
const proxyPreview=typeof __ARKET_WEB_PROXY_PREVIEW__==="undefined"?null:__ARKET_WEB_PROXY_PREVIEW__;
const nativeBackupAuthRelays=typeof __ARKET_NATIVE_BACKUP_AUTH_RELAYS__==="undefined"?{}:__ARKET_NATIVE_BACKUP_AUTH_RELAYS__;
const browserLocation=globalThis.location;
const localHTTP = (url: Pick<URL, "protocol" | "hostname">) =>
  url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
// A proxy preview can move between HTTPS hosts or be checked on loopback.
// Both the page and its worker must retain the same service pin.
export const webRelease:WebRelease|null=fixedRelease??(proxyPreview&&browserLocation&&
  (browserLocation.protocol==="https:"||localHTTP(browserLocation))
  ?{...proxyPreview,origin:browserLocation.origin}:null);

declare const __ARKET_NATIVE_IDENTITY__:(ReleaseIdentity & {relays:string[]})|null;
export const releaseIdentity=webRelease ?? (typeof __ARKET_NATIVE_IDENTITY__==="undefined"?null:__ARKET_NATIVE_IDENTITY__);

// Local development uses ephemeral ports. A pinned build must opt in to the
// exact loopback route instead of guessing the deployment from its port.
export function verifyRelayDeployment(url:URL, release:typeof releaseIdentity=releaseIdentity){
  if(!release||!loopbackHost(url.hostname))return;
  if("origin" in release){
    const socket=release.origin.replace(/^http/,"ws");
    if(url.href===socket+"/relay"||url.href===socket+"/recovery-relay")return;
  }
  if("relays" in release && release.relays.some(route=>new URL(route).href===url.href))return;
  throw new Error("Use a relay for this Arket deployment.");
}

function validReleaseIdentity(value:ReleaseIdentity){
  return ["mutinynet","mainnet"].includes(value.network)&&
    typeof value.coordinator==="string"&&/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.coordinator)&&
    typeof value.service==="string"&&/^[0-9a-f]{64}$/.test(value.service);
}

export function parseWebRelease(raw:string):WebRelease{
  const invalid="Invalid ARKET_WEB_RELEASE origin, network, coordinator or service key.";
  let value:WebRelease;
  try{value=JSON.parse(raw);}catch{throw new Error(invalid);}
  if(!value||!validReleaseIdentity(value)||typeof value.origin!=="string"||!URL.canParse(value.origin))
    throw new Error(invalid);
  const url=new URL(value.origin);
  if(url.protocol!=="https:"||url.origin!==value.origin||url.port==="0"||onionHost(url.hostname)||/[, *]/.test(url.host))throw new Error(invalid);
  // A v3 onion address encodes the service public key. Tor authenticates that
  // key and encrypts the connection. Plain HTTP to a DNS name cannot do this.
  // Only this second, exact build pin gets the exception, never a preview.
  const {onionOrigin}=value;
  if(onionOrigin!==undefined){
    const onion=typeof onionOrigin==="string"&&URL.parse(onionOrigin);
    if(!onion||onion.protocol!=="http:"||onion.origin!==onionOrigin||onion.port==="0"||!v3Onion(onion.hostname))
      throw new Error(invalid);
  }
  validateTreasuryPin(value.network, value.treasuryDescriptor);
  return {origin:value.origin,...(onionOrigin?{onionOrigin}:{}),treasuryDescriptor:value.treasuryDescriptor,
    network:value.network,coordinator:value.coordinator,service:value.service};
}

export function parseWebProxyPreview(raw:string):WebProxyPreview{
  const invalid="ARKET_WEB_PROXY_PREVIEW requires a Mutinynet coordinator and service key.";
  let value:WebProxyPreview;
  try{value=JSON.parse(raw);}catch{throw new Error(invalid);}
  if(!value||value.network!=="mutinynet"||!validReleaseIdentity(value))throw new Error(invalid);
  const {backupAuthRelay,treasuryDescriptor}=value;
  validateTreasuryPin(value.network,treasuryDescriptor);
  if(backupAuthRelay!==undefined){
    const relay=parseRelayURL(backupAuthRelay);
    if(!(relay.protocol==="wss:"||relay.protocol==="ws:"&&["127.0.0.1","localhost","[::1]"].includes(relay.hostname)))
      throw new Error("Invalid proxy preview backup relay identity.");
  }
  return {network:value.network,coordinator:value.coordinator,service:value.service,treasuryDescriptor,backupAuthRelay};
}

// The wallet stores one canonical recovery address per relay. Resolve its
// transport only at dial time, including for records saved before a refresh.
type Connection=components["schemas"]["ServiceConnection"];
export function webOnionRelays(data:Connection){
  return onionRelayURLs(data.relays,data.onionRelays,v3Onion);
}
export const pinnedOnion = !!webRelease?.onionOrigin && browserLocation?.origin===webRelease.onionOrigin;
let stores: {canonical:URL;onion?:URL}[]=[];

function relayStore(url:URL) {
  const key=relayKey(url);
  return stores.find(store=>relayKey(store.canonical)===key||store.onion&&relayKey(store.onion)===key);
}

export function canonicalRecoveryRelay(url:URL) {
  const store=relayStore(url);
  return store?.onion ? store.canonical : url;
}

export function onionTransport(url:URL) {
  // Select by store before dialing. Only an unpaired store can use WSS,
  // and only at the address from the verified descriptor.
  const store=relayStore(url);
  return store?.onion ?? store?.canonical;
}

export function backupAuthTags(tags:string[][],origin=browserLocation?.origin,canonical=proxyPreview?.backupAuthRelay,installed=nativeBackupAuthRelays){
  const requested=tags.find(tag=>tag[0]==="relay")?.[1];
  if(!requested)return tags;
  const relay=new URL(requested);
  const paired=canonicalRecoveryRelay(relay);
  if(paired.href!==relay.href)return [...tags,["relay",paired.href]];
  const installedAlias=installed[relay.href];
  if(installedAlias)return installedAlias===relay.href?tags:[...tags,["relay",installedAlias]];
  if(!origin||!canonical||requested===canonical)return tags;
  const appRelay=new URL("/relay",origin);
  appRelay.protocol=appRelay.protocol==="https:"?"wss:":"ws:";
  return relay.href===appRelay.href?[...tags,["relay",canonical]]:tags;
}

export function requireReleaseIdentity(descriptor:components["schemas"]["ServiceConnection"],release:ReleaseIdentity){
  if(descriptor.network!==release.network||descriptor.coordinator!==release.coordinator||descriptor.service!==release.service)
    throw new Error("The coordinator identity differs from this Arket release.");
}

export async function readServiceMetadata(url: URL, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(10000);
  try {
    const response = await fetch(url, {
      cache: "no-store", redirect: "error", credentials: "omit",
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (response.ok) return await response.json();
  } catch (error) {
    signal?.throwIfAborted();
    if (deadline.aborted || error instanceof DOMException && error.name === "TimeoutError")
      throw new Error("The coordinator check timed out. Check your connection and retry.");
    if (error instanceof SyntaxError) throw new Error("The coordinator returned invalid configuration data.");
    throw new Error("Could not load the coordinator configuration. Check your connection and retry.");
  }
  throw new Error("The app's service connection is unavailable. Try again in a moment.");
}

export async function releaseDescriptor(base: string, release: WebRelease, signal?: AbortSignal) {
  const site = new URL(base);
  const onion=site.origin===release.onionOrigin;
  if ((site.protocol!=="https:"&&site.protocol!=="http:") || (!onion&&site.origin!==release.origin))
    throw new Error("This Arket release belongs to a different site.");
  const descriptor = await readServiceMetadata(new URL("/service.json", site.origin), signal) as Connection;
  if (!descriptor) throw new Error("The coordinator returned invalid configuration data.");
  requireReleaseIdentity(descriptor, release);
  // /relay is the HTTPS identity even when its socket is reached via Tor.
  const direct=webRelayURLs(descriptor, {origin: release.origin, local: localHTTP(site)});
  for (const url of direct) verifyRelayDeployment(url, release);
  const onions=webOnionRelays(descriptor);
  if(onion&&!onions.length)throw new Error("No onion relay is configured for this connection.");
  // Keep one entry per store, including the WSS-only suffix. Recovery
  // records can identify a paired store by either address.
  if(release===webRelease&&site.origin===browserLocation?.origin){
    signal?.throwIfAborted();
    stores=direct.map((canonical,i)=>({canonical,onion:onions[i]}));
  }
  return descriptor;
}

export let verifiedStartupNetwork:ReleaseIdentity["network"]|undefined;

export async function verifyWalletStartup(base:string){
  if(webRelease){
    verifiedStartupNetwork=(await releaseDescriptor(base,webRelease)).network;
    return;
  }
  const url=new URL(base);
  if(["127.0.0.1","localhost","[::1]"].includes(url.hostname)&&["http:","https:"].includes(url.protocol))return;
  if(import.meta.env?.MODE==="native"&&["arket://localhost","tauri://localhost","https://tauri.localhost","http://tauri.localhost"].includes(url.protocol+"//"+url.host))return;
  throw new Error("This site needs a release built for its origin and coordinator.");
}
