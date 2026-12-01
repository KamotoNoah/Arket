import {deviceKey,type WalletKeys} from "./keys";
import {validatePresets,type OfferPreset} from "../trade/presets";
import {vaultDatabase,type VaultEnvelope} from "./vault";
// Public installation salt, not a spending/device secret. Deriving the device
// signer from this salt and the unlocked coordination key preserves the same
// browser's identity across reload while fresh profiles remain distinct.
export async function deviceScope(account:string):Promise<string>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction("vault","readwrite",{durability:"strict"}),store=tx.objectStore("vault");
    const request=store.get(`device:${account}`);let value:string;
    request.onsuccess=()=>{
      value=request.result??crypto.randomUUID();
      if(typeof value!=="string"||!/^[0-9a-f-]{36}$/.test(value)){tx.abort();return;}
      if(!request.result)store.add(value,`device:${account}`);
    };
    tx.oncomplete=()=>resolve(value);tx.onerror=tx.onabort=()=>reject(new Error("Could not retain this device's trade identity."));
  });}finally{db.close();}
}
export {loadVault} from "./vault";

// Secrets enter IndexedDB only as the authenticated ciphertext envelope. SDK
// repositories have separate per-wallet names and remain its source of truth.
export async function installVault(envelope: VaultEnvelope, discover = false, ordinaryOnly = false): Promise<void> {
  const db = await vaultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("vault", "readwrite", { durability: "strict" });
      // add(), not put(): a failed/repeated restore must never replace this vault.
      tx.objectStore("vault").add(envelope, "current");
      if (discover) tx.objectStore("vault").put(true, "discoveryPending");
      tx.objectStore("vault").put(discover&&!ordinaryOnly,"reservationRestorePending");
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () =>
        reject(
          new Error(
            "A vault already exists here, or storage could not save it.",
          ),
        );
    });
  } finally {
    db.close();
  }
}

// A phrase does not encode Arket's old unsent approvals/reservations. An absent
// marker is unknown, including profiles opened before this admission check.
// New wallets start with no historical reservations; normal unlock is local.
export async function reservationRestorePending(completedAccount?:string):Promise<boolean>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction("vault",completedAccount?"readwrite":"readonly"),store=tx.objectStore("vault");
    if(completedAccount){
      const vault=store.get("current");
      vault.onsuccess=()=>{if(vault.result?.accountID!==completedAccount){tx.abort();return;}store.put(false,"reservationRestorePending");};
      tx.oncomplete=()=>resolve(false);
    }
    else{const read=store.get("reservationRestorePending");read.onsuccess=()=>resolve(read.result!==false);}
    tx.onerror=tx.onabort=()=>reject(new Error("Could not save financial reservation restoration."));
  });}finally{db.close();}
}

// Phrase discovery stays pending across interrupted setup.
export async function completeDiscovery(account: string): Promise<void> {
  const db = await vaultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("vault", "readwrite", { durability: "strict" });
      const store = tx.objectStore("vault");
      const current = store.get("current");
      current.onsuccess = () => {
        if (current.result?.accountID !== account) {
          tx.abort();
          return;
        }
        store.delete("discoveryPending");
      };
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(new Error("Could not save wallet discovery progress."));
    });
  } finally { db.close(); }
}

// Completion markers for each successful scan family. They are local scan
// progress, never input eligibility or spending authority. Bind them to this
// vault and provider so a delegate retry or a reopen does not repeat a
// finished scan; the SDK scan has no type filter, so skipping is all-or-nothing.
async function discoveryMarked(account:string,key:"ordinaryDiscovery"|"delegateDiscovery",value:string,complete:boolean):Promise<boolean>{
  const db=await vaultDatabase();
  try{return await new Promise<boolean>((resolve,reject)=>{
    // A completion marker written during a scan must survive an immediate
    // reload; otherwise the next unlock repeats the whole Bitcoin pass.
    const tx=db.transaction("vault",complete?"readwrite":"readonly",complete?{durability:"strict"}:undefined),store=tx.objectStore("vault");
    const current=store.get("current"),saved=store.get(key);
    saved.onsuccess=()=>{
      if(current.result?.accountID!==account){tx.abort();return;}
      if(complete)store.put(value,key);
    };
    tx.oncomplete=()=>resolve(complete||saved.result===value);
    tx.onerror=tx.onabort=()=>reject(new Error("Could not retain wallet discovery progress."));
  });}finally{db.close();}
}
export const ordinaryDiscoveryComplete=(account:string,provider:string,complete=false)=>discoveryMarked(account,"ordinaryDiscovery",provider,complete);
export const delegateDiscoveryComplete=(account:string,provider:string,url:string,complete=false)=>discoveryMarked(account,"delegateDiscovery",`${provider}|${url}`,complete);

export type CachedWalletSnapshot = {
  accountID: string;
  address?: string;
  totalSats?: string;
  availableSats?: string;
  reservedSats?: string;
  delegationReservedSats?: string;
  recoverableSats?: string;
  pendingRecoverySats?: string;
  belowMinimum?: { sats: string; minimum: string };
};
export type CachedNetworkConfig = {
  origin: string;
  config: import("../api.gen").components["schemas"]["WalletNetwork"];
};
export async function saveWalletSnapshot(snapshot: CachedWalletSnapshot,current=()=>{}): Promise<void> {
  const db = await vaultDatabase();
  try {
    current();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("vault", "readwrite");
      tx.objectStore("vault").put(snapshot, "walletSnapshot");
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error("Could not cache wallet snapshot."));
    });
  } finally {
    db.close();
  }
}
export async function saveNetworkConfig(origin: string, config: CachedNetworkConfig["config"]): Promise<void> {
  const db = await vaultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("vault", "readwrite");
      tx.objectStore("vault").put({ origin, config } satisfies CachedNetworkConfig, "networkConfig");
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error("Could not cache network configuration."));
    });
  } finally {
    db.close();
  }
}

export async function loadWalletSettings(): Promise<{
  replicas: string[] | undefined;
  recoveryLocations: string[] | undefined;
  receivingEnabled: boolean | undefined;
  delegationEnabled: boolean;
  discoveryRequired: boolean;
  marketRecoveryRequired: boolean;
  networkConfig?: CachedNetworkConfig;
  walletSnapshot?: CachedWalletSnapshot;
}> {
  const db = await vaultDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const store = db.transaction("vault").objectStore("vault");
      const replicas = store.get("replicas");
      const recoveryLocations = store.get("recoveryLocations");
      const receiving = store.get("receiving");
      const delegation = store.get("delegation");
      const discovery = store.get("discoveryPending");
      const reservations = store.get("reservationRestorePending");
      const networkConfig = store.get("networkConfig");
      const walletSnapshot = store.get("walletSnapshot");
      store.transaction.oncomplete = () =>
        resolve({
          replicas: replicas.result,
          recoveryLocations: recoveryLocations.result,
          receivingEnabled:
            typeof receiving.result === "boolean" ? receiving.result : undefined,
          delegationEnabled: delegation.result !== false,
          discoveryRequired: discovery.result === true,
          marketRecoveryRequired: reservations.result !== false,
          networkConfig: networkConfig.result as CachedNetworkConfig | undefined,
          walletSnapshot: walletSnapshot.result as CachedWalletSnapshot | undefined,
        });
      store.transaction.onerror = store.transaction.onabort = () =>
        reject(new Error("Could not read wallet settings."));
    });
  } finally {
    db.close();
  }
}

export async function loadReplicas(key:"replicas"|"recoveryLocations"="replicas"): Promise<string[] | undefined> {
  const db = await vaultDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction("vault")
        .objectStore("vault")
        .get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(new Error("Could not read recovery settings."));
    });
  } finally {
    db.close();
  }
}
export async function saveReplicas(relays: string[]) {
  const db = await vaultDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("vault", "readwrite", { durability: "strict" });
      const store=tx.objectStore("vault");
      const previous=store.get("replicas");
      previous.onsuccess=()=>{
        const locations=store.get("recoveryLocations");
        locations.onsuccess=()=>{
          store.put([...new Set([...(locations.result??[]),...(previous.result??[]),...relays])],"recoveryLocations");
          store.put(relays,"replicas");
        };
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () =>
        reject(new Error("Could not save recovery settings."));
    });
  } finally {
    db.close();
  }
}
export async function receivingEnabled(enabled?:boolean):Promise<boolean|undefined>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction("vault",enabled===undefined?"readonly":"readwrite");
    const store=tx.objectStore("vault");
    if(enabled===undefined){const request=store.get("receiving");request.onsuccess=()=>resolve(typeof request.result==="boolean"?request.result:undefined);}
    else {store.put(enabled,"receiving");tx.oncomplete=()=>resolve(enabled);}
    tx.onerror=tx.onabort=()=>reject(new Error("Could not save receiving settings."));
  });}finally{db.close();}
}
export async function delegationEnabled(enabled?:boolean):Promise<boolean>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction("vault",enabled===undefined?"readonly":"readwrite",{durability:"strict"});
    const store=tx.objectStore("vault");
    if(enabled===undefined){const read=store.get("delegation");read.onsuccess=()=>resolve(read.result!==false);}
    else{store.put(enabled,"delegation");tx.oncomplete=()=>resolve(enabled);}
    tx.onerror=tx.onabort=()=>reject(new Error("Could not save offline renewal settings."));
  });}finally{db.close();}
}

// Secrets of the same class as the vault phrase (standing passes and their
// pending blind requests) persist only as AES-GCM ciphertext produced from
// the caller's device-derived key, under account-scoped vault rows. A
// commit moves every member of one state change in a single transaction.
export async function getSecret(account:string,key:string):Promise<Uint8Array|undefined>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const req=db.transaction("vault").objectStore("vault").get(`secret:${key}:${account}`);
    req.onsuccess=()=>resolve(req.result as Uint8Array|undefined);req.onerror=()=>reject(new Error("Could not read encrypted wallet storage."));
  });}finally{db.close();}
}
// One logical owner lists its own account-scoped records; callers receive
// the raw ciphertext and authenticate each row against its own context.
export async function listSecrets(account:string,prefix:string):Promise<Array<[string,Uint8Array]>>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const rows:Array<[string,Uint8Array]>=[];
    const req=db.transaction("vault").objectStore("vault").openCursor(IDBKeyRange.bound(`secret:${prefix}`,`secret:${prefix}￿`));
    req.onsuccess=()=>{const cursor=req.result;
      if(cursor){if(String(cursor.key).endsWith(`:${account}`))rows.push([String(cursor.key),cursor.value as Uint8Array]);cursor.continue();}else resolve(rows);};
    req.onerror=()=>reject(new Error("Could not read encrypted wallet storage."));
  });}finally{db.close();}
}
// Key-only, account-filtered discovery; never materialize encrypted values just
// to test whether unresolved work exists. The limit bounds returned keys.
export async function secretKeys(account:string,prefix:string,limit=Infinity):Promise<string[]>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const keys:string[]=[];
    const req=db.transaction("vault").objectStore("vault").openKeyCursor(IDBKeyRange.bound(`secret:${prefix}`,`secret:${prefix}\uffff`));
    req.onsuccess=()=>{const cursor=req.result;
      if(!cursor){resolve(keys);return;}
      const key=String(cursor.key);
      if(key.endsWith(`:${account}`))keys.push(key.slice("secret:".length,-(`:${account}`).length));
      if(keys.length>=limit)resolve(keys);else cursor.continue();
    };
    req.onerror=()=>reject(new Error("Could not read encrypted wallet storage."));
  });}finally{db.close();}
}
export async function putSecrets(account:string,writes:Array<[string,Uint8Array]>,deletes:string[],current=()=>{}):Promise<void>{
  const db=await vaultDatabase();
  try{current();await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction("vault","readwrite",{durability:"strict"}),store=tx.objectStore("vault");
    for(const [key,value] of writes)store.put(value,`secret:${key}:${account}`);
    for(const key of deletes)store.delete(`secret:${key}:${account}`);
    tx.oncomplete=()=>resolve();tx.onerror=tx.onabort=()=>reject(new Error("Could not retain encrypted wallet storage."));
  });}finally{db.close();}
}

// Serialize each encrypted settings row independently of financial work.
const settingsWork = new Map<string, Promise<unknown>>();
async function encryptedSetting<T>(
  keys:WalletKeys, name:string, fallback:T, validate:(value:unknown)=>T,
  change:{replace:()=>T}|{merge:(saved:T)=>T}|undefined, current:()=>void,
):Promise<T>{
  current();
  const account=keys.accountID, workKey=account+":"+name, previous=settingsWork.get(workKey);
  const work=(async()=>{
    await previous?.catch(()=>{});
    current();
    const scope=await deviceScope(account);current();
    const key=await crypto.subtle.importKey("raw",new Uint8Array(deviceKey(keys,scope)),"AES-GCM",false,["encrypt","decrypt"]);current();
    const additionalData=new TextEncoder().encode(`arket.settings.v1\0${account}\0${name}`);
    let saved=fallback;
    if(!change||"merge" in change){
      const raw=await getSecret(account,name);current();
      if(raw){
        try{
          const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw.slice(0,12),additionalData},key,raw.slice(12));
          saved=validate(JSON.parse(new TextDecoder().decode(plain)));
        }catch{throw new Error("Could not read saved settings. The encrypted records are retained.");}
        current();
      }
    }
    if(!change)return saved;
    const next="replace" in change?change.replace():change.merge(saved);
    if(next===saved)return saved;
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData},key,new TextEncoder().encode(JSON.stringify(next))));
    const out=new Uint8Array(iv.length+cipher.length);
    out.set(iv);out.set(cipher,iv.length);
    current();await putSecrets(account,[[name,out]],[],current);current();
    return next;
  })();
  settingsWork.set(workKey,work);
  try{return await work;}finally{if(settingsWork.get(workKey)===work)settingsWork.delete(workKey);}
}

export function offerPresets(keys:WalletKeys,values?:OfferPreset[],current=()=>{}):Promise<OfferPreset[]>{
  return encryptedSetting<OfferPreset[]>(keys,"settings:offer-presets",[],value=>validatePresets(value as OfferPreset[]),
    values===undefined?undefined:{replace:()=>validatePresets(values)},current);
}

export type TradeUpdateRead = { baseline?:string; trades:Record<string,string> };
export type TradeUpdateMark = { baseline:string } | { trade:string; through:string };
const validSequence=(value:unknown):value is string=>typeof value==="string"&&/^\d{1,19}$/.test(value);
const validTradeID=(value:unknown):value is string=>typeof value==="string"&&/^[0-9a-f-]{36}$/.test(value);

function validateTradeUpdateRead(value:unknown):TradeUpdateRead{
  const saved=value as Partial<TradeUpdateRead>|null;
  if(!saved||!saved.trades||typeof saved.trades!=="object"||Array.isArray(saved.trades)||
     saved.baseline!==undefined&&!validSequence(saved.baseline)||
     Object.entries(saved.trades).some(([trade,seq])=>!validTradeID(trade)||!validSequence(seq)))
    throw new Error("Invalid trade updates read position.");
  return {baseline:saved.baseline,trades:saved.trades};
}

export function tradeUpdateRead(keys:WalletKeys,mark:TradeUpdateMark|undefined,current:()=>void):Promise<TradeUpdateRead>{
  return encryptedSetting<TradeUpdateRead>(keys,"settings:trade-updates",{trades:{}},validateTradeUpdateRead,mark&&{merge:saved=>{
    if("baseline" in mark){
      if(!validSequence(mark.baseline))throw new Error("Invalid trade updates baseline.");
      return saved.baseline===undefined?{...saved,baseline:mark.baseline}:saved;
    }
    if(!validTradeID(mark.trade)||!validSequence(mark.through))throw new Error("Invalid trade updates read position.");
    const previous=saved.trades[mark.trade]??saved.baseline??"0";
    if(BigInt(mark.through)<=BigInt(previous))return saved;
    return {...saved,trades:{...saved.trades,[mark.trade]:mark.through}};
  }},current);
}

export function cachedActivity(keys:WalletKeys,rows:import("./activity").WalletActivity[]|undefined,current:()=>void){
  type Row=import("./activity").WalletActivity;
  return encryptedSetting<Row[]>(keys,"settings:cached-activity",[],value=>Array.isArray(value)?value.slice(0,50):[],
    rows&&{merge:saved=>JSON.stringify(saved)===JSON.stringify(rows)?saved:rows.slice(0,50)},current);
}

function validateCachedTrades(value:unknown):import("../protocol").Trade[]{
  if(!Array.isArray(value))return [];
  return value.filter((item):item is import("../protocol").Trade=>
    !!item&&typeof item==="object"&&validTradeID((item as {id?:unknown}).id)&&
    validSequence((item as {revision?:unknown}).revision)&&typeof (item as {state?:unknown}).state==="string"
  ).slice(0,50);
}
export function cachedTrades(keys:WalletKeys,incoming?:import("../protocol").Trade[],current=()=>{}):Promise<import("../protocol").Trade[]>{
  return encryptedSetting<import("../protocol").Trade[]>(keys,"settings:cached-trades",[],validateCachedTrades,
    incoming&&{merge:saved=>{
      const map=new Map(saved.map(trade=>[trade.id,trade]));
      let changed=false;
      for(const trade of incoming){
        if(!validTradeID(trade.id)||!validSequence(trade.revision))continue;
        const prev=map.get(trade.id);
        if(!prev||BigInt(trade.revision)>BigInt(prev.revision)||trade.revision===prev.revision&&(trade.state!==prev.state||!prev.details&&!!trade.details)){
          map.set(trade.id,prev?.revision===trade.revision?{...prev,...trade,details:trade.details??prev.details}:trade);
          changed=true;
        }
      }
      if(!changed)return saved;
      return [...map.values()].slice(-50);
    }},current).catch(()=>[]);
}
