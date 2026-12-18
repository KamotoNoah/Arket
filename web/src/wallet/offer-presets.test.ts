import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {deriveKeys,newPhrase} from "./keys";
import {automaticSaleFunding,offerPresets,getSecret,putSecret} from "./storage";
import {validatePreset,validatePresets,type OfferPreset} from "../trade/presets";

const sample:OfferPreset={id:"sample",name:"Weekend EUR",role:"seller",currency:"EUR",paymentOptions:[{method:"wise",seconds:14400}],publicDuration:86400,range:true,minimum:"75.00",maximum:"80.00",premiumBps:-250,fundingWindow:9000};
test("automatic sale funding is opt-in for each wallet and persists independently of templates",async()=>{
 const phrase=newPhrase(),keys=deriveKeys(phrase);
 assert.equal(await automaticSaleFunding(keys),false);
 await automaticSaleFunding(keys,true);
 await offerPresets(keys,[sample]);
 assert.equal(await automaticSaleFunding(deriveKeys(phrase)),true);
 assert.equal(await automaticSaleFunding(deriveKeys(newPhrase())),false);
 await automaticSaleFunding(keys,false);
 assert.equal(await automaticSaleFunding(deriveKeys(phrase)),false);
 assert.deepEqual(await offerPresets(keys),[sample]);
});
test("account settings order reads and edits behind a save held at database open",async t=>{
 const phrase=newPhrase(),keys=deriveKeys(phrase),reopened=deriveKeys(phrase);await offerPresets(keys,[sample]);
 const open=indexedDB.open.bind(indexedDB);let opens=0,entered!:()=>void,release=()=>{};
 const started=new Promise<void>(resolve=>entered=resolve);
 const intercept=t.mock.method(indexedDB,"open",(...args:Parameters<typeof indexedDB.open>)=>{
  const req=open(...args);if(++opens===2)Object.defineProperty(req,"onsuccess",{set(callback){req.addEventListener("success",()=>{entered();release=()=>callback.call(req,new Event("success"));});}});return req;
 });
 try{
  const first=offerPresets(keys,[{...sample,name:"First save"}]);await started;
  let readDone=false,newerDone=false;
  const reading=offerPresets(reopened).then(value=>{readDone=true;return value;});
  const newer=offerPresets(reopened,[{...sample,name:"Newer save"}]).then(value=>{newerDone=true;return value;});
  for(let i=0;i<20;i++)await new Promise<void>(resolve=>setImmediate(resolve));
  const admittedWhileHeld={readDone,newerDone};release();await first;
  assert.equal((await reading)[0].name,"First save");await newer;
  assert.deepEqual(admittedWhileHeld,{readDone:false,newerDone:false});
  assert.equal((await offerPresets(keys))[0].name,"Newer save");
 }finally{release();intercept.mock.restore();}
});
test("a failed admitted settings save does not poison later reads and edits",async t=>{
 const keys=deriveKeys(newPhrase());await offerPresets(keys,[sample]);let fail=true;
 const encrypt=crypto.subtle.encrypt.bind(crypto.subtle);
 const mock=t.mock.method(crypto.subtle,"encrypt",async(...args:Parameters<SubtleCrypto["encrypt"]>)=>{if(fail){fail=false;throw Error("Encryption interrupted");}return encrypt(...args);});
 const first=assert.rejects(offerPresets(keys,[{...sample,name:"Not stored"}]),/Encryption interrupted/);
 const reading=offerPresets(keys),next=offerPresets(keys,[{...sample,name:"Recovered"}]);
 await first;assert.deepEqual(await reading,[sample]);await next;mock.mock.restore();
 assert.equal((await offerPresets(keys))[0].name,"Recovered");
});
test("queued settings retain session guards and do not block another account",async t=>{
 const a=deriveKeys(newPhrase()),b=deriveKeys(newPhrase());await offerPresets(a,[sample]);await offerPresets(b,[sample]);
 let current=true,opens=0,entered!:()=>void,release=()=>{};const started=new Promise<void>(resolve=>entered=resolve),open=indexedDB.open.bind(indexedDB);
 const intercept=t.mock.method(indexedDB,"open",(...args:Parameters<typeof indexedDB.open>)=>{
  const req=open(...args);if(++opens===2)Object.defineProperty(req,"onsuccess",{set(callback){req.addEventListener("success",()=>{entered();release=()=>callback.call(req,new Event("success"));});}});return req;
 });
 const guard=()=>{if(!current)throw Error("Wallet session changed.");};
 try{
  const first=assert.rejects(offerPresets(a,[{...sample,name:"Stale"}],guard),/session changed/);await started;
  const queued=assert.rejects(offerPresets(a,[{...sample,name:"Also stale"}],guard),/session changed/);current=false;
  await offerPresets(b,[{...sample,name:"Account B"}]);assert.equal((await offerPresets(b))[0].name,"Account B");
  release();await Promise.all([first,queued]);assert.deepEqual(await offerPresets(a),[sample]);
 }finally{release();intercept.mock.restore();}
});
test("offer templates retain only editable terms in authenticated account settings",async()=>{
 const a=deriveKeys(newPhrase()),b=deriveKeys(newPhrase());
 assert.deepEqual(await offerPresets(a),[]);
 await offerPresets(a,[{...sample,paymentOptions:[{...sample.paymentOptions[0],...{class:"slow",chatSeconds:25200,command:"never copy"}}],...{rate:"secret quote",persona:"never copied",command:"no authority"}}]);
 assert.deepEqual(await offerPresets(a),[sample]);assert.deepEqual(await offerPresets(b),[]);
 const raw=(await getSecret(a.accountID,"settings:offer-presets"))!;
 assert.ok(!new TextDecoder().decode(raw).includes("Weekend EUR"));
 await putSecret(b.accountID,"settings:offer-presets",raw);
 await assert.rejects(offerPresets(b),/encrypted records are retained/);
 await offerPresets(a,[{...sample,name:"Renamed"}]);assert.equal((await offerPresets(a))[0].name,"Renamed");
 await offerPresets(a,[]);assert.deepEqual(await offerPresets(a),[]);
});
test("templates reject invalid amounts and unavailable catalog values, preserving saved settings",async()=>{
 const keys=deriveKeys(newPhrase());await offerPresets(keys,[sample]);
 for(const patch of [{paymentOptions:[{method:"retired",seconds:14400}]},{paymentOptions:[]},{paymentOptions:[...sample.paymentOptions,...sample.paymentOptions]},{currency:"NOPE"},{minimum:"0"},{maximum:"1"},{premiumBps:0.1},{paymentOptions:[{method:"wise",seconds:3600}]},{paymentOptions:[{method:"wise",seconds:14401}]},{fundingWindow:3600},{rate:"anything",minimum:"garbage"}])await assert.rejects(offerPresets(keys,[{...sample,...patch}]),/saved offer|saved.*terms|amount|decimal|currency|funding window/i);
 assert.deepEqual(await offerPresets(keys),[sample]);
 for(const patch of [{paymentOptions:undefined},{paymentOptions:[{method:"wise"}]},{fundingWindow:undefined}])assert.throws(()=>validatePreset({...sample,...patch} as OfferPreset),/saved/);
 const clean=validatePreset({...sample,name:"  Name  "});assert.equal(clean.name,"Name");
});
test("a session change during encryption cannot overwrite saved offer templates",async(t)=>{
 const keys=deriveKeys(newPhrase());await offerPresets(keys,[sample]);
 const original=crypto.subtle.encrypt.bind(crypto.subtle);let current=true;
 const encrypt=t.mock.method(crypto.subtle,"encrypt",async(...args:Parameters<SubtleCrypto["encrypt"]>)=>{
  const result=await original(...args);current=false;return result;
 });
 await assert.rejects(offerPresets(keys,[{...sample,name:"Stale edit"}],()=>{if(!current)throw new Error("Wallet session changed.");}),/session changed/);
 encrypt.mock.restore();assert.deepEqual(await offerPresets(keys),[sample]);
});
test("a session change while the template database opens admits no stale write",async(t)=>{
 const keys=deriveKeys(newPhrase());await offerPresets(keys,[sample]);
 const before=await getSecret(keys.accountID,"settings:offer-presets"),open=indexedDB.open.bind(indexedDB);
 let current=true,opens=0,entered!:()=>void,release=()=>{};
 const started=new Promise<void>(resolve=>entered=resolve);
 const intercept=t.mock.method(indexedDB,"open",(...args:Parameters<typeof indexedDB.open>)=>{
  const req=open(...args);
  if(++opens===2)Object.defineProperty(req,"onsuccess",{set(callback){req.addEventListener("success",()=>{entered();release=()=>callback.call(req,new Event("success"));});}});
  return req;
 });
 try{
  const saving=offerPresets(keys,[{...sample,name:"Stale database edit"}],()=>{if(!current)throw new Error("Wallet session changed.");});
  const rejected=assert.rejects(saving,/session changed/);await started;current=false;release();await rejected;
  intercept.mock.restore();assert.deepEqual(await getSecret(keys.accountID,"settings:offer-presets"),before);
  assert.deepEqual(await offerPresets(keys),[sample]);
 }finally{release();intercept.mock.restore();}
});

test("an older template with a retired method stays removable but cannot start an offer",()=>{
 const old={...sample,id:"retired",paymentOptions:[{method:"cash",seconds:86400}]};
 assert.deepEqual(validatePresets([old,sample]),[old,sample]);
 assert.throws(()=>validatePreset(old),/payment terms/);
 assert.deepEqual(validatePreset(sample),sample);
});
