import type {components} from "./api.gen";
type Network=components["schemas"]["DeploymentNetwork"];
export type WebRelease={origin:string;network:Network;coordinator:string;service:string};

// Replaced at build time in both the browser and worker bundles.
declare const __ARKET_WEB_RELEASE__:WebRelease|null;
export const webRelease=typeof __ARKET_WEB_RELEASE__==="undefined"?null:__ARKET_WEB_RELEASE__;

export function parseWebRelease(raw:string):WebRelease{
  const value=JSON.parse(raw) as WebRelease;
  const url=new URL(value.origin);
  if(url.protocol!=="https:"||url.origin!==value.origin||
    !["mutinynet","mainnet"].includes(value.network)||!/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.coordinator)||
    typeof value.coordinator!=="string"||typeof value.service!=="string"||!/^[0-9a-f]{64}$/.test(value.service))
    throw new Error("Invalid ARKET_WEB_RELEASE origin, network, coordinator or service key.");
  return {origin:value.origin,network:value.network,coordinator:value.coordinator,service:value.service};
}

export function requireReleaseIdentity(descriptor:components["schemas"]["ServiceConnection"],release:WebRelease){
  if(descriptor.network!==release.network||descriptor.coordinator!==release.coordinator||descriptor.service!==release.service)
    throw new Error("The coordinator identity differs from this Arket release.");
}

export async function releaseDescriptor(base:string,release:WebRelease){
  if(new URL(base).origin!==release.origin)throw new Error("This Arket release belongs to a different site.");
  const response=await fetch(new URL("/service.json",release.origin),{cache:"no-store",redirect:"error",credentials:"omit",signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error("Could not load the coordinator identity.");
  const descriptor=await response.json() as components["schemas"]["ServiceConnection"];
  requireReleaseIdentity(descriptor,release);
  if(!Array.isArray(descriptor.relays)||!descriptor.relays.length||descriptor.relays.length>3||
    descriptor.relays.some(route=>typeof route!=="string" || (route!=="/relay" && !/^wss:\/\//.test(route))))
    throw new Error("The coordinator has invalid relay routes.");
  return descriptor;
}

export async function verifyWalletStartup(base:string){
  if(webRelease){
    await releaseDescriptor(base,webRelease);
    if(webRelease.network==="mainnet")throw new Error("Mainnet wallet access is awaiting provider qualification.");
    return;
  }
  const url=new URL(base);
  if(["127.0.0.1","localhost","[::1]"].includes(url.hostname)&&["http:","https:"].includes(url.protocol))return;
  if(import.meta.env?.MODE==="native"&&["arket://localhost","tauri://localhost","https://tauri.localhost","http://tauri.localhost"].includes(url.protocol+"//"+url.host))return;
  throw new Error("This site needs a release built for its origin and coordinator.");
}
