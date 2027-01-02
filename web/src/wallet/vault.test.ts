import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveKeys,
  tradeKeys,
  tradeActor,
  tradeChatPublicKey,
  tradeIdentity,
  signTrade,
  newPhrase,
  normalizePhrase,
  escrowKey,
  deviceKey,
} from "./keys";
import {
  decryptPhrase, encryptPhrase, exportDeviceVaultKey, openDeviceVault, vaultDeviceBinding,
  saveSessionCapsule, takeSessionCapsule, clearSessionCapsule, vaultDatabase, installVault, loadVault, removeVault,
} from "./vault";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hex } from "../protocol";
import "fake-indexeddb/auto";
import {IDBFactory} from "fake-indexeddb";
import { saveWalletFlag, loadWalletSettings, saveReplicas, deviceScope } from "./storage";

test("device access opens the existing password vault and is bound to its exact installation",async()=>{
  const password="fixture-wallet-password",phrase=newPhrase(),account="ba".repeat(32);
  const vault=await encryptPhrase(phrase,password,account);
  const restored=await encryptPhrase(phrase,password,account);
  const binding=vaultDeviceBinding(vault);
  assert.notEqual(vaultDeviceBinding(restored),binding);
  await assert.rejects(exportDeviceVaultKey(vault,"not-the-right-password"),/Incorrect password/);
  const key=await exportDeviceVaultKey(vault,password);
  const wrongVault=key.slice(),wrongKey=new Uint8Array(32);
  await assert.rejects(openDeviceVault(restored,binding,wrongVault),/Use your wallet password/);
  assert.ok(wrongVault.every(value=>value===0));
  await assert.rejects(openDeviceVault(vault,binding,wrongKey),/Use your wallet password/);
  assert.equal(await openDeviceVault(vault,binding,key),phrase);
  assert.ok(key.every(value=>value===0));
  assert.equal(await decryptPhrase(vault,password),phrase);
});

test("phrase discovery progress is atomic with the vault and cannot replace saved recovery locations", async () => {
  const envelope = await encryptPhrase(newPhrase(), "fixture-long-password", "11".repeat(32));
  const relays = ["wss://saved-a.example", "wss://saved-b.example"];
  assert.deepEqual(await installVault(envelope,"restore"),{discoveryRequired:true,marketRecoveryRequired:true});
  assert.equal((await loadWalletSettings()).marketRecoveryRequired,true);
  await assert.rejects(installVault(envelope,"ordinary"),/vault already exists/);
  assert.equal((await loadWalletSettings()).marketRecoveryRequired,true);
  await saveReplicas(relays);
  assert.equal((await loadWalletSettings()).discoveryRequired, true);
  await assert.rejects(installVault(envelope,"new"), /vault already exists/);
  assert.equal((await loadWalletSettings()).discoveryRequired, true);
  assert.deepEqual((await loadWalletSettings()).replicas, relays);
  assert.equal((await loadVault())?.accountID, envelope.accountID);
  await assert.rejects(saveWalletFlag("12".repeat(32),"discoveryPending",false));
  assert.equal((await loadWalletSettings()).discoveryRequired, true);
  await saveWalletFlag(envelope.accountID,"discoveryPending",false);
  assert.equal((await loadWalletSettings()).discoveryRequired, false);
  assert.deepEqual((await loadWalletSettings()).replicas, relays);
  await assert.rejects(saveWalletFlag("12".repeat(32),"reservationRestorePending",false));
  assert.equal((await loadWalletSettings()).marketRecoveryRequired,true,"another session cannot clear this account's admission");
  await saveWalletFlag(envelope.accountID,"reservationRestorePending",false);
  assert.equal((await loadWalletSettings()).marketRecoveryRequired,false);
});

test("receiving and offline renewal persist only for the installed wallet",async()=>{
  const previous=globalThis.indexedDB;
  globalThis.indexedDB=new IDBFactory();
  try{
    const id="14".repeat(32);
    assert.deepEqual(await installVault(await encryptPhrase(newPhrase(),"fixture-long-password",id),"new"),
      {discoveryRequired:false,marketRecoveryRequired:false});
    const initial=await loadWalletSettings();
    assert.equal(initial.receivingEnabled,undefined);
    assert.equal(initial.delegationEnabled,true);
    assert.equal(initial.readReceipts,true);
    for(const key of ["receiving","delegation","readReceipts"] as const){
      await saveWalletFlag(id,key,false);
      await assert.rejects(saveWalletFlag("15".repeat(32),key,true));
    }
    const saved=await loadWalletSettings();
    assert.equal(saved.receivingEnabled,false);
    assert.equal(saved.delegationEnabled,false);
    assert.equal(saved.readReceipts,false);
  }finally{globalThis.indexedDB=previous;}
});

test("trade device identity survives a same-profile reload and differs in fresh storage",async()=>{
  const original=globalThis.indexedDB,phrase=newPhrase();
  const first=deriveKeys(phrase),restored=deriveKeys(phrase);
  let a:Uint8Array|undefined,b:Uint8Array|undefined,c:Uint8Array|undefined;
  try{
    const scope=await deviceScope(first.accountID);
    assert.equal(await deviceScope(first.accountID),scope);
    a=deviceKey(first,scope);b=deviceKey(restored,await deviceScope(restored.accountID));
    assert.deepEqual(ed25519.getPublicKey(a),ed25519.getPublicKey(b));
    globalThis.indexedDB=new IDBFactory();
    c=deviceKey(restored,await deviceScope(restored.accountID));
    assert.notDeepEqual(ed25519.getPublicKey(a),ed25519.getPublicKey(c));
  }finally{
    globalThis.indexedDB=original;a?.fill(0);b?.fill(0);c?.fill(0);
    for(const keys of [first,restored]){keys.coordination.fill(0);keys.lifecycles.fill(0);keys.recovery.fill(0);}
  }
});

test("ordinary import is explicit, durable and cannot replace an existing Arket vault",async()=>{
  const previous=globalThis.indexedDB;
  globalThis.indexedDB=new IDBFactory();
  try{
  const envelope=await encryptPhrase(newPhrase(),"fixture-long-password","22".repeat(32));
  await installVault(envelope,"ordinary");
  assert.equal((await loadWalletSettings()).discoveryRequired,true);
  assert.equal((await loadWalletSettings()).marketRecoveryRequired,false);
  assert.equal((await loadVault())?.accountID,envelope.accountID);
  }finally{globalThis.indexedDB=previous;}
});

test("one phrase restores Bitcoin and recovery while every trade has distinct persona and chat keys", async () => {
  const phrase = newPhrase();
  const first = deriveKeys(phrase);
  const restored = deriveKeys(
    normalizePhrase(`  ${phrase.toUpperCase().replaceAll(" ", "  ")}  `),
  );
  assert.ok(first.accountID === restored.accountID);
  assert.ok(first.recoveryPublicKey === restored.recoveryPublicKey);
  assert.ok(first.coordinationPublicKey === restored.coordinationPublicKey);
  assert.ok(
    hex(await first.bitcoin.xOnlyPublicKey()) ===
      hex(await restored.bitcoin.xOnlyPublicKey()),
  );
  const tradeID = crypto.randomUUID();
  const a = tradeKeys(first, tradeID);
  const b = tradeKeys(first, crypto.randomUUID());
  const again = tradeKeys(restored, tradeID);
  assert.equal(tradeActor(restored,tradeID),a.actor);
  assert.equal(tradeChatPublicKey(restored,tradeID),a.chatPublicKey);
  assert.deepEqual(tradeIdentity(first,tradeID),{actor:a.actor,chatPublicKey:a.chatPublicKey});
  const generation=crypto.randomUUID(),escrow=escrowKey(first,tradeID,generation),recoveredEscrow=escrowKey(restored,tradeID,generation);
  assert.ok(hex(escrow)===hex(recoveredEscrow));
  assert.ok(hex(escrow)!==hex(escrowKey(first,tradeID,crypto.randomUUID())));
  assert.ok(hex(escrow)!==hex(escrowKey(first,crypto.randomUUID(),generation)));
  assert.ok(hex(escrow)!==hex(a.chat) && hex(escrow)!==hex(a.persona));
  escrow.fill(0);recoveredEscrow.fill(0);
  assert.ok(a.actor === again.actor && a.chatPublicKey === again.chatPublicKey);
  assert.ok(
    new Set([
      first.accountID,
      a.actor,
      a.chatPublicKey,
      b.actor,
      b.chatPublicKey,
      first.recoveryPublicKey,
      first.coordinationPublicKey,
      hex(await first.bitcoin.xOnlyPublicKey()),
    ]).size === 8,
  );
  const message = new TextEncoder().encode("arket.keys.test");
  assert.ok(
    ed25519.verify(
      ed25519.sign(message, a.persona),
      message,
      ed25519.getPublicKey(again.persona),
    ),
  );
  assert.ok(
    !ed25519.verify(
      ed25519.sign(message, a.persona),
      message,
      ed25519.getPublicKey(b.persona),
    ),
  );
  assert.ok(
    signTrade(message, first, tradeID) ===
      hex(ed25519.sign(message, a.persona)),
  );
  assert.throws(() => normalizePhrase("invalid input"));
});

test("vault uses fresh authenticated encryption and refuses wrong passwords or altered metadata", async () => {
  const phrase = newPhrase();
  const accountID = deriveKeys(phrase).accountID;
  const password = crypto.randomUUID();
  const encrypted = await encryptPhrase(phrase, password, accountID);
  // Never include plaintext/keys as assertion operands, so a failure cannot print them.
  assert.ok((await decryptPhrase(encrypted, password)) === phrase);
  assert.ok(!new TextDecoder().decode(encrypted.ciphertext).includes(phrase));
  const second = await encryptPhrase(phrase, password, accountID);
  assert.ok(hex(encrypted.iv) !== hex(second.iv));
  assert.ok(hex(encrypted.salt) !== hex(second.salt));
  await assert.rejects(
    decryptPhrase(encrypted, crypto.randomUUID()),
    /Incorrect password/,
  );
  await assert.rejects(
    decryptPhrase({ ...encrypted, accountID: "a".repeat(64) }, password),
    /Incorrect password/,
  );
  const tampered = encrypted.ciphertext.slice(0);
  new Uint8Array(tampered)[0] ^= 1;
  await assert.rejects(
    decryptPhrase({ ...encrypted, ciphertext: tampered }, password),
    /Incorrect password/,
  );
  await assert.rejects(
    encryptPhrase(phrase, "short", accountID),
    /at least 12/,
  );
});

test("committing recovery service replacement retains all original locations",async()=>{
  const previous=globalThis.indexedDB;
  globalThis.indexedDB=new IDBFactory();
  try{
    const first=["wss://a.example/","wss://b.example/"];
    const next=[first[0],"wss://replacement.example/"];
    const all=[...first,next[1]];
    assert.deepEqual(await saveReplicas(first),first);
    assert.deepEqual(await saveReplicas(next),all);
    const saved=await loadWalletSettings();
    assert.deepEqual(saved.replicas,next);
    assert.deepEqual(saved.recoveryLocations,all);
    assert.deepEqual(await saveReplicas(first),all);
    assert.deepEqual((await loadWalletSettings()).replicas,first);
  }finally{globalThis.indexedDB=previous;}
});

for(const mode of ['success','different account','aborted commit'] as const)test(`logout removes only the expected saved sign-in: ${mode}`,async t=>{
 const original=indexedDB;globalThis.indexedDB=new IDBFactory();
 try{
  const account='45'.repeat(32),envelope=await encryptPhrase(newPhrase(),'fixture-long-password',account);
  await installVault(envelope,"restore");await saveReplicas(['wss://saved.example/','wss://another.example/']);const device=await deviceScope(account);
  const db=await vaultDatabase();await new Promise<void>((resolve,reject)=>{const tx=db.transaction('vault','readwrite');tx.objectStore('vault').put({ciphertext:'retained exact attempt'},'secret:pending');tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});db.close();
  if(mode==='aborted commit'){
   const del=IDBObjectStore.prototype.delete;t.mock.method(IDBObjectStore.prototype,'delete',function(this:IDBObjectStore,...args:Parameters<typeof del>){const request=del.apply(this,args);if(args[0]==='walletDiscovery')this.transaction.abort();return request;});
  }
  if(mode==='success'){await removeVault(account);assert.equal(await loadVault(),undefined);}
  else{await assert.rejects(removeVault(mode==='different account'?'46'.repeat(32):account));assert.equal((await loadVault())?.accountID,account);}
  t.mock.restoreAll();assert.equal(await deviceScope(account),device);assert.deepEqual((await loadWalletSettings()).replicas,['wss://saved.example/','wss://another.example/']);
  const check=await vaultDatabase();const secret=await new Promise(resolve=>{const request=check.transaction('vault').objectStore('vault').get('secret:pending');request.onsuccess=()=>resolve(request.result);});check.close();assert.deepEqual(secret,{ciphertext:'retained exact attempt'});
 }finally{t.mock.restoreAll();globalThis.indexedDB=original;}
});

test("the session capsule persists under a non-extractable key that only its own ticket clears",async()=>{
  const previous=globalThis.indexedDB;globalThis.indexedDB=new IDBFactory();
  try{
    const ticket="cd".repeat(32),other="ef".repeat(32),capsule={iv:crypto.getRandomValues(new Uint8Array(12)),ciphertext:crypto.getRandomValues(new Uint8Array(48)).buffer as ArrayBuffer};
    await saveSessionCapsule(ticket,capsule);
    assert.equal(await takeSessionCapsule(other),undefined,"another ticket cannot open the capsule");
    const opened=await takeSessionCapsule(ticket);
    assert.deepEqual([...opened!.iv],[...capsule.iv]);assert.deepEqual(new Uint8Array(opened!.ciphertext),new Uint8Array(capsule.ciphertext));
    assert.ok(await takeSessionCapsule(ticket),"taking does not consume the saved capsule");
    await clearSessionCapsule(other);assert.ok(await takeSessionCapsule(ticket),"another ticket's clear keeps it");
    const stored=await (async()=>{const db=await vaultDatabase();try{return await new Promise<Record<string,unknown>>(resolve=>{const read=db.transaction("vault").objectStore("vault").get("session");read.onsuccess=()=>resolve(read.result);});}finally{db.close();}})();
    assert.ok(stored.key instanceof CryptoKey);assert.equal((stored.key as CryptoKey).extractable,false);
    assert.equal(stored.ciphertext,undefined,"no plaintext ciphertext copy");
    await clearSessionCapsule(ticket);assert.equal(await takeSessionCapsule(ticket),undefined);
  }finally{globalThis.indexedDB=previous;}
});

test("storage opening errors explain blocked access and a full disk without exposing platform details",async t=>{
  const database=new IDBFactory(),saved=globalThis.indexedDB;
  globalThis.indexedDB=database;
  t.after(()=>{globalThis.indexedDB=saved;});
  for(const [name,issue] of [["SecurityError","unavailable"],["QuotaExceededError","full"]]){
    t.mock.method(database,"open",()=>{throw new DOMException("private system message",name);},{times:1});
    await assert.rejects(loadVault(),(error:Error)=>{
      assert.equal((error as Error&{issue:string}).issue,issue);
      assert.match(error.message,/storage|space/i);
      assert.doesNotMatch(error.message,/private/);
      return true;
    });
  }
});

test("a blocked vault open refuses promptly and closes a late connection",async t=>{
  const database=new IDBFactory(),saved=globalThis.indexedDB;
  globalThis.indexedDB=database;
  t.after(()=>{globalThis.indexedDB=saved;});
  let closed=false;
  const request={result:{close(){closed=true;}}} as unknown as IDBOpenDBRequest;
  t.mock.method(database,"open",()=>request);
  const opened=vaultDatabase();
  assert.equal(typeof request.onblocked,"function");
  request.onblocked!(new Event("blocked") as IDBVersionChangeEvent);
  await assert.rejects(opened,{issue:"blocked",message:/other Arket windows/});
  request.onsuccess!(new Event("success"));
  assert.equal(closed,true);
});
