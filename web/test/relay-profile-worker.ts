export {};
/// <reference lib="webworker" />
// Fixture counters only: no payloads, addresses, keys or extra network reads.
const counts={retiredDials:0,sockets:0,opens:0,requests:0,eoses:0,active:0,settingsReads:0};
const NativeSocket=WebSocket,get=IDBObjectStore.prototype.get;
IDBObjectStore.prototype.get=function(query){
 if(this.name==="vault"&&query==="replicas"){
  counts.settingsReads++;
  if(new URL(self.location.href).searchParams.has("failSettings"))throw new DOMException("Injected settings read failure","UnknownError");
 }
 return get.call(this,query);
};
globalThis.WebSocket=class extends NativeSocket{
 constructor(url:string|URL,protocols?:string|string[]){
  const retired=/relay\.(earthly\.city|loveisbitcoin\.com)/.test(String(url));
  if(retired){counts.retiredDials++;throw new Error("Retired relay blocked by fixture.");}
  super(url,protocols);counts.sockets++;
  this.addEventListener("open",()=>{counts.opens++;counts.active++;});
  this.addEventListener("close",()=>{if(this.readyState===NativeSocket.CLOSED)counts.active=Math.max(0,counts.active-1);});
  this.addEventListener("message",event=>{try{if(JSON.parse(String(event.data))[0]==="EOSE")counts.eoses++;}catch{}});
 }
 override send(data:Parameters<WebSocket["send"]>[0]){if(typeof data==="string"&&data.startsWith('["REQ"'))counts.requests++;super.send(data);}
};
self.addEventListener("message",event=>{
 if(event.data.command?.method!=="fixtureRelayCounts")return;
 event.stopImmediatePropagation();self.postMessage({id:event.data.id,result:{...counts}});
});
await import("../src/wallet/worker");
