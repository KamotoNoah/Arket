import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {test} from "node:test";
import {setImmediate as settle} from "node:timers/promises";
import {SimplePool} from "nostr-tools/pool";
import {generateSecretKey} from "nostr-tools/pure";
import {RecoveryFailure} from "./types";

// Model the native build flag and Android shell signal in this test realm.
// Android permits WSS onions over Tor but has no plain WS capability.
const native=registerHooks({load(url,context,next){
  const loaded=next(url,context);
  if(url.endsWith("/tor-capability.ts"))
    return {...loaded,source:'import.meta.env={MODE:"native"};\n'+loaded.source};
  return loaded;
}});
Object.assign(globalThis,{arketTorRoute:true});
const {RecoveryReplicas}=await import("./recovery");
const {onionRelayRoundTrip}=await import("../relay-route");
native.deregister();
Reflect.deleteProperty(globalThis,"arketTorRoute");

test("Android WSS onion backups get the onion dial, ACK and read budgets without enabling plain WS",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now:10000});
  const onion="wss://"+"b".repeat(56)+".onion/relay",direct="wss://direct.invalid/relay";
  const key=generateSecretKey();
  const replicas=new RecoveryReplicas([onion,direct],key);
  const onionOnly=new RecoveryReplicas([onion,onion.replace("bbbb","cccc")],key);
  t.after(()=>{replicas.close();onionOnly.close();key.fill(0);});
  const opened=new Map<string,{connectionTimeout?:number;publishTimeout:number}>();
  t.mock.method(SimplePool.prototype,"ensureRelay",async(url:string,options?:{connectionTimeout?:number})=>{
    const relay={connectionTimeout:options?.connectionTimeout,publishTimeout:4400,
      subscribe:(_filters:unknown,handlers:{oneose:()=>void})=>{
        const delayed=setTimeout(handlers.oneose,6000);
        return {close:()=>clearTimeout(delayed)};
      }};
    opened.set(url,relay);
    return relay;
  });
  await assert.rejects(replicas.pool.ensureRelay(onion.replace("wss:","ws:")),/requires Tor mode/);
  assert.equal(opened.size,0);
  const slow=onionOnly.readHead("fixture");
  const normal=assert.rejects(replicas.readHead("fixture"),RecoveryFailure);
  await settle();
  assert.equal(opened.get(onion)?.connectionTimeout,20000);
  assert.equal(opened.get(onion)?.publishTimeout,onionRelayRoundTrip);
  assert.equal(opened.get(direct)?.connectionTimeout,6000);
  assert.equal(opened.get(direct)?.publishTimeout,4400);
  t.mock.timers.tick(6000);
  await normal;
  assert.equal(await slow,undefined);
});
