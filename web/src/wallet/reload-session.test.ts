import {test} from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import {openReload,sealReload,type VaultEnvelope} from "./vault";
import {formatLockMinutes,lockOptions,readHandoff,readLockMinutes,writeHandoff,writeLockMinutes} from "./reload-session";

test("reload capsule authenticates the browser ticket and exact saved vault",async()=>{
  const vault:VaultEnvelope={
    format:"arket.vault.v2",network:"mutinynet",accountID:"ab".repeat(32),iterations:600000,
    salt:crypto.getRandomValues(new Uint8Array(16)),iv:new Uint8Array(12),ciphertext:new ArrayBuffer(0),
  };
  const ticket="12".repeat(32);
  const capsule=await sealReload("isolated fixture secret",vault,ticket);
  assert.equal(await openReload(vault,ticket,capsule),"isolated fixture secret");
  await assert.rejects(openReload(vault,"34".repeat(32),capsule));
  await assert.rejects(openReload({...vault,accountID:"cd".repeat(32)},ticket,capsule));
  const salt=vault.salt.slice();salt[0]^=1;
  await assert.rejects(openReload({...vault,salt},ticket,capsule));
});

test("the saved session follows the idle deadline and is removed once it passes",()=>{
  const store=new Map<string,string>();
  Object.defineProperty(globalThis,"localStorage",{configurable:true,value:{
    getItem:(key:string)=>store.get(key)??null,setItem:(key:string,value:string)=>{store.set(key,value);},removeItem:(key:string)=>{store.delete(key);}}});
  try{
    const ticket="ab".repeat(32);
    store.set("arket.wallet.lock-minutes:mutinynet:arket-local-v1","0");
    store.set("arket.wallet.reload:mutinynet:arket-local-v1",JSON.stringify({ticket,lastActive:1000}));
    assert.equal(readLockMinutes(),30);
    assert.equal(readHandoff(30,1000),undefined);
    assert.equal(store.size,2);
    store.clear();
    assert.deepEqual(lockOptions,[5,15,30,60,240,720,1440,0]);
    assert.equal(formatLockMinutes(0),"Only when I lock it");assert.equal(formatLockMinutes(5),"5 minutes");
    assert.equal(formatLockMinutes(60),"1 hour");assert.equal(formatLockMinutes(1440),"24 hours");
    writeHandoff(ticket,1000);
    assert.deepEqual(readHandoff(30,1000),{ticket,lastActive:1000});
    assert.deepEqual(readHandoff(30,1000+30*60_000-1),{ticket,lastActive:1000});
    assert.equal(readHandoff(30,1000+30*60_000),undefined);assert.equal(store.size,0,"an expired session is deleted");
    writeHandoff("not a ticket",1000);assert.equal(readHandoff(0,1000),undefined);assert.equal(store.size,0);
    writeHandoff(ticket,2000);assert.equal(readHandoff(0,1999),undefined,"future activity is refused");assert.equal(store.size,0);
    writeHandoff(ticket,2000);assert.deepEqual(readHandoff(0,9000),{ticket,lastActive:2000},"only-when-I-lock-it has no deadline");
    assert.equal(readLockMinutes(),30);writeLockMinutes(1440);assert.equal(readLockMinutes(),1440);assert.throws(()=>writeLockMinutes(7 as never));
  }finally{Reflect.deleteProperty(globalThis,"localStorage");}
});
