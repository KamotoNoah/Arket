import { parseRelayURL, relayKey } from "./relay-url.ts";
import { validateTreasuryPin } from "./treasury-pin";
import type {components} from "./api.gen.ts";
type Network=components["schemas"]["DeploymentNetwork"];
type ReleaseIdentity={network:Network;coordinator:string;service:string;treasuryDescriptor?:string};
type WebProxyPreview=ReleaseIdentity&{backupAuthRelay?:string};
type WebRelease={origin:string}&ReleaseIdentity;

// Replaced at build time in both the browser and worker bundles.
declare const __ARKET_WEB_RELEASE__:WebRelease|null;
declare const __ARKET_WEB_PROXY_PREVIEW__:WebProxyPreview|null;
declare const __ARKET_NATIVE_BACKUP_AUTH_RELAYS__:Record<string,string>;
const fixedRelease=typeof __ARKET_WEB_RELEASE__==="undefined"?null:__ARKET_WEB_RELEASE__;
const proxyPreview=typeof __ARKET_WEB_PROXY_PREVIEW__==="undefined"?null:__ARKET_WEB_PROXY_PREVIEW__;
const nativeBackupAuthRelays=typeof __ARKET_NATIVE_BACKUP_AUTH_RELAYS__==="undefined"?{}:__ARKET_NATIVE_BACKUP_AUTH_RELAYS__;
const browserLocation=globalThis.location;
// A preview behind a TLS terminator uses the browser's HTTPS origin while
// retaining the build-time coordinator pin in both the page and its worker.
export const webRelease:WebRelease|null=fixedRelease??(proxyPreview&&browserLocation?.protocol==="https:"
  ?{...proxyPreview,origin:browserLocation.origin}:null);

declare const __ARKET_NATIVE_IDENTITY__:(ReleaseIdentity & {relays:string[]})|null;
export const releaseIdentity=webRelease ?? (typeof __ARKET_NATIVE_IDENTITY__==="undefined"?null:__ARKET_NATIVE_IDENTITY__);

// Local development uses ephemeral ports. A pinned build must opt in to the
// exact loopback route instead of guessing the deployment from its port.
export function verifyRelayDeployment(url:URL, release:typeof releaseIdentity=releaseIdentity){
  if(!release||!/(?:^|\.)localhost\.?$|^127\.(?:\d+\.){2}\d+$|^\[::(?:1|ffff:7f[0-9a-f]{2}:[0-9a-f]+)\]$/.test(url.hostname))return;
  if("origin" in release){
    const secure=release.origin.replace(/^https:/,"wss:");
    if(url.href===secure+"/relay"||url.href===secure+"/recovery-relay")return;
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
  const value=JSON.parse(raw) as WebRelease;
  const url=new URL(value.origin);
  if(url.protocol!=="https:"||url.origin!==value.origin||!validReleaseIdentity(value))
    throw new Error("Invalid ARKET_WEB_RELEASE origin, network, coordinator or service key.");
  validateTreasuryPin(value.network, value.treasuryDescriptor);
  return {origin:value.origin,treasuryDescriptor:value.treasuryDescriptor,network:value.network,coordinator:value.coordinator,service:value.service};
}

export function parseWebProxyPreview(raw:string):WebProxyPreview{
  const value=JSON.parse(raw) as WebProxyPreview;
  if(!value||value.network!=="mutinynet"||!validReleaseIdentity(value))
    throw new Error("ARKET_WEB_PROXY_PREVIEW requires a Mutinynet coordinator and service key.");
  const {backupAuthRelay}=value;
  if(backupAuthRelay!==undefined){
    const relay=parseRelayURL(backupAuthRelay);
    if(!(relay.protocol==="wss:"||relay.protocol==="ws:"&&["127.0.0.1","localhost","[::1]"].includes(relay.hostname)))
      throw new Error("Invalid proxy preview backup relay identity.");
  }
  return {network:value.network,coordinator:value.coordinator,service:value.service,backupAuthRelay};
}

export function backupAuthTags(tags:string[][],origin=browserLocation?.origin,canonical=proxyPreview?.backupAuthRelay,installed=nativeBackupAuthRelays){
  const requested=tags.find(tag=>tag[0]==="relay")?.[1];
  if(!requested)return tags;
  const relay=new URL(requested);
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

export async function releaseDescriptor(base: string, release: WebRelease) {
  if (new URL(base).origin !== release.origin) throw new Error("This Arket release belongs to a different site.");
  const descriptor = await readServiceMetadata(new URL("/service.json", release.origin)) as components["schemas"]["ServiceConnection"];
  if (!descriptor) throw new Error("The coordinator returned invalid configuration data.");
  requireReleaseIdentity(descriptor, release);
  const {relays, expirationRelays} = descriptor;
  const invalid = "The coordinator has invalid relay routes.";
  if (!Array.isArray(relays) || !relays.length || relays.length > 3) throw new Error(invalid);
  const routes = new Set<string>();
  for (const raw of relays) {
    const url = raw === "/relay" ? new URL(raw, release.origin.replace(/^https:/, "wss:")) : parseRelayURL(raw);
    const key = relayKey(url);
    if (url.protocol !== "wss:" || routes.has(key)) throw new Error(invalid);
    verifyRelayDeployment(url, release);
    routes.add(key);
  }
  if (expirationRelays !== undefined && (!Array.isArray(expirationRelays) ||
      expirationRelays.length > relays.length || new Set(expirationRelays).size !== expirationRelays.length ||
      expirationRelays.some(url => !relays.includes(url)))) throw new Error(invalid);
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
