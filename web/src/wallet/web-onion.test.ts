import assert from "node:assert/strict";
import { test } from "node:test";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { relayFixture } from "../../test/relay-fixture";

const host = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion";
const other = "aibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibejsqd.onion";
const onionOrigin = "http://" + host;
const origin = "https://wallet.example";
const relays = ["/relay", "wss://backup.example/relay"];
const canonical = ["wss://wallet.example/relay", relays[1]];
const onionRelays = ["ws://" + host + "/relay", "ws://" + other + "/relay"];

test("an onion wallet survives a stalled relay without contacting either DNS front door", async t => {
  const key = generateSecretKey();
  const identity = {network:"mutinynet" as const,coordinator:"arket-local-v1",service:getPublicKey(key)};
  const pin = {...identity, origin, onionOrigin};
  Object.assign(globalThis, {location:new URL(onionOrigin), __ARKET_WEB_RELEASE__:pin});
  t.after(()=>{
    key.fill(0);
    Reflect.deleteProperty(globalThis,"location");
    Reflect.deleteProperty(globalThis,"__ARKET_WEB_RELEASE__");
  });
  const {verifyWalletStartup,backupAuthTags} = await import("../release");
  const {fetchServiceConnection,CoordinatorChannel,openService,wrapServiceReply,serviceRequestDigest} = await import("../service");
  const {WalletRelayPool} = await import("../relay-route");
  const {configuredRecoveryRelays,validateReplicas} = await import("./recovery");
  const {RequestAssembly} = await import("../../test/service-request");
  const reads:string[]=[];
  t.mock.method(globalThis,"fetch",async (url:URL, options:RequestInit)=>{
    reads.push(url.href);
    assert.equal(options.redirect,"error");
    assert.equal(options.credentials,"omit");
    return Response.json({...identity,relays,onionRelays,expirationRelays:[relays[1]]});
  });
  await verifyWalletStartup(onionOrigin);
  const config=await fetchServiceConnection(onionOrigin+"/assets/worker.js");
  assert.deepEqual(reads,[onionOrigin+"/service.json",onionOrigin+"/service.json"]);
  assert.deepEqual(config,{...identity,relays:onionRelays,expirationRelays:[onionRelays[1]]});
  assert.deepEqual(configuredRecoveryRelays(relays),canonical);
  assert.deepEqual(validateReplicas(onionRelays),canonical);
  assert.throws(()=>validateReplicas([canonical[0],onionRelays[0]]),/different recovery/);
  assert.deepEqual(backupAuthTags([["relay",onionRelays[1]]]),[["relay",onionRelays[1]],["relay",canonical[1]]]);

  const stalled=await relayFixture({stallHandshake:true});
  const live=await relayFixture();
  const dials:string[]=[];
  const socket=new Proxy(WebSocket,{construct(target,[url]){
    dials.push(url);
    if(!onionRelays.includes(url))throw new Error("Unexpected address");
    return new target(url===onionRelays[0]?stalled.url:live.url);
  }});
  const pool=new WalletRelayPool("coordinator",socket);
  const backups=new WalletRelayPool("recovery",socket);
  const channel=new CoordinatorChannel(config,pool);
  t.after(async()=>{
    channel.close();
    backups.destroy();
    await Promise.all([stalled.close(),live.close()]);
  });
  const assembly=new RequestAssembly();
  live.changes.on("event",event=>{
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
  stalled.resumeHandshakes();
  assert.equal((await pool.ensureRelay(onionRelays[0])).url,onionRelays[0]);
  await assert.rejects(backups.ensureRelay("wss://unlisted.example/relay"),/No onion route/);
  await assert.rejects(backups.ensureRelay(onionRelays[0]+"/unlisted"),/No onion route/);
  assert.equal((await backups.ensureRelay(canonical[1])).url,onionRelays[1]);
  assert.deepEqual(new Set(dials),new Set(onionRelays));
});
