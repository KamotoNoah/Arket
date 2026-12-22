import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {test, type TestContext} from "node:test";
import {generateSecretKey,verifyEvent} from "nostr-tools/pure";

// Run the real Nostr pools and both ends of the MessageChannel. Only the shell's
// invoke boundary and the dedicated worker's initial port transfer are simulated.
const worker = new EventTarget();
const page = new EventTarget();
type Request = {op:"open"|"send"|"receive"|"close";id:string;url?:string;purpose?:string;text?:string};
let invoke: (request:Request)=>Promise<unknown>;
Object.assign(globalThis,{
  arketTorRoute:true,arketMobileShell:true,
  addEventListener:page.addEventListener.bind(page),
  removeEventListener:page.removeEventListener.bind(page),
  __TAURI__:{core:{invoke(command:string,{request}:{request:Request}){
    assert.equal(command,"onion_relay");
    return invoke(request);
  }}},
  self:{postMessage(data:unknown,ports:MessagePort[]){
    worker.dispatchEvent(new MessageEvent("message",{data,ports}));
  }},
});
const native=registerHooks({load(url,context,next){
  const loaded=next(url,context);
  if(url.endsWith("/tor-capability.ts")||url.endsWith("/installed.ts"))
    return {...loaded,source:'import.meta.env={MODE:"native"};\n'+loaded.source};
  return loaded;
}});
const {bindOnionRelays}=await import("../onion-bridge");
const {WalletRelayPool,sendRelayFrame}=await import("../relay-route");
const {RecoveryReplicas}=await import("./recovery");
native.deregister();
const onion="ws://aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion/relay";

function fixture(t:TestContext, hold?:(request:Request)=>Promise<unknown>|undefined) {
  const requests:Request[]=[];
  const reads=new Map<string,(messages:string[])=>void>();
  invoke=async request=>{
    requests.push(request);
    if(request.op==="receive")return new Promise<string[]>(resolve=>reads.set(request.id,messages=>{
      reads.delete(request.id);
      resolve(messages);
    }));
    return hold?.(request)??null;
  };
  const dispose=bindOnionRelays(worker as Worker);
  const pool=new WalletRelayPool();
  t.after(()=>{dispose();pool.destroy();});
  return {pool,reads,dispose,operations:(op:Request["op"])=>requests.filter(request=>request.op===op)};
}

test("coordinator and backup onions get distinct native sockets and deliver live Nostr messages",async t=>{
  const {pool,reads,operations}=fixture(t);
  const key=generateSecretKey();
  const replicas=new RecoveryReplicas([onion,"wss://public.example/relay"],key);
  t.after(()=>{replicas.close();key.fill(0);});
  const relay=await pool.ensureRelay(onion);
  const backup=await replicas.pool.ensureRelay(onion);
  const [a,b]=operations("open");
  assert.equal(a.url,onion);
  assert.equal(b.url,onion);
  assert.equal(a.purpose,"coordinator");
  assert.equal(b.purpose,"recovery");
  assert.notEqual(a.id,b.id);
  let ready=false;
  const sub=relay.subscribe([{kinds:[1059]}],{oneose:()=>{ready=true;}});
  await t.waitFor(()=>assert.ok(operations("send").length&&reads.size===2));
  assert.equal(ready,false);
  const request=operations("send")[0];
  assert.equal(request.id,a.id);
  const [op,id]=JSON.parse(request.text!);
  assert.equal(op,"REQ");
  reads.get(a.id)!([JSON.stringify(["EOSE",id])]);
  await t.waitFor(()=>assert.equal(ready,true));
  sub.close();
  replicas.close();
  await t.waitFor(()=>assert.ok(operations("close").some(r=>r.id===b.id)));
  assert.equal(backup.connected,false);
  assert.equal(relay.connected,true);
});

test("recovery answers NIP-42 with the onion URL and reads again on the same authenticated socket",async t=>{
  const {reads,operations}=fixture(t);
  const key=generateSecretKey();
  const replicas=new RecoveryReplicas([onion,onion+"-other"],key);
  t.after(()=>{replicas.close();key.fill(0);});
  const history=replicas.readHead("fixture");
  const requests=()=>operations("send").filter(r=>r.text?.startsWith('["REQ",'));
  await t.waitFor(()=>assert.ok(requests().length===2&&reads.size===2));
  const [a,b]=requests();
  const id=(request:Request)=>JSON.parse(request.text!)[1];
  reads.get(b.id)!([JSON.stringify(["EOSE",id(b)])]);
  reads.get(a.id)!(['["AUTH","fixture"]',JSON.stringify(["CLOSED",id(a),"auth-required: fixture"])]);
  const auth=()=>operations("send").find(r=>r.text?.startsWith('["AUTH",'));
  await t.waitFor(()=>assert.ok(auth()&&reads.has(a.id)));
  assert.equal(auth()!.id,a.id);
  const event=JSON.parse(auth()!.text!)[1];
  assert.ok(verifyEvent(event));
  assert.equal(event.kind,22242);
  assert.ok(event.tags.some(([tag,value])=>tag==="relay"&&value===operations("open").find(r=>r.id===a.id)!.url));
  reads.get(a.id)!([JSON.stringify(["OK",event.id,true,""])]);
  await t.waitFor(()=>assert.ok(requests().length===3&&reads.has(a.id)));
  assert.equal(requests()[2].id,a.id);
  reads.get(a.id)!([JSON.stringify(["EOSE",id(requests()[2])])]);
  assert.equal(await history,undefined);
});

test("a slow native write holds subsequent frames until the shell confirms each send",async t=>{
  const flushed:(()=>void)[]=[];
  const {pool,operations}=fixture(t,r=>r.op==="send"?new Promise<void>(resolve=>flushed.push(resolve)):undefined);
  const relay=await pool.ensureRelay(onion);
  let completed=0;
  const frames=['["EVENT",{"id":"first"}]','["EVENT",{"id":"second"}]'];
  const first=sendRelayFrame(relay,frames[0]).then(()=>completed++);
  const lifetime=new AbortController();
  const cancelled=assert.rejects(sendRelayFrame(relay,'["EVENT",{}]',lifetime.signal),{name:"AbortError"});
  const second=sendRelayFrame(relay,frames[1]).then(()=>completed++);
  await t.waitFor(()=>assert.equal(flushed.length,1));
  assert.equal(completed,0);
  lifetime.abort();
  flushed[0]();
  await t.waitFor(()=>assert.equal(flushed.length,2));
  assert.equal(completed,1);
  flushed[1]();
  await Promise.all([first,cancelled,second]);
  assert.deepEqual(operations("send").map(r=>r.text),frames);
  await assert.rejects(sendRelayFrame(relay,"é".repeat(131073)),/write unavailable/);
  assert.equal(relay.connected,false);
  await t.waitFor(()=>assert.equal(operations("close").length,1));
  assert.equal(operations("send").length,2);
});

test("worker termination closes a pending native handshake and drops a late success",async t=>{
  let accept!:()=>void;
  const {pool,dispose,operations}=fixture(t,r=>r.op==="open"?new Promise<void>(resolve=>{accept=resolve;}):undefined);
  const pending=assert.rejects(pool.ensureRelay(onion));
  await t.waitFor(()=>assert.ok(accept));
  dispose();
  await pending;
  assert.equal(operations("close")[0].id,operations("open")[0].id);
  accept();
  await t.waitFor(()=>assert.equal(operations("close").length,2));
  assert.equal(operations("receive").length,0);
  assert.equal(pool.listConnectionStatus().size,0);
});

test("a broken native reader rejects queued writes and leaves reconnect to the pool",async t=>{
  const {pool,reads,operations}=fixture(t,r=>r.op==="send"?new Promise(()=>{}):undefined);
  const relay=await pool.ensureRelay(onion);
  const write=assert.rejects(sendRelayFrame(relay,'["REQ","test",{}]'),/closed/);
  await t.waitFor(()=>assert.ok(reads.size&&operations("send").length));
  reads.get(operations("open")[0].id)!([]);
  await write;
  assert.equal(relay.connected,false);
  assert.equal(operations("open").length,1);
  const replacement=await pool.ensureRelay(onion);
  assert.notEqual(operations("open")[0].id,operations("open")[1].id);
  page.dispatchEvent(new Event("pagehide"));
  await t.waitFor(()=>assert.equal(replacement.connected,false));
});

test("WSS keeps the platform TLS socket and invalid WS routes never reach either transport",async t=>{
  const {operations}=fixture(t);
  const opened:string[]=[];
  class BrowserSocket {
    onopen?:()=>void;
    constructor(url:string){opened.push(url);queueMicrotask(()=>this.onopen?.());}
    close(){}
  }
  const pool=new WalletRelayPool("coordinator",BrowserSocket as unknown as typeof WebSocket);
  t.after(()=>pool.destroy());
  const tls=onion.replace("ws:","wss:");
  await pool.ensureRelay(tls);
  for(const invalid of ["ws://public.example/","ws://bad.onion/",onion+"?secret=invalid"])
    await assert.rejects(pool.ensureRelay(invalid));
  assert.deepEqual(opened,[tls]);
  assert.equal(operations("open").length,0);
});
