import { WalletStorageError } from "./types";
import {APP_STORAGE,DEPLOYMENT,NETWORK} from "../deployment";
import {bytesToHex} from "@noble/hashes/utils.js";
export type VaultEnvelope = {
  format: "arket.vault.v2";
  network: typeof NETWORK;
  accountID: string;
  iterations: 600000;
  salt: Uint8Array<ArrayBuffer>;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
};
const iterations = 600_000;
const encode = (s: string) => new TextEncoder().encode(s);
const aad = (accountID: string) =>
  encode(`arket.vault.v2:${DEPLOYMENT}:${accountID}`);
async function passwordKey(password: string, salt: Uint8Array<ArrayBuffer>, exportForDevice = false) {
  const input = encode(password);
  try {
    const material = await crypto.subtle.importKey(
      "raw",
      input,
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations },
      material,
      { name: "AES-GCM", length: 256 },
      exportForDevice,
      ["encrypt", "decrypt"],
    );
  } finally {
    input.fill(0);
  }
}
export async function encryptPhrase(
  phrase: string,
  password: string,
  accountID: string,
): Promise<VaultEnvelope> {
  if (password.length < 12)
    throw new Error("Use a password with at least 12 characters.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = encode(phrase);
  try {
    const key = await passwordKey(password, salt);
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad(accountID) },
      key,
      plaintext,
    );
    return {
      format: "arket.vault.v2",
      network: NETWORK,
      accountID,
      iterations,
      salt,
      iv,
      ciphertext,
    };
  } finally {
    plaintext.fill(0);
  }
}
function checkVault(envelope: VaultEnvelope) {
  if (
    envelope.format !== "arket.vault.v2" ||
    envelope.network !== NETWORK ||
    envelope.iterations !== iterations ||
    envelope.salt.length !== 16 ||
    envelope.iv.length !== 12 ||
    !/^[0-9a-f]{64}$/.test(envelope.accountID)
  )
    throw new Error("This vault format is not supported.");
}
const decryptVault = (vault: VaultEnvelope, key: CryptoKey) => crypto.subtle.decrypt(
  { name: "AES-GCM", iv: vault.iv, additionalData: aad(vault.accountID) }, key, vault.ciphertext,
);
async function readPhrase(vault: VaultEnvelope, key: CryptoKey){
  const bytes=new Uint8Array(await decryptVault(vault,key));
  try{return new TextDecoder().decode(bytes);}finally{bytes.fill(0);}
}
export async function decryptPhrase(vault: VaultEnvelope, password: string): Promise<string> {
  checkVault(vault);
  try{return await readPhrase(vault,await passwordKey(password,vault.salt));}
  catch{throw new Error("Incorrect password or damaged vault.");}
}

// An enrollment is valid for this exact vault, not for the same phrase after restore.
export function vaultDeviceBinding(vault:VaultEnvelope){
  checkVault(vault);
  return `${vault.accountID}${bytesToHex(vault.salt)}${bytesToHex(vault.iv)}`;
}
export async function exportDeviceVaultKey(vault:VaultEnvelope,password:string){
  checkVault(vault);
  try{
    const key=await passwordKey(password,vault.salt,true);
    new Uint8Array(await decryptVault(vault,key)).fill(0);
    return new Uint8Array(await crypto.subtle.exportKey("raw",key));
  }catch{throw new Error("Incorrect password or damaged vault.");}
}
export async function openDeviceVault(vault:VaultEnvelope,binding:string,raw:Uint8Array<ArrayBuffer>){
  try{
    if(raw.length!==32||vaultDeviceBinding(vault)!==binding)throw new Error("Wallet changed.");
    return await readPhrase(vault,await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["decrypt"]));
  }catch{throw new Error("Biometric unlock is unavailable. Use your wallet password.");}
  finally{raw.fill(0);}
}

// Credential storage is also available after the wallet worker is stopped.
export const walletLockName=(account:string)=>`arket.v2.wallet.${DEPLOYMENT}:${account}`;
export const walletLockWaitMs=5000;
function storageError(error: unknown) {
  return new WalletStorageError(error instanceof DOMException && error.name === "QuotaExceededError" ? "full" : "unavailable");
}
export function vaultDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try { req = indexedDB.open(`${APP_STORAGE}.vault`, 1); }
    catch (error) { reject(storageError(error)); return; }
    req.onupgradeneeded = () => req.result.createObjectStore("vault");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(storageError(req.error));
    req.onblocked = () => {
      // Open requests cannot be cancelled. Release a late connection immediately.
      req.onsuccess = () => req.result.close();
      reject(new WalletStorageError("blocked"));
    };
  });
}

// Secrets enter IndexedDB only as the authenticated ciphertext envelope. SDK
// repositories have separate per-wallet names and remain its source of truth.
export async function installVault(envelope: VaultEnvelope, mode: "new" | "restore" | "ordinary") {
  const progress = {discoveryRequired:mode!=="new", marketRecoveryRequired:mode==="restore"};
  const db = await vaultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("vault", "readwrite", { durability: "strict" });
      const store = tx.objectStore("vault");
      // A failed or repeated restore must never replace this vault.
      store.add(envelope, "current");
      store.put(progress.discoveryRequired, "discoveryPending");
      store.put(progress.marketRecoveryRequired, "reservationRestorePending");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error?.name === "ConstraintError"
        ? new Error("A vault already exists here. Unlock the saved wallet first.")
        : storageError(tx.error));
    });
    return progress;
  } finally {
    db.close();
  }
}

export async function loadVault(): Promise<VaultEnvelope | undefined> {
  const db = await vaultDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const req = db.transaction("vault").objectStore("vault").get("current");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } catch (error) {
    throw storageError(error);
  } finally {
    db.close();
  }
}
// Sign out this vault only. Account-scoped SDK/recovery records, device identity
// and saved backup locations are needed when its phrase is restored here.
export async function removeVault(account:string):Promise<void>{
  const db=await vaultDatabase();
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction("vault","readwrite",{durability:"strict"}),store=tx.objectStore("vault"),request=store.get("current");
    request.onsuccess=()=>{
      if(request.result?.accountID!==account){tx.abort();return;}
      for(const key of ["current","session","walletSnapshot","networkConfig","discoveryPending","reservationRestorePending","walletDiscovery",`secret:settings:cached-trades:${account}`])store.delete(key);
    };
    tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error("Could not remove this wallet's saved sign-in."));
  });}finally{db.close();}
}

type StoredSessionCapsule={
  ticket:string;
  iv:Uint8Array<ArrayBuffer>;
  wrapIv:Uint8Array<ArrayBuffer>;
  key:CryptoKey;
  wrapped:ArrayBuffer;
};
export async function saveSessionCapsule(ticket:string,capsule:import("./reload-session").ReloadCapsule):Promise<void>{
  if(!/^[0-9a-f]{64}$/.test(ticket))return;
  const wrapKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const wrapIv=crypto.getRandomValues(new Uint8Array(12));
  const wrapped=await crypto.subtle.encrypt({name:"AES-GCM",iv:wrapIv,additionalData:encode(ticket)},wrapKey,capsule.ciphertext);
  const db=await vaultDatabase();
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction("vault","readwrite"),store=tx.objectStore("vault");
    store.put({ticket,iv:capsule.iv,wrapIv,key:wrapKey,wrapped} satisfies StoredSessionCapsule,"session");
    tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error("Could not save session capsule."));
  });}finally{db.close();}
}
export async function takeSessionCapsule(ticket:string):Promise<import("./reload-session").ReloadCapsule|undefined>{
  if(!/^[0-9a-f]{64}$/.test(ticket))return;
  const db=await vaultDatabase();
  try{
    const saved=await new Promise<StoredSessionCapsule|undefined>((resolve,reject)=>{
      const req=db.transaction("vault").objectStore("vault").get("session");
      req.onsuccess=()=>resolve(req.result as StoredSessionCapsule|undefined);
      req.onerror=()=>reject(new Error("Could not read session capsule."));
    });
    if(!saved||saved.ticket!==ticket||!(saved.iv instanceof Uint8Array)||saved.iv.length!==12)return;
    if(saved.key&&saved.wrapIv instanceof Uint8Array&&saved.wrapped instanceof ArrayBuffer){
      const ciphertext=await crypto.subtle.decrypt({name:"AES-GCM",iv:saved.wrapIv,additionalData:encode(ticket)},saved.key,saved.wrapped);
      return {iv:saved.iv,ciphertext};
    }

  }catch{return;}
  finally{db.close();}
}
// A cleared ticket never removes a newer tab's replacement capsule.
export async function clearSessionCapsule(ticket?:string):Promise<void>{
  const db=await vaultDatabase();
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction("vault","readwrite"),store=tx.objectStore("vault");
    if(!ticket){store.delete("session");}
    else{
      const request=store.get("session");
      request.onsuccess=()=>{if(!request.result||request.result.ticket===ticket)store.delete("session");};
    }
    tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error("Could not clear session capsule."));
  });}finally{db.close();}
}

// The reload ticket only decrypts its volatile, vault-bound capsule. The
// browser never stores the capsule with the tab's one-use ticket.
async function reloadKey(ticket:string){
  if(!/^[0-9a-f]{64}$/.test(ticket))throw new Error("Invalid wallet reload ticket.");
  const raw=new Uint8Array(await crypto.subtle.digest("SHA-256",encode(ticket)));
  try{return await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["encrypt","decrypt"]);}
  finally{raw.fill(0);}
}

const reloadAAD=(vault:VaultEnvelope)=>encode(`arket.wallet.reload:${DEPLOYMENT}:${vault.accountID}:${vault.salt.join(",")}`);
export async function sealReload(phrase:string,vault:VaultEnvelope,ticket:string){
  const key=await reloadKey(ticket),iv=crypto.getRandomValues(new Uint8Array(12)),plain=encode(phrase);
  try{
    const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:reloadAAD(vault)},key,plain);
    return {iv,ciphertext};
  }finally{plain.fill(0);}
}
export async function openReload(vault:VaultEnvelope,ticket:string,capsule:import("./reload-session").ReloadCapsule){
  const key=await reloadKey(ticket);
  const plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:capsule.iv,additionalData:reloadAAD(vault)},key,capsule.ciphertext));
  try{return new TextDecoder().decode(plain);}
  finally{plain.fill(0);}
}
