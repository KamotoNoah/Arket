import {COORDINATOR,DEPLOYMENT,NETWORK} from "../deployment";
import type { Trade } from "../protocol";
import type { SignedTradeCommand } from "./model";
function requireCommandDeployment(row:{signed?:{command?:{network?:string;coordinator?:string}}}){
  const command=row.signed?.command;
  if(command?.network!==NETWORK || command.coordinator!==COORDINATOR)
    throw new Error("Saved trade command belongs to a different deployment.");
}
export type TradeView=Pick<Trade,"id"|"revision"|"state">;
// Public command/membership indices; vault secrets stay in the wallet worker.
let database: Promise<IDBDatabase> | undefined;
function db() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`arket.v2.market-operations:${DEPLOYMENT}`, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("members",{keyPath:"id"});
      request.result.createObjectStore("views",{keyPath:"id"});
      const commands=request.result.createObjectStore("commands",{keyPath:"id"});
      commands.createIndex("pendingTrade",["status","signed.command.trade_id","signed.command.actor","id"]);
      commands.createIndex("pendingAction",["status","signed.command.action","signed.command.trade_id","signed.command.actor","id"]);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }));
}
// Disposable display hints only; never included in command/financial backups.
export async function rememberTrades(views:TradeView[]):Promise<void>{
  if(!views.length)return;
  const database=await db();return new Promise((resolve,reject)=>{
    const tx=database.transaction("views","readwrite");
    for(const {id,revision,state} of views)tx.objectStore("views").put({id,revision,state});
    tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(tx.error);
  });
}
// Filter before the bounded page, never after an origin-wide limit. The signed
// actor scopes this trade to its account; retries may remove rows behind the cursor.
export async function* pendingCommands<T>(scope:{trade?:string;actor?:string;action?:string;limit?:number}):AsyncGenerator<T>{
  const database=await db(),limit=scope.limit??100;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||Boolean(scope.trade)!==Boolean(scope.actor))
    throw new Error("Invalid pending-command scope.");
  const prefix=["pending",...(scope.action?[scope.action]:[]),...(scope.trade?[scope.trade,scope.actor!]:[])];
  let after:IDBValidKey=prefix;
  for(;;){
    const rows=await new Promise<(T&{id:string;signed:SignedTradeCommand})[]>((resolve,reject)=>{
      const index=database.transaction("commands").objectStore("commands").index(scope.action?"pendingAction":"pendingTrade");
      const request=index.getAll(IDBKeyRange.bound(after,[...prefix,"\uffff"],true),limit);
      request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
    });
    if(!rows.length)return;
    const last=rows.at(-1)!,command=last.signed.command;
    after=["pending",...(scope.action?[scope.action]:[]),command.trade_id,command.actor,last.id];
    for(const row of rows){requireCommandDeployment(row);yield row as Awaited<T>;}
    if(rows.length<limit)return;
  }
}

export async function all<T>(store:string):Promise<T[]>{
  const database=await db();return new Promise((resolve,reject)=>{
    // Public membership metadata supplies observer grants, including older
    // trades. Do not silently hide members beyond the first 100 records.
    const request=database.transaction(store).objectStore(store).getAll();
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);
  });
}
export async function read<T>(
  store: string,
  key: IDBValidKey,
): Promise<T | undefined> {
  const database = await db();
  return new Promise((resolve, reject) => {
    const request = database.transaction(store).objectStore(store).get(key);
    request.onsuccess=()=>{
      try{
        if(store==="commands" && request.result)requireCommandDeployment(request.result);
        resolve(request.result);
      }catch(error){reject(error);}
    };
    request.onerror = () => reject(request.error);
  });
}
// The durable accepted receipts one trade's saved commands earned, filtered
// by status and participant before the bounded read. Admission reconciliation derives consumption from these exact
// accepted records, never from a memory of what a pass used to be.
export async function commandReceipts<T>(scope: { trade: string; action: string; actor: string; limit?: number }): Promise<T[]> {
  const database = await db(), limit = scope.limit ?? 8;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw new Error("Invalid command receipt page size.");
  return new Promise((resolve, reject) => {
    const prefix=["done",scope.action,scope.trade,scope.actor];
    const index=database.transaction("commands").objectStore("commands").index("pendingAction");
    const request=index.openCursor(IDBKeyRange.bound([...prefix,""],[...prefix,"\uffff"]),"prev");
    const receipts:T[]=[];
    request.onsuccess=()=>{
      const cursor=request.result;
      if(!cursor){resolve(receipts);return;}
      const row=cursor.value as {receipt?:T};
      if(row.receipt!==undefined)receipts.push(row.receipt);
      if(receipts.length===limit)resolve(receipts);else cursor.continue();
    };
    request.onerror=()=>reject(request.error);
  });
}
export async function rejectedJoin(scope:{trade:string;actor:string;action:string}):Promise<boolean>{
  const database=await db();const prefix=["rejected",scope.action,scope.trade,scope.actor];
  return new Promise((resolve,reject)=>{
    const tx=database.transaction("commands"),index=tx.objectStore("commands").index("pendingAction");
    const rejected=index.count(IDBKeyRange.bound([...prefix,""],[...prefix,"\uffff"]));
    const pending=index.count(IDBKeyRange.bound(["pending",scope.action,scope.trade,scope.actor,""],["pending",scope.action,scope.trade,scope.actor,"\uffff"]));
    tx.oncomplete=()=>resolve(rejected.result>0&&pending.result===0);
    tx.onabort=tx.onerror=()=>reject(tx.error);
  });
}
export function writeMember(value: unknown): Promise<void> {
  return writeRow("members", value);
}

export async function writeCommand<T extends {id: string; signed: {command:{network?:string;coordinator?:string}}; status: "pending" | "done" | "rejected"}>(value: T, current: () => void): Promise<void> {
  requireCommandDeployment(value);
  return writeRow("commands", value, current);
}

// A coordinator archive can repeat a command already loaded locally. Keep
// its newer authenticated transport or receipt in the same atomic owner.
export async function retainRestoredCommand(id:string,signed:SignedTradeCommand,current:()=>void):Promise<void>{
  const database=await db();
  current();
  requireCommandDeployment({signed});
  return new Promise((resolve,reject)=>{
    const tx=database.transaction("commands","readwrite",{durability:"strict"});
    const store=tx.objectStore("commands"),present=store.get(id);
    let failure:unknown;
    present.onsuccess=()=>{
      try{
        current();
        if(!present.result)store.add({id,signed,status:"pending"});
        else if(present.result.signed?.signature!==signed.signature||
          present.result.signed?.recovery?.digest!==signed.recovery?.digest)
          throw new Error("The restored trade command conflicts with the saved operation.");
      }catch(error){failure=error;tx.abort();}
    };
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(failure??tx.error);
  });
}

export async function retainMatchReceipts(rows:{id:string;signed:SignedTradeCommand;receipt:import("../protocol").Receipt}[],current:()=>void):Promise<void>{
  if(!rows.length)return;
  for(const row of rows)requireCommandDeployment(row);
  const database=await db();current();
  return new Promise((resolve,reject)=>{
    const tx=database.transaction("commands","readwrite",{durability:"strict"}),commands=tx.objectStore("commands");
    let failure:unknown;
    for(const row of rows){
      const request=commands.get(row.id);
      request.onsuccess=()=>{
        try{
          current();
          const existing=request.result;
          if(existing&&(existing.signed?.signature!==row.signed.signature||
            existing.signed?.recovery?.digest!==row.signed.recovery?.digest))throw new Error("The received match receipt conflicts with the saved command.");
          if(existing?.status!=="done")commands.put({...existing,id:row.id,signed:existing?.signed??row.signed,receipt:row.receipt,status:"done"});
        }catch(error){failure=error;tx.abort();}
      };
    }
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(failure??tx.error);
  });
}
async function writeRow<T>(store: "members" | "commands", value: T, current?: () => void): Promise<void> {
  const database = await db();
  current?.();
  return new Promise((resolve, reject) => {
    const tx = database.transaction(store, "readwrite", {
      durability: "strict",
    });
    tx.objectStore(store).put(value);
    tx.oncomplete = () => resolve();
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}
export async function exclusive<T>(
  name: string,
  action: () => Promise<T>,
): Promise<T> {
  return await navigator.locks.request(`${DEPLOYMENT}:${name}`, action);
}
