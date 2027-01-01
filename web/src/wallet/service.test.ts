import {RequestAssembly} from "../../test/service-request";
import "fake-indexeddb/auto";
import {COORDINATOR,NETWORK,sessionActorBytes,hex} from "../protocol";
import {test} from "node:test";
import assert from "node:assert/strict";
import {gunzipSync} from "node:zlib";
import {gzipSync} from "fflate";
import {generateSecretKey,getPublicKey} from "nostr-tools/pure";
import {SimplePool} from "nostr-tools/pool";
import {relayFixture} from "../../test/relay-fixture";
import {RecoveryReplicas,recoveryBundle} from "./recovery";
import {WalletRelayPool} from "../relay-route";
import {walletErrorMessage} from "./command-admission";
import {deriveKeys,newPhrase} from "./keys";
import {tradeCommands} from "./trade-runtime";
import {
  serviceRequestDigest,CoordinatorChannel,coordinator,closeCoordinator,defaultCoordinatorRelay,fetchServiceConnection,
  ServiceAssembly,ServiceBackpressure,openService,wrapServiceReply,replyToken,digest,
  savedServiceAttempt,restoreServiceAttempt,sealServiceRequest,serviceAttemptEvents,
  type ServiceRequest,type ServiceResponse,channelSessionBytes,
} from "../service";
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async(check:()=>boolean,ms=1000)=>{for(let i=0;i<ms/10&&!check();i++)await wait(10);assert.ok(check());};

test("locking during coordinator startup cancels metadata and ignores a late description",async t=>{
 Object.defineProperty(globalThis,"location",{value:new URL("http://127.0.0.1/"),configurable:true});
 t.after(()=>{closeCoordinator();Reflect.deleteProperty(globalThis,"location");});
 let respond!:(value:Response)=>void;
 const pending=new Promise<Response>(resolve=>{respond=resolve;});
 let signal:AbortSignal|undefined;
 t.mock.method(globalThis,"fetch",(_url:URL,init:RequestInit)=>{signal=init.signal!;return pending;});
 const opening=coordinator();
 assert.equal(coordinator(),opening);
 closeCoordinator();
 respond(Response.json({network:NETWORK,coordinator:COORDINATOR,service:"0".repeat(64),relays:["ws://127.0.0.1:1"]}));
 await assert.rejects(opening,/session closed/i);
 assert.equal(signal?.aborted,true);
 assert.equal(defaultCoordinatorRelay(),undefined);
});

test("retry refreshes rejected service metadata and the next unlock drops rotated relay sockets",async t=>{
 const first=await relayFixture(),second=await relayFixture();
 Object.defineProperty(globalThis,"location",{value:new URL("http://127.0.0.1/"),configurable:true});
 t.after(async()=>{closeCoordinator();Reflect.deleteProperty(globalThis,"location");await first.close();await second.close();});
 let reads=0;
 t.mock.method(globalThis,"fetch",async()=>{
   reads++;
   return Response.json({network:NETWORK,coordinator:reads===1?"other":COORDINATOR,service:"0".repeat(64),
     relays:[reads<=3?first.url:second.url]});
 });
 await assert.rejects(coordinator(),/Invalid service connection/);
 assert.equal(defaultCoordinatorRelay(),undefined);
 const live=await coordinator();
 assert.ok(live.pool instanceof WalletRelayPool);
 assert.equal(live,await coordinator());
 assert.equal(reads,2);
 assert.equal(defaultCoordinatorRelay(),first.url);
 await until(()=>first.activeSockets===1);
 closeCoordinator();
 assert.equal(defaultCoordinatorRelay(),undefined);
 assert.notEqual(await coordinator(),live);
 assert.equal(first.connections,1);
 closeCoordinator();
 await coordinator();
 assert.equal(defaultCoordinatorRelay(),second.url);
 await until(()=>first.activeSockets===0&&second.activeSockets===1);
 assert.equal(reads,4);
});

test("service connections require the selected coordinator even on Mutinynet",()=>{
 const descriptor={network:NETWORK,service:"0".repeat(64),relays:["ws://127.0.0.1:1"]};
 for(const coordinator of [undefined,"other-market"]){
  const connection=JSON.parse(JSON.stringify({...descriptor,coordinator}));
  assert.throws(()=>new CoordinatorChannel(connection),/Invalid service connection/);
 }
});

async function fixture(extra:string[]=[]){
 const relay=await relayFixture(),key=generateSecretKey(),assembly=new RequestAssembly();
 const channel=new CoordinatorChannel({network:NETWORK,coordinator:COORDINATOR,service:getPublicKey(key),relays:[relay.url,...extra]});
 const requests:ServiceRequest[]=[];
 const reply=(request:ServiceRequest,payload:unknown,over:Partial<ServiceResponse>={},via=relay)=>{
  const response:ServiceResponse={protocol:"arket.service.v1",network:"mutinynet",service:getPublicKey(key),id:request.id,operation:request.operation,digest:serviceRequestDigest(request),status:200,payload:JSON.stringify(payload),...over};
  for(const event of wrapServiceReply(response,key,request.reply))via.publish(event);
 };
 relay.changes.on("event",event=>{const opened=openService(event,key);if(!opened)return;const request=assembly.add(opened.author,opened.part);if(request)requests.push(request);});
 return {relay,key,channel,requests,reply,async close(){channel.close();key.fill(0);await relay.close();}};
}

test("installed Tor replaces the Arket endpoint and retains public relays through the proxy",async t=>{
 const onion=`wss://${"a".repeat(56)}.onion/relay`,ordinary="wss://relay.example/";
 const replicas=["wss://relay.primal.net/","wss://relay.ditto.pub/"];
 const torRelays=[onion,...replicas];
 const config={network:NETWORK,coordinator:COORDINATOR,service:"0".repeat(64),relays:[ordinary,...replicas]};
 t.mock.method(globalThis,"fetch",async()=>Response.json({...config,torRelays}));
 for(const base of ["tauri://localhost/","https://tauri.localhost/","https://app.example/"]){
  assert.deepEqual(await fetchServiceConnection(base,true),{...config,relays:torRelays});
  assert.deepEqual(await fetchServiceConnection(base),config);
 }
});

test("a Tor-only installed descriptor has no Direct route",async t=>{
 const torRelays=[`wss://${"a".repeat(56)}.onion/relay`];
 t.mock.method(globalThis,"fetch",async()=>Response.json({network:NETWORK,coordinator:COORDINATOR,service:"0".repeat(64),relays:[],torRelays}));
 assert.deepEqual((await fetchServiceConnection("https://tauri.localhost/",true)).relays,torRelays);
 await assert.rejects(fetchServiceConnection("https://tauri.localhost/"),/No coordinator relay/);
});

test("every installed Tor shell can select a certificate-free onion coordinator",async t=>{
 const onion=`ws://${"a".repeat(56)}.onion/relay`;
 const base="tauri://localhost/",relays=["wss://relay.example/"];
 let torRelays=[onion];
 t.mock.method(globalThis,"fetch",async()=>Response.json({network:NETWORK,coordinator:COORDINATOR,service:"0".repeat(64),relays,torRelays}));
 assert.deepEqual((await fetchServiceConnection(base,true)).relays,[onion]);
 assert.deepEqual((await fetchServiceConnection(base,false)).relays,relays);
 torRelays=["ws://relay.example/"];
 await assert.rejects(fetchServiceConnection(base,true),/v3 onion/);
});

test("a saved onion backup never opens a socket outside Tor",async ()=>{
 const onion=`ws://${"a".repeat(56)}.onion/relay`;
 let opened=false;
 class UnexpectedSocket {
  constructor(){opened=true;throw new Error("Unexpected socket");}
 }
 const pool=new WalletRelayPool("recovery",UnexpectedSocket as unknown as typeof WebSocket);
 for(const route of [onion,onion.replace("ws:", "wss:"),onion.replace("ws:", "wss:").replace(".onion/", ".onion./")])
  await assert.rejects(pool.ensureRelay(route),/requires Tor mode/);
 assert.equal(opened,false);
});

test("an onion site prefers its advertised same-origin relay without platform metadata",async t=>{
 const host=`${"b".repeat(56)}.onion`,onion=`wss://${"a".repeat(56)}.onion/relay`,ordinary="wss://relay.example/";
 let relays=[ordinary,"/relay",onion];
 t.mock.method(globalThis,"fetch",async()=>Response.json({network:NETWORK,coordinator:COORDINATOR,service:"0".repeat(64),relays}));
 assert.deepEqual((await fetchServiceConnection(`https://${host}/market`)).relays,[`wss://${host}/relay`,onion]);
 assert.deepEqual((await fetchServiceConnection(`http://${host}/market`)).relays,[`ws://${host}/relay`,onion]);
 assert.deepEqual((await fetchServiceConnection("https://app.example/")).relays,[ordinary,"wss://app.example/relay"]);
 relays=[ordinary];
 await assert.rejects(fetchServiceConnection(`https://${host}/market`,true),/installed Tor/);
 relays=[`//${host}/relay`];
 await assert.rejects(fetchServiceConnection("https://app.example/"),/Invalid same-origin service relay route/);
});

test("a missing or malformed installed Tor set never selects the public Direct list",async t=>{
 const relays=["wss://relay.example/"];
 let torRelays:unknown;
 t.mock.method(globalThis,"fetch",async()=>Response.json({network:NETWORK,coordinator:COORDINATOR,service:"0".repeat(64),relays,torRelays}));
 for(torRelays of [undefined,null,[],{},relays[0],[relays[0],relays[0]],[relays[0],"ws://unsafe.example"],
     ["wss://127.0.0.1/"],["ws://bad.onion/"],[relays[0]+"?"],["wss://relay.example:0/"]])
   await assert.rejects(fetchServiceConnection("https://tauri.localhost/",true));
 torRelays=relays;
 assert.deepEqual((await fetchServiceConnection("https://tauri.localhost/",true)).relays,relays);
});

test("the wallet pool retires a shared timed-out socket once before retry",async()=>{
 const sockets:{closed:number}[]=[];
 class HeldSocket {
  static CLOSING=2;static CLOSED=3;
  readyState=0;closed=0;
  constructor(){sockets.push(this);}
  close(){this.closed++;this.readyState=HeldSocket.CLOSED;}
 }
 const pool=new WalletRelayPool("coordinator",HeldSocket as unknown as typeof WebSocket);
 const url="wss://fixture.invalid";
 await Promise.all([10,10].map(async connectionTimeout=>{
  await assert.rejects(pool.ensureRelay(url,{connectionTimeout}));
 }));
 assert.deepEqual(sockets.map(s=>s.closed),[1]);
 await assert.rejects(pool.ensureRelay(url,{connectionTimeout:10}));
 assert.deepEqual(sockets.map(s=>s.closed),[1,1]);
});

test("Tor preconnection is read-only and reports readiness only after live EOSE",async()=>{
 const relay=await relayFixture({stallHandshake:true}),seen:boolean[]=[];
 const pool=new SimplePool({enablePing:false,enableReconnect:false});
 const channel=new CoordinatorChannel({network:NETWORK,coordinator:COORDINATOR,service:getPublicKey(generateSecretKey()),relays:[relay.url]},pool,true,ready=>seen.push(ready));
 try{
  await until(()=>relay.handshakeAttempts===1);
  assert.equal(seen.length,0);assert.equal(relay.writes.length,0);
  relay.resumeHandshakes();await until(()=>seen[0]===true);
  assert.equal(relay.connections,1);assert.equal(relay.writes.length,0);
  const stop=new AbortController();
  const refused=assert.rejects(channel.call("configuration",{},stop.signal));
  try{await until(()=>relay.writes.length===1);}finally{stop.abort();}
  await refused;assert.equal(relay.connections,1);
  relay.disconnect();await until(()=>seen.at(-1)===false);
  await until(()=>seen.length===3,3000);
  assert.deepEqual(seen,[true,false,true]);
  assert.equal(relay.connections,2);assert.equal(relay.writes.length,1);
 }finally{channel.close();await relay.close();}
});

test("closing a backup reader leaves the service pool and exact requests working",async()=>{
 const f=await fixture(),extra=await relayFixture();
 const key=generateSecretKey(),replicas=new RecoveryReplicas([f.relay.url,extra.url],key);
 const stop=replicas.watch(()=>{});
 try{
  await until(()=>f.relay.activeSockets===2);stop();replicas.close();
  await until(()=>f.relay.activeSockets===1);
  const attempt=f.channel.prepare("configuration",{}),pending=f.channel.send(attempt,AbortSignal.timeout(1500));
  await until(()=>f.requests.length===1);f.reply(f.requests[0]!,{survived:true});
  assert.equal((await pending).payload,'{"survived":true}');assert.equal(new Set(f.relay.writes).size,attempt.seals.length);
 }finally{stop();replicas.close();key.fill(0);await f.close();await extra.close();}
});

test("resume retains one cursor follow-up during an interrupted read and keeps its committed cursor",async()=>{
 const f=await fixture();let changes=0;
 const warmup=f.channel.call("configuration");await until(()=>f.requests.length===1);f.reply(f.requests[0]!,{});await warmup;
 const stop=f.channel.observe("4",()=>changes++,()=>{});
 try{
  await until(()=>f.requests.length===2);f.reply(f.requests[1]!,{events:[],cursor:"4",more:false});await wait(50);
  const before=f.requests.length;f.channel.resume();await until(()=>f.requests.length>before);
  const held=f.requests.at(-1)!;
  for(let i=0;i<10;i++)f.channel.resume();
  f.reply(held,{code:"unavailable"},{status:503});await until(()=>f.requests.length===before+2);
  const followup=f.requests.at(-1)!;assert.equal(JSON.parse(followup.payload).after,"4");
  f.reply(followup,{events:[{seq:"5",change:{kind:"chat_changed",trade_id:crypto.randomUUID()}}],cursor:"5",more:false});
  await until(()=>changes===1);await wait(50);assert.equal(f.requests.length,before+2);
 }finally{stop();await f.close();}
});

test("verified application reply releases a request while relay acknowledgement is lost",async()=>{
 const f=await fixture();f.relay.loseAcks=true;
 try{
  const started=performance.now(),request=f.channel.prepare("configuration",{}),result=f.channel.send(request,AbortSignal.timeout(1500));
  await until(()=>f.requests.length===1);f.reply(f.requests[0]!,{fixture:true});
  assert.equal((await result).status,200);assert.ok(performance.now()-started<1500);
 }finally{await f.close();}
});

async function readyRoutes(){
 const alternate=await relayFixture(),f=await fixture([alternate.url]);
 const requests:ServiceRequest[]=[],assembly=new RequestAssembly();
 alternate.changes.on("event",event=>{
  const opened=openService(event,f.key);if(!opened)return;
  const request=assembly.add(opened.author,opened.part);if(request)requests.push(request);
 });
 const routes=(f.channel as unknown as {routes:Map<string,{ready?:boolean}>}).routes;
 await until(()=>[...routes.values()].every(route=>route.ready));
 const prepare=()=>f.channel.prepare("command",{text:"x".repeat(24000)});
 return {...f,alternate,otherRequests:requests,prepare,async close(){await f.close();await alternate.close();}};
}

test("large actions use one ready uplink and accept the verified reply on another, while retries use both",async()=>{
 const f=await readyRoutes();
 try{
  f.relay.loseAcks=true;
  const attempt=f.prepare();
  assert.ok(attempt.seals.length>1);
  const pending=f.channel.send(attempt);
  await until(()=>f.requests.length===1);
  f.reply(f.requests[0]!,{accepted:true},{},f.alternate);
  assert.equal((await pending).payload,'{"accepted":true}');
  assert.equal(f.alternate.writes.length,0);
  const retry=f.channel.send(attempt);
  await until(()=>f.requests.length===2&&f.otherRequests.length===1);
  assert.deepEqual(f.otherRequests[0],f.requests[0]);
  f.reply(f.requests[1]!,{accepted:true});
  await retry;
 }finally{await f.close();}
});

for(const operation of ["writer","authorize"] as const)
test(`a slow verified ${operation} reply gives the next multipart upload time before failover`,async t=>{
 const f=await readyRoutes();
 try{
  // An authorization precedes a draft, a writer claim precedes funding.
  // Neither small exchange should make the next upload race itself.
  let now=performance.now(),copies=0;
  t.mock.method(performance,"now",()=>now);
  const first=f.channel.call(operation,operation==="writer"?{text:"x".repeat(3000)}:{});
  const mirrored=operation==="authorize"?1:0;
  await until(()=>f.requests.length===1&&f.otherRequests.length===mirrored);
  now+=1650;
  f.reply(f.requests[0]!,{accepted:true});
  await first;
  const alternate=await f.channel.pool.ensureRelay(f.alternate.url);
  const send=alternate.send.bind(alternate);
  alternate.send=async frame=>{if(JSON.parse(frame)[0]==="EVENT")copies++;return send(frame);};
  t.mock.timers.enable({apis:["setTimeout"]});
  const attempt=f.prepare(),next=f.channel.send(attempt);
  void next.catch(()=>{});
  t.mock.timers.tick(5400);
  assert.equal(copies,0);
  t.mock.timers.tick(600);
  assert.ok(copies>0,"still fail over if the reply never comes");
  t.mock.timers.reset();
  await until(()=>f.otherRequests.length===mirrored+1);
  assert.equal(copies,attempt.seals.length);
  f.reply(f.otherRequests[mirrored]!,{accepted:true},{},f.alternate);
  assert.equal((await next).status,200);
 }finally{await f.close();}
});

for(const failure of ["disconnect","silent","revoked"] as const)
test(`large action on a ${failure} route preserves the exact request and checks authority before failover`,async()=>{
 const f=await readyRoutes();
 try{
  const attempt=f.prepare();
  let revoked=false;
  const pending=f.channel.send(attempt,undefined,()=>{if(revoked)throw new Error("Device authority changed.");});
  void pending.catch(()=>{});
  await until(()=>f.requests.length===1);
  revoked=failure==="revoked";
  if(failure!=="silent")f.relay.disconnect();
  if(revoked){
   await assert.rejects(pending,/authority changed/);
   assert.equal(f.alternate.writes.length,0);
   return;
  }
  await until(()=>f.otherRequests.length===1,failure==="silent"?6000:1500);
  assert.deepEqual(f.otherRequests[0],f.requests[0]);
  f.reply(f.otherRequests[0]!,{accepted:true},{},f.alternate);
  assert.equal((await pending).status,200);
  assert.equal(f.alternate.writes.length,attempt.seals.length);
  if(failure==="silent"){
   const next=f.channel.send(f.prepare());
   await until(()=>f.otherRequests.length===2);
   f.reply(f.otherRequests[1]!,{accepted:true},{},f.alternate);
   await next;
   assert.equal(f.relay.writes.length,attempt.seals.length,"skip the silent uplink on the next action");
  }
 }finally{await f.close();}
});

test("a fresh request leaves expiry headroom for a fast client clock",async t=>{
 const f=await fixture();
 try{
  // Sign and seal at the client's clock; validate the actual wire parts at
  // the receiver's clock through the same expiry check as normal delivery.
  const now=Date.now;
  const skew=t.mock.method(Date,"now",()=>now()+2000);
  const attempt=(()=>{try{return f.channel.prepare("configuration",{});}finally{skew.mock.restore();}})();
  const pending=f.channel.send(attempt,AbortSignal.timeout(1500));
  const respond=until(()=>f.requests.length===1).then(()=>{
   assert.equal(f.requests[0]!.expires,attempt.request.expires);
   f.reply(f.requests[0]!,{});
  });
  const [reply]=await Promise.all([pending,respond]);
  assert.equal(reply.status,200);
 }finally{await f.close();}
});

test("a silent live gap recovers a stored command reply without resending the command",async()=>{
 const f=await fixture();
 try{
  // Establish the live subscription before simulating a missed wrapper.
  const warm=f.channel.call("configuration");
  await until(()=>f.requests.length===1);f.reply(f.requests[0]!,{});await warm;
  const attempt=f.channel.prepare("command",{}),request=attempt.request;
  const result=f.channel.send(attempt,AbortSignal.timeout(8500));
  await until(()=>f.requests.length===2);
  const response:ServiceResponse={protocol:"arket.service.v1",network:NETWORK,service:request.service,
    id:request.id,operation:request.operation,digest:serviceRequestDigest(request),status:200,payload:JSON.stringify("x".repeat(50000))};
  const events=wrapServiceReply(response,f.key,request.reply);
  assert.ok(events.length>1);
  for(const [i,event] of events.entries()){
   if(i===1)f.relay.records.set(event.id,event);
   else f.relay.publish(event);
  }
  assert.equal((await result).payload,response.payload);
  assert.equal(f.requests.length,2);
  assert.equal(f.relay.reads.filter(filter=>filter["#X"]?.includes(replyToken(request.id,1))).length,1);
 }finally{await f.close();}
});

test("an exact or restored retry reads the retained reply when native-style duplicates are not broadcast",async()=>{
 const f=await fixture(),attempt=f.channel.prepare("configuration",{});
 try{
  const sent=f.channel.send(attempt,AbortSignal.timeout(1500));
  await until(()=>f.requests.length===1);f.reply(f.requests[0]!,{retained:true});
  assert.equal((await sent).status,200);
  const replies=[...f.relay.records.values()].filter(event=>openService(event,f.channel.secret,f.channel.connection.service)?.part.r===attempt.request.id);
  f.relay.beforeRead=async filter=>{if(filter["#X"]?.includes(replyToken(attempt.request.id,0)))for(const event of replies)f.relay.publish(event);};
  const ids=new Set(f.relay.writes);
  f.relay.beforeMessage=async message=>message[0]==="EVENT"&&ids.has((message[1] as {id:string}).id)?false:undefined;
  const before=f.requests.length;
  assert.equal((await f.channel.send(attempt,AbortSignal.timeout(1500))).payload,'{"retained":true}');
  const restored=restoreServiceAttempt(savedServiceAttempt(attempt),{},f.channel.publicKey);
  assert.equal((await f.channel.send(restored,AbortSignal.timeout(1500))).payload,'{"retained":true}');
  assert.ok(f.requests.slice(before).every(request=>JSON.stringify(request)===JSON.stringify(attempt.request)),"fresh delivery keeps the authenticated request unchanged");
 }finally{await f.close();}
});

test("reply authentication binds service, operation, digest and current pending request",async()=>{
 const f=await fixture();
 try{
  const attempt=f.channel.prepare("configuration",{}),result=f.channel.send(attempt,AbortSignal.timeout(3000));
  await until(()=>f.requests.length===1);const request=f.requests[0]!;
  let finished=false;void result.then(()=>finished=true);
  for(const over of [{network:"mainnet" as ServiceResponse["network"]},{service:getPublicKey(generateSecretKey())},{digest:"0".repeat(64)},{operation:"admin"},{id:crypto.randomUUID()}])f.reply(request,{},over);
  const forged:ServiceResponse={protocol:"arket.service.v1",network:"mutinynet",service:f.channel.connection.service,id:request.id,operation:request.operation,digest:serviceRequestDigest(request),status:200,payload:"{}"};
  for(const e of wrapServiceReply(forged,generateSecretKey(),request.reply))f.relay.publish(e);
  await wait(60);assert.equal(finished,false);
  await assert.rejects(f.channel.send(attempt),/already awaiting/);
  f.reply(request,{correct:true});assert.equal((await result).payload,'{"correct":true}');
  const saved=savedServiceAttempt({...attempt,request:{...attempt.request,session:"private-session"}});
  assert.ok(!JSON.stringify(saved).includes("private-session"));assert.equal(saved.sessionBinding,digest("private-session"));
  assert.deepEqual(restoreServiceAttempt(saved,{},f.channel.publicKey).seals,attempt.seals);
 }finally{await f.close();}
});

function replyFixture(payload:unknown):ServiceResponse{
 return {protocol:"arket.service.v1",network:NETWORK,service:"a".repeat(64),id:crypto.randomUUID(),
   operation:"configuration",digest:"b".repeat(64),status:200,payload:JSON.stringify(payload)};
}

test("multipart service admission reserves completion capacity and resumes deferred groups",()=>{
 const key=generateSecretKey(),receiver=generateSecretKey(),pub=getPublicKey(receiver);
 const values=Array.from({length:3},(_,i)=>replyFixture({i,text:"x".repeat(70000)}));
 const groups=values.map(value=>wrapServiceReply(value,key,pub).map(e=>openService(e,receiver,getPublicKey(key))!));
 const max=groups[0]!.length,bound=max*16000,assembly=new ServiceAssembly(bound);let completed=0,refused=0;
 for(let pass=0;pass<3;pass++)for(let i=max-1;i>=0;i--)for(const group of groups){if(!group.length)continue;try{const part=group[i];if(!part)continue;const value=assembly.add(part.author,part.part);if(value){assert.deepEqual(value,values[completed]);completed++;group.length=0;}}catch(error){assert.ok(error instanceof ServiceBackpressure);refused++;}}
 assert.equal(completed,3);assert.ok(refused>0);key.fill(0);receiver.fill(0);
});

test("a complete reply needs no multipart reservation and expired groups have no missing positions", t=>{
 const key=generateSecretKey(),receiver=generateSecretKey(),pub=getPublicKey(receiver);
 const packets=(value:ServiceResponse)=>wrapServiceReply(value,key,pub).map(e=>openService(e,receiver,getPublicKey(key))!);
 const full=replyFixture({value:"x".repeat(40000)}),small=replyFixture({ok:true});
 const group=packets(full),first=group[0]!,packet=packets(small)[0]!;
 const assembly=new ServiceAssembly(group.length*16000);
 assert.equal(assembly.add(first.author,first.part),undefined);
 assert.deepEqual(assembly.add(packet.author,packet.part),small);
 assert.equal(assembly.missing(first.author,full.id).length,group.length-1);
 t.mock.timers.enable({apis:["Date"],now:(first.part.e+1)*1000});
 assert.deepEqual(assembly.missing(first.author,full.id),[]);
});

const multipart={text:"x".repeat(16000)};
function replyParts(f:Awaited<ReturnType<typeof fixture>>,request:ServiceRequest){
 const value={...replyFixture(multipart),id:request.id,operation:request.operation,service:request.service,digest:serviceRequestDigest(request)};
 const packets=wrapServiceReply(value,f.key,request.reply);
 assert.equal(packets.length,2);
 return packets;
}

for(const operation of ["receipt","writer"] as const)test(`cancelling a ${operation} attempt resumes a blocked reply without resending`,async()=>{
 const f=await fixture(),abort=new AbortController();
 f.channel["assembly"]=new ServiceAssembly(2*16000);
 const pending=operation==="receipt"
   ?tradeCommands(deriveKeys(newPhrase()),"01".repeat(32),{access:async()=>f.channel}).call("receipt",{},abort.signal)
   :f.channel.withAttempt("writer",{},send=>send(abort.signal));
 const rejected=assert.rejects(pending,{name:"AbortError"});
 try{
  await until(()=>f.requests.length===1);
  f.relay.publish(replyParts(f,f.requests[0]!)[0]!);
  const blocked=f.channel.call("listing",{},AbortSignal.timeout(4000));
  const result=assert.doesNotReject(async()=>assert.deepEqual(await blocked,multipart));
  await until(()=>f.requests.length===2);
  const second=f.requests[1]!;
  f.reply(second,multipart);
  // A complete single packet can still pass and trigger a deferred read.
  const control=f.channel.call("configuration",{});
  await until(()=>f.requests.length===3);
  f.reply(f.requests[2]!,{});
  await control;
  await until(()=>f.relay.reads.some(filter=>filter["#X"]?.includes(replyToken(second.id,0))));
  abort.abort();
  await rejected;
  await result;
  assert.equal(f.requests.length,3);
 }finally{abort.abort();await f.close();}
});

test("a saved command retry needs only the remaining reply packet",async()=>{
 const f=await fixture(),abort=new AbortController();
 const attempt=f.channel.prepare("command",{}),saved=savedServiceAttempt(attempt);
 const rejected=assert.rejects(f.channel.send(attempt,abort.signal),{name:"AbortError"});
 try{
  await until(()=>f.requests.length===1);
  const [first,last]=replyParts(f,f.requests[0]!);
  f.relay.publish(first!);
  const control=f.channel.call("configuration",{});
  await until(()=>f.requests.length===2);
  f.reply(f.requests[1]!,{});
  await control;
  abort.abort();
  await rejected;
  f.relay.records.delete(first!.id);
  f.relay.records.set(last!.id,last!);
  const result=await f.channel.sendSaved("command",{},saved,async()=>assert.fail("replaced saved attempt"),()=>{});
  assert.deepEqual(JSON.parse(result.payload),multipart);
  assert.ok(f.relay.reads.some(filter=>filter["#X"]?.includes(replyToken(attempt.request.id,1))));
 }finally{abort.abort();await f.close();}
});

test("a change page cannot move backwards, replay out of order, or ask for the same page forever",async()=>{
 const f=await fixture();
 const change={kind:"chat_changed",trade_id:crypto.randomUUID()};
 const errors:Error[]=[],accepted:string[]=[];
 const stop=f.channel.observe("4",e=>accepted.push(e.trade_id),err=>{if(err)errors.push(err);});
 try{
  const invalid=[
   {events:[{seq:"5",change},{seq:"7",change}],cursor:"6",more:false},
   {events:[{seq:"6",change},{seq:"5",change}],cursor:"6",more:false},
   {events:[],cursor:"4",more:true},
   {events:[],cursor:"3",more:false},
   {events:[{seq:"5",change}],cursor:"5",more:"false"},
  ];
  for(const [i,page] of invalid.entries()){
   if(i)f.channel.resume();
   await until(()=>f.requests.length>i);
   assert.equal(JSON.parse(f.requests[i]!.payload).after,"4");
   f.reply(f.requests[i]!,page);
   await until(()=>errors.length>i||accepted.length>0||f.requests.length>i+1);
   assert.deepEqual(accepted,[]);
   assert.equal((errors[i] as {code?:string})?.code,"invalid_cursor");
  }
  f.channel.resume();
  await until(()=>f.requests.length>invalid.length);
  f.reply(f.requests.at(-1)!,{events:[{seq:"5",change}],cursor:"9",more:false});
  await until(()=>accepted.length===1);
 }finally{stop();await f.close();}
});

test("an idle market defers more pages and resumes at the last verified cursor",async()=>{
 const f=await fixture();
 let idle=false,states=0,events=0;
 const stop=f.channel.observe("4",()=>events++,()=>states++,()=>idle);
 try{
  await until(()=>f.requests.length===1);
  idle=true;
  f.reply(f.requests[0]!,{events:[{seq:"5",change:{kind:"chat_changed",trade_id:crypto.randomUUID()}}],cursor:"5",more:true});
  await until(()=>states===1);
  for(let i=0;i<4;i++)f.channel.resume();
  await wait(80);
  assert.equal(f.requests.length,1);
  assert.equal(events,1);
  idle=false;
  f.channel.resume();
  await until(()=>f.requests.length===2);
  assert.equal(JSON.parse(f.requests[1]!.payload).after,"5");
  f.reply(f.requests[1]!,{events:[{seq:"6",change:{kind:"chat_changed",trade_id:crypto.randomUUID()}}],cursor:"6",more:false});
  await until(()=>states===2);
  assert.equal(events,2);
 }finally{stop();await f.close();}
});

test("a hint arriving during a failed cursor read retains one immediate follow-up",async()=>{
 const f=await fixture();let states=0,events=0;
 try{
  const stop=f.channel.observe("0",()=>events++,()=>states++);
  await until(()=>f.requests.length===1);
  const hint:ServiceResponse={protocol:"arket.service.v1",network:"mutinynet",service:f.channel.connection.service,id:"",operation:"hint",digest:"",status:200,payload:"null"};
  for(const e of wrapServiceReply(hint,f.key,f.channel.publicKey))f.relay.publish(e);
  await wait(30);f.reply(f.requests[0]!,{code:"unavailable",message:"Fixture read failed"},{status:503});
  await until(()=>f.requests.length===2);f.reply(f.requests[1]!,{events:[{seq:"1",change:{kind:"chat_changed",trade_id:crypto.randomUUID()}}],cursor:"1",more:false});
  await until(()=>events===1);assert.equal(states,2);stop();
 }finally{await f.close();}
});

test("close during an exact reply read rejects the owner and ignores the late result",async()=>{
 const f=await fixture();let release!:()=>void,entered!:()=>void,reads=0;
 const gate=new Promise<void>(resolve=>release=resolve),started=new Promise<void>(resolve=>entered=resolve);
 f.relay.beforeRead=async filter=>{if(filter["#X"]){reads++;entered();await gate;}};
 try{
  const attempt={...f.channel.prepare("configuration",{}),retry:true as const},pending=f.channel.send(attempt);const rejected=assert.rejects(pending,/session closed/);
  await started;f.channel.close();release();await rejected;
  if(f.requests[0])f.reply(f.requests[0],{late:true});await wait(50);assert.equal(reads,1);
 }finally{release();await f.close();}
});

test("closing the channel cancels cursor observation without publishing a stale failure",async()=>{
 const f=await fixture();let states=0;
 const stop=f.channel.observe("0",()=>assert.fail("closed observation published an event"),()=>states++);
 try{
  await until(()=>f.requests.length===1);f.channel.close();await wait(40);
  assert.equal(states,0,"a closed session cannot publish an observation failure");
 }finally{stop();await f.close();}
});

for(const allAcksLost of [false,true])
test(`multipart Go replies complete while ${allAcksLost?"all three":"two"} relays lose acknowledgements`,{skip:!process.env.ARKET_TEST_DATABASE_URL},async()=>{
 const {boardingFixture}=await import("../../test/boarding-fixture"),{tradeCryptoFixture}=await import("../../test/trade-fixture");
 const {SingleKey}=await import("@arkade-os/sdk"),{signTrade}=await import("./keys");
 const one=await relayFixture(),two=await relayFixture();one.loseAcks=two.loseAcks=true;
 const network=await boardingFixture({extraServiceRelays:[one.url,two.url]});
 if(allAcksLost)network.loseServiceAcks();
 const trade=await tradeCryptoFixture("buyer",undefined,undefined,SingleKey.fromPrivateKey(network.arbiterKey.slice()));
 const connection=await(await fetch(network.url+"/service.json")).json(),channel=new CoordinatorChannel(connection);
 try{
  const padding="café 日本語 ".repeat(12000);trade.trade.details=JSON.stringify({...trade.data,transportFixture:padding});await network.installTrade(trade.trade,{fundOutputs:false});
  const actor=trade.buyerMember.actor,challenge=await channel.call<{nonce:string}>("challenge");
  const session=await channel.call<{token:string}>("authenticate",{nonce:challenge.nonce,public_key:actor,signature:signTrade(channelSessionBytes(challenge.nonce,actor,channel.publicKey),trade.buyer,trade.trade.id)});channel.session=session.token;
  const started=performance.now(),result=await channel.call<{details:string}>("trade",{id:trade.trade.id},AbortSignal.timeout(12000));
  assert.equal(JSON.parse(result.details).transportFixture,padding);
  console.info(JSON.stringify({fixture:"three relay multipart Go reply",unacknowledgingRelays:allAcksLost?3:2,utf8Bytes:new TextEncoder().encode(padding).length,elapsedMs:performance.now()-started,live:false}));
 }finally{channel.close();trade.close();await network.close();await one.close();await two.close();}
});


test("a silently lost cursor reply times out and catches up without another hint",{timeout:26000},async()=>{
 const f=await fixture();let states=0,events=0;
 const stop=f.channel.observe("0",()=>events++,()=>states++);
 try{
  await until(()=>f.requests.length===1);
  await wait(20100);
  await until(()=>states===1);
  await wait(1100);
  await until(()=>f.requests.length>=2);
  assert.equal(JSON.parse(f.requests[1]!.payload).after,"0");
  f.reply(f.requests[1]!,{events:[{seq:"1",change:{kind:"trade_changed",trade_id:crypto.randomUUID()}}],cursor:"1",more:false});
  await until(()=>events===1);
  assert.equal(states,2);
 }finally{stop();await f.close();}
});

test("all lost relay acknowledgements still publish every multipart request part",async()=>{
 const f=await fixture();f.relay.loseAcks=true;
 try{
  const attempt=f.channel.prepare("command",{text:"x".repeat(80000)});
  assert.ok(attempt.seals.length>=7);
  const pending=f.channel.send(attempt,AbortSignal.timeout(2500));
  void pending.catch(()=>{});
  await until(()=>f.requests.length===1);
  f.reply(f.requests[0]!,{accepted:true});
  assert.equal((await pending).payload,'{"accepted":true}');
  assert.equal(new Set(f.relay.writes).size,attempt.seals.length);
  const retry=f.channel.send(attempt,AbortSignal.timeout(2500));void retry.catch(()=>{});
  await until(()=>f.requests.length===2);
  f.reply(f.requests[1]!,{accepted:true});
  await retry;
  assert.equal(new Set(f.relay.writes).size,attempt.seals.length*2);
 }finally{await f.close();}
});

test("aborted multipart publication stops before revealing another part",async()=>{
 const f=await fixture(),abort=new AbortController();
 let disclosed=0;
 try{
  const attempt=f.channel.prepare("command",{text:"x".repeat(80000)});
  await assert.rejects(f.channel.send(attempt,abort.signal,()=>{if(++disclosed===3){abort.abort();throw new Error("session changed");}}));
  await wait(40);
  assert.ok(f.relay.writes.length<=2);
 }finally{await f.close();}
});

test("stopping an observation cancels its scheduled retry and preserves the last cursor",async()=>{
 const f=await fixture();let states=0;
 const stop=f.channel.observe("7",()=>assert.fail("unexpected change"),()=>states++);
 try{
  await until(()=>f.requests.length===1);
  f.reply(f.requests[0]!,{code:"unavailable",message:"temporarily unavailable"},{status:503});
  await until(()=>states===1);
  stop();await wait(40);
  const stoppedReads=f.requests.length;
  await wait(1100);
  assert.equal(f.requests.length,stoppedReads);
  assert.equal(JSON.parse(f.requests[0]!.payload).after,"7");
 }finally{stop();await f.close();}
});

test("a definitive expired session releases the observer without retrying it",async()=>{
 const f=await fixture();let code="";
 const stop=f.channel.observe("3",()=>assert.fail("unauthenticated change"),error=>{code=(error as {code?:string})?.code??"";});
 try{
  await until(()=>f.requests.length===1);
  f.reply(f.requests[0]!,{code:"session_required",message:"Reconnect"},{status:401});
  await until(()=>code==="session_required");await wait(1100);
  assert.equal(f.requests.length,1);
 }finally{stop();await f.close();}
});


test("two relays coalesce login and actor grants, including exact lost-reply retries",{skip:!process.env.ARKET_TEST_DATABASE_URL},async()=>{
 const {boardingFixture}=await import("../../test/boarding-fixture");
 const {ed25519}=await import("@noble/curves/ed25519.js");
 const extra=await relayFixture(),network=await boardingFixture({extraServiceRelays:[extra.url]});
 const connection=await(await fetch(network.url+"/service.json")).json(),channel=new CoordinatorChannel(connection);
 const statuses=new Map<string,Set<number>>(),replies=new ServiceAssembly();
 let lostLogin="",droppingLogin=true;
 extra.beforeMessage=async message=>{
  if(message[0]!=="EVENT")return;
  const opened=openService(message[1] as import("nostr-tools/pure").Event,channel.secret,connection.service);
  if(!opened)return;
  const response=replies.add(opened.author,opened.part) as ServiceResponse|undefined;
  if(response){
   if(response.id===lostLogin&&droppingLogin)return false;
   const seen=statuses.get(response.id)??new Set<number>();seen.add(response.status);statuses.set(response.id,seen);
  }
 };
 let committed!:()=>void;
 const loginCommitted=new Promise<void>(resolve=>committed=resolve);
 network.serviceHook(async(request,phase)=>{
  if(phase==="reply"&&["authenticate","authorize"].includes(request.operation)){
   if(request.id===lostLogin&&droppingLogin){committed();return false;}
   await wait(350);
  }
 });
 try{
  const secret=ed25519.utils.randomSecretKey(),actor=hex(ed25519.getPublicKey(secret));
  const challenge=await channel.call<{nonce:string}>("challenge");
  const attempt=channel.prepare("authenticate",{nonce:challenge.nonce,public_key:actor,signature:hex(ed25519.sign(channelSessionBytes(challenge.nonce,actor,channel.publicKey),secret))});
  lostLogin=attempt.request.id;
  const abort=new AbortController(),firstRead=channel.send(attempt,abort.signal);
  const interrupted=assert.rejects(firstRead);
  await loginCommitted;abort.abort();await interrupted;droppingLogin=false;
  const first=await channel.send(attempt);assert.equal(first.status,200);
  channel.session=JSON.parse(first.payload).token;
  const repeated=await channel.send(attempt);assert.equal(repeated.payload,first.payload);
  const grant=ed25519.utils.randomSecretKey(),persona=hex(ed25519.getPublicKey(grant)),proof=await channel.call<{nonce:string}>("challenge");
  const authorize=channel.prepare("authorize",{nonce:proof.nonce,public_key:persona,signature:hex(ed25519.sign(sessionActorBytes(proof.nonce,actor,persona),grant))});
  const accepted=await channel.send(authorize);assert.equal(accepted.status,204);
  assert.equal((await channel.send(authorize)).status,204);
  await wait(400);
  assert.deepEqual([...statuses.get(attempt.request.id)??[]],[200]);
  assert.deepEqual([...statuses.get(authorize.request.id)??[]],[204]);
  const {payload,digest:_digest,...fields}=attempt.request;
  const changed=sealServiceRequest({...fields,session:"changed"},JSON.parse(payload),channel.secret);
  const refused=await channel.send({...attempt,...changed},AbortSignal.timeout(1500));
  assert.equal(refused.status,409);
  assert.equal(JSON.parse(refused.payload).code,"request_conflict");
 }finally{
  // Retire the relay probe before closing the channel clears its key. The
  // coordinator can still publish an in-flight duplicate during teardown.
  extra.beforeMessage=undefined;
  channel.close();await network.close();await extra.close();
 }
});


test("concurrent multipart requests retain a usable small control read under ACK loss",{skip:!process.env.ARKET_TEST_DATABASE_URL},async()=>{
 const {boardingFixture}=await import("../../test/boarding-fixture");
 const f=await boardingFixture();f.loseServiceAcks();
 const channel=new CoordinatorChannel(await(await fetch(f.url+"/service.json")).json());
 let release!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;});
 try{
  await until(()=>f.serviceRelay.reads.some(filter=>filter["#p"]?.includes(channel.publicKey)),6000);
  const attempts=Array.from({length:3},()=>channel.prepare("configuration",{padding:"x".repeat(80000)}));
  // Hold each upload after its first real frame. Control must progress while
  // all three writes are outstanding, even when no relay OK ever arrives.
  const relay=await channel.pool.ensureRelay(f.serviceRelay.url),send=relay.send.bind(relay);
  let frames=0;
  relay.send=async frame=>{
   const hold=JSON.parse(frame)[0]==="EVENT"&&++frames<=attempts.length;
   await send(frame);
   if(hold)await held;
  };
  const started=performance.now();
  const uploads=Promise.all(attempts.map(attempt=>channel.send(attempt)));
  const control=async()=>{
   await until(()=>f.serviceRelay.records.size===attempts.length,5000);
   const small=await channel.call<{fixture:boolean}>("configuration",{},AbortSignal.timeout(3000));
   assert.equal(small.fixture,true);
   assert.equal(f.serviceCalls.length,1,"the control request must finish first");
  };
  const [large]=await Promise.all([uploads,control().finally(release)]);
  for(const result of large)assert.equal(result.status,200);
  assert.equal(f.serviceCalls.filter(call=>call.operation==="configuration").length,4);
  console.info(JSON.stringify({fixture:"concurrent ACK loss",largeRequests:3,requestChars:80000,smallAndLargeObservedMs:performance.now()-started,financialEffects:f.calls.submitArk}));
 }finally{release();channel.close();await f.close();}
});


test("a saved encrypted attempt retains its full session binding on same-session resumption",async()=>{
 const f=await fixture();f.channel.session="session-only-in-memory";
 try{
  const attempt=f.channel.prepare("configuration",{}),saved=savedServiceAttempt(attempt);
  const restored=restoreServiceAttempt(saved,{},f.channel.publicKey);
  assert.equal(savedServiceAttempt(restored).sessionBinding,saved.sessionBinding);
  assert.throws(()=>restoreServiceAttempt(saved,{different:true},f.channel.publicKey),
    error=>walletErrorMessage(error)==="The saved service attempt belongs to different command bytes.");
  assert.throws(()=>restoreServiceAttempt(saved,{},"other-device"),
    error=>walletErrorMessage(error)==="Service session changed. Resume the original command.");
  assert.equal(restored.request.session,undefined);
  const pending=f.channel.send(restored,AbortSignal.timeout(2000));void pending.catch(()=>{});
  await until(()=>f.requests.length===1);f.reply(f.requests[0]!,{restored:true});
  assert.equal((await pending).payload,'{"restored":true}');
 }finally{await f.close();}
});

test("a stalled frame retains only its own route capacity after healthy replies",async()=>{
 const f=await fixture(),extra=await relayFixture();
 const pool=new SimplePool({enablePing:false,enableReconnect:false});
 const channel=new CoordinatorChannel({...f.channel.connection,relays:[f.relay.url,extra.url]},pool);
 let release!:()=>void;
 const held=new Promise<void>(resolve=>release=resolve);
 try{
  const stalled=await pool.ensureRelay(extra.url);await until(()=>extra.connections===1);
  const send=stalled.send.bind(stalled);stalled.send=async frame=>{if(JSON.parse(frame)[0]==="EVENT")await held;return send(frame);};
  // The healthy fixture signs replies for this channel too.
  f.relay.changes.on("event",event=>{
   const opened=openService(event,f.key);if(!opened)return;
   const request=new RequestAssembly().add(opened.author,opened.part);
   if(request?.reply===channel.publicKey)f.reply(request,{});
  });
  for(let i=0;i<40;i++)assert.equal((await channel.send(channel.prepare("configuration",{}),AbortSignal.timeout(2000))).status,200);
  const route=(channel as unknown as {routes:Map<string,{frames:number}>}).routes.get(extra.url)!;
  assert.equal(route.frames,16,"the failed route has a bounded frame budget");
  release();await until(()=>route.frames===0);
  assert.equal((await channel.send(channel.prepare("configuration",{}),AbortSignal.timeout(2000))).status,200);
 }finally{release();channel.close();await f.close();await extra.close();}
});

for(const financial of [false,true])test(`partial Go ${financial?"original command receipt":"read reply"} resumes across seconds and interleaved retries`,{skip:!process.env.ARKET_TEST_DATABASE_URL},async()=>{
 const {boardingFixture}=await import("../../test/boarding-fixture"),{tradeCryptoFixture,reportPaymentFixture}=await import("../../test/trade-fixture");
 const {SingleKey}=await import("@arkade-os/sdk"),{signTrade}=await import("./keys");
 const operator=SingleKey.fromRandomBytes(),network=await boardingFixture({operator});
 const f=await tradeCryptoFixture("buyer",undefined,undefined,SingleKey.fromPrivateKey(network.arbiterKey.slice()),financial,operator);
 const channel=new CoordinatorChannel(await(await fetch(network.url+"/service.json")).json());
 try{
  if(financial)await reportPaymentFixture(f);
  const signed=f.data.paymentReport;
  if(signed){
   f.trade.state="funded";
   delete f.data.paymentReport;
  }
  // A long list of distinct message IDs spans multiple frames even after gzip.
  const ids=Array.from({length:1024},()=>crypto.randomUUID());
  f.trade.details=JSON.stringify({...f.data,disputeTranscript:ids,...(!signed&&{transportFixture:"café 日本語"})});
  await network.installTrade(f.trade,{fundOutputs:false});
  const challenge=await channel.call<{nonce:string}>("challenge");
  channel.session=(await channel.call<{token:string}>("authenticate",{nonce:challenge.nonce,public_key:f.buyerMember.actor,signature:signTrade(channelSessionBytes(challenge.nonce,f.buyerMember.actor,channel.publicKey),f.buyer,f.trade.id)})).token;
  const attempt=signed?channel.prepare("command",signed):channel.prepare("trade",{id:f.trade.id});
  const original:{event:import("nostr-tools/pure").Event;part:NonNullable<ReturnType<typeof openService>>["part"]}[]=[],retry:typeof original=[];
  let second=false;
  const previous=network.serviceRelay.beforeMessage;
  network.serviceRelay.beforeMessage=async message=>{
   if(await previous?.(message)===false)return false;
   if(message[0]!=="EVENT")return;
   const event=message[1] as import("nostr-tools/pure").Event;
   if(!event.tags.some(tag=>tag[0]==="X")||!channel.secret.some(byte=>byte!==0))return;
   const opened=openService(event,channel.secret,channel.connection.service);
   if(!opened||opened.part.r!==attempt.request.id)return;
   const target=second?retry:original;target.push({event,part:opened.part});
   if(!second&&target.length===1)return;
   if(second&&retry.length===opened.part.n){
    const sorted=original.sort((a,b)=>a.part.i-b.part.i),latest=retry.sort((a,b)=>a.part.i-b.part.i);
    for(let index=opened.part.n-1;index>=0;index--){
     const item=(index%2?latest:sorted)[index]!;network.serviceRelay.publish(item.event);
     if(index%3===0)network.serviceRelay.publish(item.event);
    }
   }
   return false;
  };
  await assert.rejects(channel.send(attempt,AbortSignal.timeout(650)));
  await until(()=>original.length>1&&original.length===original[0]!.part.n);
  await wait(1100);second=true;
  const restored=restoreServiceAttempt(savedServiceAttempt(attempt),signed??{id:f.trade.id},channel.publicKey);
  const result=await channel.send(restored,AbortSignal.timeout(3000));assert.equal(result.status,200);
  assert.equal(retry[0]!.part.e,original[0]!.part.e);
  assert.equal(retry[0]!.part.g,original[0]!.part.g);
  if(financial){
   assert.ok(signed);
   const {command}=signed;
   const receipt=JSON.parse(result.payload);assert.equal(receipt.command_id,command.command_id);assert.equal(receipt.trade.state,"payment_sent");
   assert.deepEqual(JSON.parse(receipt.trade.details).disputeTranscript,ids);
   assert.equal((await network.trade(f.trade.id)).revision,String(BigInt(f.trade.revision)+1n));
   assert.equal((await channel.call<{command_id:string}>("receipt",signed)).command_id,command.command_id);
   channel.close();
   const reopened=new CoordinatorChannel(channel.connection);
   try{
    const challenge=await reopened.call<{nonce:string}>("challenge");
    reopened.session=(await reopened.call<{token:string}>("authenticate",{nonce:challenge.nonce,public_key:f.buyerMember.actor,signature:signTrade(channelSessionBytes(challenge.nonce,f.buyerMember.actor,reopened.publicKey),f.buyer,f.trade.id)})).token;
    for(const item of original)network.serviceRelay.publish(item.event);
    assert.equal((await reopened.call<{command_id:string}>("receipt",signed)).command_id,command.command_id);
    assert.equal((await network.trade(f.trade.id)).revision,String(BigInt(f.trade.revision)+1n));
   }finally{reopened.close();}
  }else assert.equal(JSON.parse(result.payload).details,f.trade.details);
  console.info(JSON.stringify({fixture:"partial exact retry",financial,parts:original.length,unchangedExpiry:true,live:false}));
 }finally{channel.close();f.close();await network.close();}
});

test("healthy route admits repeated reads and authentication while another handshake stalls, then reconnects",{skip:!process.env.ARKET_TEST_DATABASE_URL},async()=>{
 const {boardingFixture}=await import("../../test/boarding-fixture"),{ed25519}=await import("@noble/curves/ed25519.js");
 const stalled=await relayFixture({stallHandshake:true}),f=await boardingFixture({extraServiceRelays:[stalled.url]});
 const connection=await(await fetch(f.url+"/service.json")).json(),channel=new CoordinatorChannel(connection);
 try{
  const started=performance.now();
  for(let i=0;i<40;i++)assert.equal((await channel.send(channel.prepare("configuration",{}),AbortSignal.timeout(2000))).status,200);
  const secret=ed25519.utils.randomSecretKey(),actor=hex(ed25519.getPublicKey(secret)),challenge=await channel.call<{nonce:string}>("challenge");
  const attempt=channel.prepare("authenticate",{nonce:challenge.nonce,public_key:actor,signature:hex(ed25519.sign(channelSessionBytes(challenge.nonce,actor,channel.publicKey),secret))});
  const authenticated=await channel.send(attempt,AbortSignal.timeout(2000));assert.equal(authenticated.status,200);
  assert.equal((await channel.send(attempt,AbortSignal.timeout(2000))).payload,authenticated.payload);
  // One wallet watcher and one Go watcher retry independently. Even a slow
  // run may see at most two starts in the shorter (6 s) handshake window.
  const times=stalled.handshakeTimes;
  for(let i=2;i<times.length;i++)
    assert.ok(times[i]-times[i-2]>=6000,"requests cannot redial a failed route");
  stalled.resumeHandshakes();
  await until(()=>stalled.connections>=2,5000);
  const secondary=new CoordinatorChannel({...connection,relays:[stalled.url]});
  try{assert.deepEqual(await secondary.call("configuration",{},AbortSignal.timeout(3000)),JSON.parse((await channel.send(channel.prepare("configuration",{}))).payload));}finally{secondary.close();}
  console.info(JSON.stringify({fixture:"healthy plus stalled handshake",reads:40,handshakeAttempts:stalled.handshakeAttempts,elapsedMs:performance.now()-started,live:false}));
 }finally{channel.close();await f.close();await stalled.close();}
});

test("only worthwhile financial inputs are compressed, independently of the sealed session",async()=>{
 const f=await fixture();
 try{
  const sample=Array.from({length:24},()=>crypto.randomUUID()).join("")+" café 日本語\n";
  const command=(action:string,payload=sample.repeat(8))=>({command:{action,payload}});
  const inspect=(op:ServiceRequest["operation"],input:unknown,compressed:boolean)=>{
   const attempt=f.channel.prepare(op,input);
   const parts=Array.from(serviceAttemptEvents(attempt,f.channel.secret),event=>openService(event,f.key)!.part);
   const encoded=parts.map(p=>p.t).join("");
   assert.equal(parts[0].g,digest(encoded));
   const frame=Buffer.from(encoded,"base64"),end=frame.indexOf(10);
   assert.ok(end>0&&end<=1024);
   const header=JSON.parse(frame.subarray(0,end).toString()),body=frame.subarray(end+1);
   const {payload,...expected}=attempt.request;
   assert.deepEqual(header,expected);
   assert.equal(header.digest,digest(JSON.stringify(input)));
   assert.equal(body[0]===0x1f,compressed,op);
   if(compressed)assert.ok(body.length<Buffer.byteLength(payload));
   assert.equal((compressed?gunzipSync(body):body).toString(),payload);
   return body;
  };
  f.channel.session=digest("first");
  const funding=inspect("command",command("funding"),true);
  f.channel.session=digest("second");
  assert.deepEqual(inspect("command",command("funding"),true),funding);
  for(const action of ["publish","pair_bond","payout","release"])
   inspect("command",command(action),true);
  for(const action of ["draft","chat","evidence","review","dispute","paid"])
   inspect("command",command(action),false);
  for(const phase of ["prepare","return","status"])
   inspect("take",{phase,signed:command("match")},phase!=="status");
  inspect("execute",{authorization:command("dispatch"),preparation:command("prepared"),completion:command("complete")},true);
  inspect("command",command("prepared"),false);
  for(const op of ["authenticate","authorize","chat","case_chat","admin","arbiter","writer","receipt","telegram"] as const)
   inspect(op,command("funding"),false);
  inspect("command",command("funding","small"),false);
  inspect("command",command("funding","x".repeat(100000)),false);
  assert.throws(()=>f.channel.prepare("command",command("funding","漢".repeat(3<<20))),/supported size/);
  f.channel.session="x".repeat(1024);
  assert.throws(()=>f.channel.prepare("configuration",{}),/supported size/);
 }finally{await f.close();}
});

test("only complete, digest-checked replies can expand, within the original message limit",()=>{
 const assembly=new ServiceAssembly(),value={scope:"trade",description:"入金".repeat(3000)};
 const data=gzipSync(new TextEncoder().encode(JSON.stringify(value)));
 const part=()=>{
  const t=Buffer.from(data).toString("base64");
  return {t,g:digest(t),e:Math.floor(Date.now()/1000)+60,r:"reply",n:1,i:0};
 };
 assert.deepEqual(assembly.add("author",part()),value);
 assert.throws(()=>assembly.add("author",{...part(),r:undefined}));
 const trailer=new DataView(data.buffer,data.byteOffset,data.byteLength);
 trailer.setUint32(data.length-4,9*1024*1024+1,true);
 assert.throws(()=>assembly.add("author",{...part(),g:"00".repeat(32)}),/verification/);
 assert.throws(()=>assembly.add("author",part()),/too large/);
 trailer.setUint32(data.length-4,2,true);
 assert.throws(()=>assembly.add("author",part()),/compressed message size/);
});

test("expired signed chunks cannot enter an assembly in a new session",()=>{
 const key=generateSecretKey(),recipient=generateSecretKey();
 const events=wrapServiceReply(replyFixture({large:"x".repeat(80000)}),key,getPublicKey(recipient),Math.floor(Date.now()/1000)-1);
 for(const event of events)assert.equal(openService(event,recipient,getPublicKey(key)),undefined);
 const value=replyFixture({current:true}),current=wrapServiceReply(value,key,getPublicKey(recipient));
 const assembly=new ServiceAssembly();let result;
 for(const event of current){const opened=openService(event,recipient,getPublicKey(key))!;result=assembly.add(opened.author,opened.part);}
 assert.deepEqual(result,value);
 key.fill(0);recipient.fill(0);
});

// Real relay frames and current channel owners; no synthetic successful EOSE.
function serve(f:Awaited<ReturnType<typeof fixture>>,reply:(request:ServiceRequest)=>void){
 let consumed=0;f.relay.changes.on("event",()=>{while(consumed<f.requests.length)reply(f.requests[consumed++]!);});
}

test("only a matching peer update or coordinator-completed maker pairing can carry private details",async()=>{
 const f=await fixture(),accepted:string[]=[];
 const events=["valid","sender","wrong detail","wrong update","public","pairing","other state","other id","other revision"].map((mode,index)=>{
  const seq=String(index+1);
  return {seq,change:{kind:mode==="public"?"listing_changed":"trade_changed",trade_id:mode,revision:"4",
    update:{seq:mode==="wrong update"?"0":seq,source:["sender","pairing","other state"].includes(mode)?"you":"peer",
      action:mode==="sender"?"match":"complete",state:"matched"},
    detail:{id:mode==="other id"?"another":mode,event_seq:mode==="wrong detail"?"0":seq,
      state:mode==="other state"?"funded":"matched",revision:mode==="other revision"?"5":"4",details:"{}"}}};
 });
 serve(f,request=>f.reply(request,{events,cursor:String(events.length),more:false}));
 const stop=f.channel.observe("0",change=>accepted.push(change.detail?.id??"-"),()=>{});
 try{
  await until(()=>accepted.length===events.length);
  assert.deepEqual(accepted,["valid","-","-","-","-","pairing","-","-","-"]);
 }finally{stop();await f.close();}
});

test("a live match supplies the sender's private view only after exact journal acceptance",async()=>{
 const f=await fixture(),checked:string[]=[],accepted:string[]=[];
 const cases=["valid","joint","different state","different event","different owner","different revision","not retained","locked"];
 serve(f,request=>{
  const i=Number(JSON.parse(request.payload).after),id=cases[i]!,seq=String(i+1);
  const trade={id,event_seq:id==="different event"?"0":seq,state:id==="joint"||id==="different state"?"funded":"matched",revision:id==="different revision"?"3":"4",details:"{}"};
  const change={kind:"trade_changed",trade_id:id,revision:"4",
   update:{seq,trade_id:id,source:id==="different owner"?"peer":"you",action:"match",state:id==="joint"?"funded":"matched"}};
  f.reply(request,{events:[{seq,change}],cursor:seq,more:i+1<cases.length},
   {matchReceipt:{command_id:id,trade:trade as import("../protocol").Trade}});
 });
 const stop=f.channel.observe("0",change=>accepted.push(change.detail?.id??"-"),()=>{},()=>false,async receipt=>{
  checked.push(receipt.command_id);
  if(receipt.command_id==="locked")throw new Error("locked");
  return receipt.command_id==="valid"||receipt.command_id==="joint";
 });
 try{
  await until(()=>accepted.length===cases.length);
  assert.deepEqual(checked,["valid","joint","not retained","locked"]);
  assert.deepEqual(accepted,["valid","joint","-","-","-","-","-","-"]);
 }finally{stop();await f.close();}
});

test("resume catches the committed cursor over a healthy route while its secondary keeps failing",async()=>{
 const secondary=await relayFixture();secondary.disconnectOnRead=true;const f=await fixture([secondary.url]);
 let missed=false,changes=0,states=0;
 serve(f,request=>f.reply(request,request.operation==="changes"?{events:missed?[{seq:"5",change:{kind:"chat_changed",trade_id:"fixture"}}]:[],cursor:missed?"5":"4",more:false}:{}));
 await f.channel.call("configuration");
 const stop=f.channel.observe("4",()=>changes++,()=>states++);
 try{
  await until(()=>states===1&&secondary.reads.length>0);await wait(100);
  const before=f.requests.filter(r=>r.operation==="changes").length;missed=true;
  f.channel.resume();await until(()=>changes===1);
  assert.equal(f.requests.filter(r=>r.operation==="changes").length,before+1);
  assert.equal(JSON.parse(f.requests.filter(r=>r.operation==="changes").at(-1)!.payload).after,"4");
  secondary.disconnectOnRead=false;await until(()=>secondary.eoses>0,5000);await wait(100);
  assert.equal(f.requests.filter(r=>r.operation==="changes").length,before+1,"late secondary EOSE cannot repeat a covered catch-up");
  console.info(JSON.stringify({fixture:"secondary failure cursor resume",cursorBefore:"4",missedUpdates:changes,cursorReads:before+1,secondaryReconnected:true}));
 }finally{stop();await f.close();await secondary.close();}
});

test("resume repairs an established silent socket, preserving exact attempts and its independent recovery consumer",{timeout:26000},async()=>{
 let hold=false,states=0,restored=false;
 const {takeFundingFixture}=await import("../../test/trade-fixture"),sdk=await takeFundingFixture();
 const key=generateSecretKey();
 const {queueRecovery,recoveryRecord}=await import("./recovery-store"),{localFinancialReservations}=await import("./financial");
 const account=crypto.randomUUID(),saved=await queueRecovery(account,key,`financial:${sdk.built.arkTx.id}:submit`,sdk.submit,false);
 const reservations=await localFinancialReservations(account,key);assert.equal(reservations.length,1);
 const f=await fixture(),extra=await relayFixture(),replicas=new RecoveryReplicas([f.relay.url,extra.url],key);
 const received=new Set<string>(),watch=replicas.watch(event=>received.add(event.id));
 serve(f,request=>{if(!hold)f.reply(request,request.operation==="changes"?{events:[],cursor:"4",more:false}:{});});
 await f.channel.call("configuration");
 const stop=f.channel.observe("4",()=>{},()=>states++);
 try{
  await until(()=>states===1);await wait(80);const connections=f.relay.connections;
  hold=true;const exact=f.channel.prepare("configuration",{retained:true}),bytes=JSON.stringify({request:exact.request,events:exact.seals});
  const result=f.channel.send(exact).then(reply=>({reply}),error=>({error}));
  await until(()=>f.requests.some(r=>r.id===exact.request.id));
  f.relay.beforeMessage=async()=>{if(f.relay.connections>connections){hold=false;return true;}return false;};
  const began=performance.now();f.channel.resume();
  await until(()=>f.relay.connections>connections&&states>1,22000);
  const outcome=await result;assert.ok("reply" in outcome);assert.equal(outcome.reply.status,200);
  assert.equal(JSON.stringify({request:exact.request,events:exact.seals}),bytes);
  const record=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"still-owned",revision:1,parent:null,payload:{}}).event;
  f.relay.publish(record);await until(()=>received.has(record.id));restored=true;
  assert.equal(new Set(f.requests.filter(r=>r.id===exact.request.id).map(r=>JSON.stringify(r))).size,1);
  assert.deepEqual(await localFinancialReservations(account,key),reservations);
  assert.equal((await recoveryRecord(account,saved.entity))!.event.id,saved.event.id);
  assert.equal(sdk.calls.submit.length,0);assert.equal(sdk.calls.finalize.length,0);
  console.info(JSON.stringify({fixture:"silent established route",recoveryMs:Math.round(performance.now()-began),connectionsBefore:connections,connectionsAfter:f.relay.connections,exactAttempt:true,backupConsumerRestored:restored}));
 }finally{watch();stop();replicas.close();key.fill(0);await f.close();await extra.close();}
});

test("a responsive relay keeps its socket while the coordinator response is slow",{timeout:11000},async()=>{
 const f=await fixture();let states=0,hold=false;
 serve(f,request=>{if(!hold)f.reply(request,request.operation==="changes"?{events:[],cursor:"4",more:false}:{});});
 await f.channel.call("configuration");
 const stop=f.channel.observe("4",()=>{},()=>states++);
 try{
  await until(()=>states===1);await wait(60);const connections=f.relay.connections;hold=true;f.channel.resume();
  await until(()=>f.requests.filter(r=>r.operation==="changes").length===2);await wait(6500);
  assert.equal(f.relay.connections,connections,"missing service completion is not a silent relay");
  f.reply(f.requests.at(-1)!,{events:[],cursor:"4",more:false});await until(()=>states===2);
 }finally{stop();await f.close();}
});

test("locking during a silent-route liveness check cannot reconnect or publish late work",async()=>{
 const f=await fixture();let states=0;
 serve(f,request=>f.reply(request,request.operation==="changes"?{events:[],cursor:"0",more:false}:{}));
 await f.channel.call("configuration");
 const stop=f.channel.observe("0",()=>{},()=>states++);
 try{
  await until(()=>states===1);await wait(50);f.relay.beforeMessage=async()=>false;
  f.channel.resume();await wait(50);const connections=f.relay.connections;
  f.channel.close();await wait(6500);assert.equal(f.relay.connections,connections);assert.equal(states,1);
 }finally{stop();await f.close();}
});

test("saved attempts protect signed seals and rewrap the same authenticated bytes on retry",async()=>{
 const f=await fixture();f.channel.session="secret-session-token";
 try{
  const attempt=f.channel.prepare("configuration",{private:"command-body"}),saved=JSON.parse(JSON.stringify(savedServiceAttempt(attempt)));
  assert.ok(!JSON.stringify(saved).includes("secret-session-token"));
  assert.ok(!JSON.stringify(saved).includes("command-body"));
  assert.ok(!JSON.stringify(saved).includes('"pubkey"'));
  assert.equal(saved.events,undefined);assert.ok(!JSON.stringify(saved).includes(f.channel.publicKey));
  const restored=restoreServiceAttempt(saved,{private:"command-body"},f.channel.publicKey);
  const first=Array.from(serviceAttemptEvents(restored,f.channel.secret)),second=Array.from(serviceAttemptEvents(restored,f.channel.secret));
  assert.ok(first.every((event,index)=>event.id!==second[index]!.id&&event.pubkey!==second[index]!.pubkey));
  for(let i=0;i<first.length;i++)assert.deepEqual(openService(first[i]!,f.key),openService(second[i]!,f.key));
  const other=new CoordinatorChannel(f.channel.connection);
  try{await assert.rejects(other.send(restored),/session changed/);}finally{other.close();}
  assert.deepEqual(saved.seals,attempt.seals,"publication must not accumulate wrapper generations");
 }finally{await f.close();}
});

test("a saved request from another deployment cannot be retried or rewrapped",async()=>{
 const f=await fixture();
 try{
  const saved=savedServiceAttempt(f.channel.prepare("configuration",{}));
  for(const changed of [{...saved,request:{...saved.request,network:"mainnet" as const}},
    {...saved,route:{...saved.route,service:"ff".repeat(32)}}]){
    await assert.rejects(f.channel.sendSaved("configuration",{},changed,async()=>assert.fail("persisted foreign request"),()=>{}),/different deployment/);
  }
  assert.equal(f.requests.length,0);
 }finally{await f.close();}
});

test("an expired authenticated attempt sends nothing and is never extended",async()=>{
 const f=await fixture();
 try{
  const attempt=f.channel.prepare("command",{same:"signed-command"}),expires=Math.floor(Date.now()/1000)-1;
  attempt.request.expires=expires;
  await assert.rejects(f.channel.send(attempt),/session changed/);
  assert.equal(attempt.request.expires,expires);assert.equal(f.relay.writes.length,0);
 }finally{await f.close();}
});

test("a corrupt protected seal fails locally without disclosing a frame",async()=>{
 const f=await fixture();
 try{
  const attempt=f.channel.prepare("command",{});
  attempt.seals[0]="unreadable-cipher";
  await assert.rejects(f.channel.send(attempt),{code:"saved_attempt",status:400});
  assert.equal(f.relay.writes.length,0);assert.equal(f.requests.length,0);
 }finally{await f.close();}
});

test("an expired raw command session invalidates only its own token and never retries the effect",async()=>{
 const f=await fixture();try{
  f.channel.session="original";const sent=f.channel.send(f.channel.prepare("command",{}));await until(()=>f.requests.length===1);
  f.reply(f.requests[0]!,{code:"session_required"},{status:401});assert.equal((await sent).status,401);assert.equal(f.channel.session,undefined);assert.equal(f.requests.length,1);
  f.channel.session="old";const old=f.channel.send(f.channel.prepare("command",{}));await until(()=>f.requests.length===2);f.channel.session="new";
  f.reply(f.requests[1]!,{code:"session_required"},{status:401});await old;assert.equal(f.channel.session,"new");assert.equal(f.requests.length,2);
 }finally{await f.close();}
});

test("transient wraps expose coarse expiry only on a supporting route", async () => {
  const f = await fixture();
  try {
    const attempt = f.channel.prepare("configuration", {});
    for (const supported of [true, false]) {
      const [event] = serviceAttemptEvents(attempt, f.channel.secret, supported);
      const expiry = event!.tags.filter(tag => tag[0] === "expiration");
      assert.deepEqual(expiry, supported ? [["expiration", String(Math.ceil(attempt.request.expires / 300) * 300)]] : []);
      assert.ok(!event!.tags.some(tag => tag[0] === "e"));
    }
  } finally { await f.close(); }
});
