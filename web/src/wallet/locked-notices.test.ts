import assert from "node:assert/strict";
import {test} from "node:test";
import {ed25519} from "@noble/curves/ed25519.js";
import {COORDINATOR,NETWORK} from "../protocol";
import {ServiceError} from "../service";
import {listenForNotices,noticePermit} from "./locked-notices";

const now=1_900_000_000_000;
const permit={floor:"18",session_hash:"a".repeat(64),signature:"b".repeat(128),expires:now/1000+130};
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));

test("locked alerts delegate one deployment, reply key and cursor for six hours without the session token",t=>{
  t.mock.timers.enable({apis:["Date"],now});
  const key=crypto.getRandomValues(new Uint8Array(32)),service="c".repeat(64),recipient="d".repeat(64);
  const proof=noticePermit(permit.session_hash,"18",service,recipient,key);
  const expires=now/1000+6*3600;
  assert.deepEqual(proof,{...permit,signature:proof.signature,expires});
  const bytes=new TextEncoder().encode(JSON.stringify(["arket.notice.v1",NETWORK,COORDINATOR,
    service,recipient,permit.session_hash,"18",String(expires)]));
  assert.ok(ed25519.verify(Buffer.from(proof.signature,"hex"),bytes,ed25519.getPublicKey(key)));
});

function watch(read:()=>unknown){
  const reports:boolean[]=[],after:string[]=[];
  let closed=0;
  const monitor=listenForNotices({
    close(){closed++;},wake(){},
    async call<T>(operation:string,payload:unknown){
      const cursor=(payload as {after:string}).after;
      assert.equal(operation,"notices");
      assert.deepEqual(payload,{...permit,after:cursor});
      after.push(cursor);
      return await read() as T;
    },
  },permit,changed=>reports.push(changed));
  return {monitor,after,reports,closed:()=>closed};
}

test("locked polling catches up once on reconnect, advances on quiet traffic and expires without unlocking",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now});
  let attempt=0;
  const w=watch(()=>{
    if(++attempt===1)throw new Error("offline");
    if(attempt===2)return {cursor:"19",updated:true};
    return {cursor:"22",updated:false};
  });
  assert.deepEqual(w.after,[]);
  t.mock.timers.tick(0);await flush();
  w.monitor.wake();await flush();
  t.mock.timers.tick(60_000);await flush();
  t.mock.timers.tick(60_000);await flush();
  assert.deepEqual(w.after,["18","18","19","22"]);
  assert.deepEqual(w.reports,[true]);
  t.mock.timers.tick(10_000);w.monitor.wake();await flush();
  assert.deepEqual(w.reports,[true,false]);
  assert.equal(w.closed(),1);
});

test("reject stale or malformed replies and stop on rejected permission",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now});
  for(const reply of [{cursor:"17",updated:true},{cursor:"19",updated:"yes"},new ServiceError(401,"notice_proof","expired")]){
    const w=watch(()=>{if(reply instanceof Error)throw reply;return reply;});
    t.mock.timers.tick(0);await flush();
    assert.deepEqual(w.reports,[false]);
    assert.equal(w.closed(),1);
  }
});

test("an in-flight reply after unlock cannot alert or start another request",async t=>{
  t.mock.timers.enable({apis:["Date","setTimeout"],now});
  let resolve!:(value:unknown)=>void;
  const pending=new Promise(done=>{resolve=done;});
  const w=watch(()=>pending);
  w.monitor.wake();w.monitor.wake();
  w.monitor.close();w.monitor.close();
  resolve({cursor:"19",updated:true});await flush();
  t.mock.timers.tick(60_000);await flush();
  assert.deepEqual(w.after,["18"]);
  assert.deepEqual(w.reports,[false]);
  assert.equal(w.closed(),1);
});
