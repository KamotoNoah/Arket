import assert from "node:assert/strict";
import { after, test } from "node:test";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { relayFixture } from "../../test/relay-fixture";

const host = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion";
const other = "aibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibejsqd.onion";
const onionOrigin = "http://" + host;
const origin = "https://wallet.example";
const onion = "ws://" + host + "/relay";
const backup = "wss://backup.example/relay";
const third = "wss://third.example/relay";
const otherOnion = "ws://" + other + "/relay";
// Both descriptors belong to the same pinned release, loaded once by the worker.
const key = generateSecretKey();
after(()=>{key.fill(0);});

for (const {name,relays,onionRelays,sockets,expirationRelays,expirationSockets} of [
  {name:"an onion wallet survives a stalled relay without contacting either DNS front door",
    relays:["/relay",backup],onionRelays:[onion,otherOnion],sockets:[onion,otherOnion],
    expirationRelays:[backup],expirationSockets:[otherOnion]},
  {name:"an onion wallet keeps both WSS-only stores when the paired onion stalls",
    relays:["/relay",backup,third],onionRelays:[onion],sockets:[onion,backup,third],
    expirationRelays:["/relay",third],expirationSockets:[onion,third]},
]) test(name, async t => {
  const canonical = ["wss://wallet.example/relay", ...relays.slice(1)];
  const identity = {network:"mutinynet" as const,coordinator:"arket-local-v1",service:getPublicKey(key)};
  const pin = {...identity, origin, onionOrigin};
  Object.assign(globalThis, {location:new URL(onionOrigin), __ARKET_WEB_RELEASE__:pin});
  t.after(()=>{
    Reflect.deleteProperty(globalThis,"location");
    Reflect.deleteProperty(globalThis,"__ARKET_WEB_RELEASE__");
  });
  const {verifyWalletStartup,backupAuthTags} = await import("../release");
  const {fetchServiceConnection,CoordinatorChannel,openService,wrapServiceReply,serviceRequestDigest} = await import("../service");
  const {WalletRelayPool} = await import("../relay-route");
  const {configuredRecoveryRelays,validateReplicas,RecoveryReplicas,recoveryBundle} = await import("./recovery");
  const {RequestAssembly} = await import("../../test/service-request");
  const reads:string[]=[];
  t.mock.method(globalThis,"fetch",async (url:URL, options:RequestInit)=>{
    reads.push(url.href);
    assert.equal(options.redirect,"error");
    assert.equal(options.credentials,"omit");
    return Response.json({...identity,relays,onionRelays,expirationRelays});
  });
  await verifyWalletStartup(onionOrigin);
  const config=await fetchServiceConnection(onionOrigin+"/assets/worker.js");
  assert.deepEqual(reads,[onionOrigin+"/service.json",onionOrigin+"/service.json"]);
  assert.deepEqual(config,{...identity,relays:sockets,expirationRelays:expirationSockets});
  assert.deepEqual(configuredRecoveryRelays(relays),canonical);
  assert.deepEqual(validateReplicas(config.relays),canonical);
  assert.throws(()=>validateReplicas([canonical[0],onionRelays[0]]),/different recovery/);
  assert.throws(()=>validateReplicas(["wss://wallet.example./relay",onionRelays[0]]),/different recovery/);
  assert.deepEqual(backupAuthTags([["relay",canonical[0]]]),[["relay",canonical[0]]]);
  onionRelays.forEach((route,i)=>{
    assert.deepEqual(backupAuthTags([["relay",route]]),[["relay",route],["relay",canonical[i]]]);
  });

  const stores=await Promise.all(sockets.map((_,i)=>relayFixture({stallHandshake:i===0})));
  const [stalled,live]=stores;
  // Keep loopback transport separate from each fixture's NIP-42 identity.
  const endpoints=stores.map(store=>store.url);
  stores.forEach((store,i)=>{store.requireAuth=true;store.url=canonical[i];});
  const dials:string[]=[];
  const original=globalThis.WebSocket;
  globalThis.WebSocket=new Proxy(original,{construct(target,[url]){
    dials.push(url);
    const index=sockets.indexOf(url);
    if(index<0)throw new Error("Unexpected address");
    return new target(endpoints[index]);
  }});
  const pool=new WalletRelayPool("coordinator");
  const backupKey=generateSecretKey();
  let backups=new RecoveryReplicas(canonical,backupKey);
  const channel=new CoordinatorChannel(config,pool);
  t.after(async()=>{
    globalThis.WebSocket=original;
    channel.close();
    backups.close();
    backupKey.fill(0);
    await Promise.all(stores.map(store=>store.close()));
  });
  const assembly=new RequestAssembly();
  live.changes.on("event",event=>{
    if(event.kind!==1059)return;
    const opened=openService(event,key);
    if(!opened)return;
    const request=assembly.add(opened.author,opened.part);
    if(!request)return;
    const response={...identity,protocol:"arket.service.v1" as const,id:request.id,operation:request.operation,
      digest:serviceRequestDigest(request),status:200,payload:JSON.stringify({ok:true})};
    for(const reply of wrapServiceReply(response,key,request.reply))live.publish(reply);
  });
  assert.deepEqual(await channel.call("configuration",{},AbortSignal.timeout(6000)),{ok:true});
  assert.ok(stalled.handshakeAttempts>0);
  assert.deepEqual(new Set(dials),new Set(sockets));
  stalled.resumeHandshakes();
  assert.equal((await pool.ensureRelay(onionRelays[0])).url,onionRelays[0]);
  await assert.rejects(backups.pool.ensureRelay("wss://unlisted.example/relay"),/No onion route/);
  await assert.rejects(backups.pool.ensureRelay(backup+"/unlisted"),/No onion route/);
  await assert.rejects(backups.pool.ensureRelay(onionRelays[0]+"/unlisted"),/No onion route/);
  assert.equal((await backups.pool.ensureRelay(canonical[1])).url,sockets[1]);
  const record={domain:"arket.recovery.v2" as const,network:identity.network,entity:"identity",revision:1,parent:null,payload:{profile:"fixture"}};
  const {event}=recoveryBundle(backupKey,record);
  await backups.checkpoint(event);
  backups.close();
  backups=new RecoveryReplicas(canonical,backupKey);
  assert.deepEqual((await backups.restore()).get(record.entity)?.record,record);
  for(const store of stores){
    assert.equal(store.records.get(event.id)?.sig,event.sig);
    assert.equal(store.auths.length,2);
  }
  assert.deepEqual(new Set(dials),new Set(sockets));
});
