import {deviceKey,type WalletKeys} from "./keys";
import {validatePresets,type OfferPreset} from "../trade/presets";
import {vaultDatabase} from "./vault";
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

// A late completion must never change another wallet's settings or clear its recovery checks.
export async function saveWalletFlag(account:string, key:"discoveryPending"|"reservationRestorePending"|"receiving"|"delegation", value:boolean) {
  const db=await vaultDatabase();
  try {
    await new Promise<void>((resolve,reject)=>{
      const tx=db.transaction("vault","readwrite",{durability:"strict"}), store=tx.objectStore("vault");
      const current=store.get("current");
      current.onsuccess=()=>{
        if(current.result?.accountID!==account){tx.abort();return;}
        store.put(value,key);
      };
      tx.oncomplete=()=>resolve();
      tx.onerror=tx.onabort=()=>reject(new Error("Could not save wallet settings."));
    });
  } finally { db.close(); }
}

// A successful SDK scan is local to this vault, operator and executor.
export async function walletDiscoveryComplete(account:string,value:string,complete=false):Promise<boolean>{
  const key="walletDiscovery";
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
type CachedWalletSnapshot = {
  accountID: string;
  totalSats?: string;
  availableSats?: string;
  reservedSats?: string;
  recoverableSats?: string;
  pendingRecoverySats?: string;
  renewalSats?: string;
};
type CachedNetworkConfig = {
  origin: string;
  config: import("../api.gen").components["schemas"]["WalletNetwork"];
};
export function walletSnapshotWriter(current:()=>void,save=saveWalletSnapshot){
  let latest:{encoded:string}|undefined;
  return (snapshot:CachedWalletSnapshot)=>{
    const encoded=JSON.stringify(snapshot);
    if(latest?.encoded===encoded)return;
    const write={encoded};
    latest=write;
    void save(snapshot,current).catch(()=>{if(latest===write)latest=undefined;});
  };
}
async function saveWalletSnapshot(snapshot: CachedWalletSnapshot,current=()=>{}): Promise<void> {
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
          // A missing marker cannot establish that the wallet has no pending reservations.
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

// Active routes and their history commit together, including on the first save.
export async function saveReplicas(relays: string[], current=()=>{}) {
  const db=await vaultDatabase();
  try {
    current();
    return await new Promise<string[]>((resolve,reject)=>{
      const tx=db.transaction("vault","readwrite",{durability:"strict"}),store=tx.objectStore("vault");
      const history=store.get("recoveryLocations");
      let locations:string[];
      history.onsuccess=()=>{
        try{current();}catch{tx.abort();return;}
        locations=[...new Set<string>([...(history.result??[]),...relays])];
        store.put(locations,"recoveryLocations");
        store.put(relays,"replicas");
      };
      tx.oncomplete=()=>resolve(locations);
      tx.onabort=tx.onerror=()=>reject(new Error("Could not save recovery settings."));
    });
  } finally { db.close(); }
}

// Each record holds one complete, device-encrypted state for this account.
export async function getSecret(account:string,key:string):Promise<Uint8Array|undefined>{
  const db=await vaultDatabase();
  try{return await new Promise((resolve,reject)=>{
    const req=db.transaction("vault").objectStore("vault").get(`secret:${key}:${account}`);
    req.onsuccess=()=>resolve(req.result as Uint8Array|undefined);req.onerror=()=>reject(new Error("Could not read encrypted wallet storage."));
  });}finally{db.close();}
}
export async function putSecret(account:string,key:string,value:Uint8Array,current=()=>{}):Promise<void>{
  const db=await vaultDatabase();
  try{current();await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction("vault","readwrite",{durability:"strict"}),store=tx.objectStore("vault");
    store.put(value,`secret:${key}:${account}`);
    tx.oncomplete=()=>resolve();tx.onerror=tx.onabort=()=>reject(new Error("Could not retain encrypted wallet storage."));
  });}finally{db.close();}
}

// Serialize each encrypted settings row independently of financial work.
const settingsWork = new Map<string, Promise<unknown>>();
export async function encryptedSetting<T>(
  keys:WalletKeys, name:string, fallback:T, validate:(value:unknown)=>T,
  change:{replace:()=>T}|{merge:(saved:T)=>T}|undefined, current:()=>void,
):Promise<T>{
  current();
  const account=keys.accountID, workKey=account+":"+name, previous=settingsWork.get(workKey);
  const work=(async()=>{
    await previous?.catch(()=>{});
    current();
    const raw=!change||"merge" in change?await getSecret(account,name):undefined;
    current();
    if(!raw&&!change)return fallback;
    const scope=await deviceScope(account);current();
    const key=await crypto.subtle.importKey("raw",new Uint8Array(deviceKey(keys,scope)),"AES-GCM",false,["encrypt","decrypt"]);current();
    const additionalData=new TextEncoder().encode(`arket.settings.v1\0${account}\0${name}`);
    let saved=fallback;
    if(raw){
      try{
        const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:raw.slice(0,12),additionalData},key,raw.slice(12));
        saved=validate(JSON.parse(new TextDecoder().decode(plain)));
      }catch{throw new Error("Could not read saved settings. The encrypted records are retained.");}
      current();
    }
    if(!change)return saved;
    const next="replace" in change?change.replace():change.merge(saved);
    // Replacements skip the read, so "saved" is just the fallback in that case.
    if("merge" in change&&next===saved)return saved;
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData},key,new TextEncoder().encode(JSON.stringify(next))));
    const out=new Uint8Array(iv.length+cipher.length);
    out.set(iv);out.set(cipher,iv.length);
    current();await putSecret(account,name,out,current);current();
    return next;
  })();
  settingsWork.set(workKey,work);
  try{return await work;}finally{if(settingsWork.get(workKey)===work)settingsWork.delete(workKey);}
}

export function offerPresets(keys:WalletKeys,values?:OfferPreset[],current=()=>{}):Promise<OfferPreset[]>{
  return encryptedSetting<OfferPreset[]>(keys,"settings:offer-presets",[],value=>validatePresets(value as OfferPreset[]),
    values===undefined?undefined:{replace:()=>validatePresets(values)},current);
}

export function automaticSaleFunding(keys:WalletKeys,enabled?:boolean,current=()=>{}):Promise<boolean>{
  return encryptedSetting<boolean>(keys,"settings:automatic-sale-funding",false,value=>value===true,
    enabled===undefined?undefined:{replace:()=>enabled===true},current);
}

// The only persistent hint for Lightning Receive. The address, token and
// provider response never belong in this setting.
export function usedLightningReceiver(keys:WalletKeys,current:()=>void,remember=false){
  return encryptedSetting<boolean>(keys,"settings:used-lightning-receiver",false,value=>value===true,
    remember?{replace:()=>true}:undefined,current);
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
