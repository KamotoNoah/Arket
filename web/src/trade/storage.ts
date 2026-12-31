import {APP_STORAGE,COORDINATOR,DEPLOYMENT,NETWORK} from "../deployment";
import { TradeValidationError, type Trade } from "../protocol";
import type { VerifiedMatch } from "../wallet/match-receipts";
import { sameSignedFields } from "./lifecycle";
import type { SignedTradeCommand } from "./model";
function requireCommandDeployment(row:{signed?:{command?:{network?:string;coordinator?:string}}}){
  const command=row.signed?.command;
  if(command?.network!==NETWORK || command.coordinator!==COORDINATOR)
    throw new TradeValidationError("Saved trade command belongs to a different deployment.");
}
export type TradeView=Pick<Trade,"id"|"revision"|"state">;
// Public command/membership indices; vault secrets stay in the wallet worker.
const databases=new WeakMap<IDBFactory,Promise<IDBDatabase>>();
function db() {
  const cached=databases.get(indexedDB);
  if(cached)return cached;
  const opened=new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`${APP_STORAGE}.market-operations`, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("members",{keyPath:"id"});
      request.result.createObjectStore("views",{keyPath:"id"});
      const commands=request.result.createObjectStore("commands",{keyPath:"id"});
      commands.createIndex("pendingTrade",["status","signed.command.trade_id","signed.command.actor","id"]);
      commands.createIndex("pendingAction",["status","signed.command.action","signed.command.trade_id","signed.command.actor","id"]);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  databases.set(indexedDB,opened);
  return opened;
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
// An attached payout can already be visible despite a lost reply. As for
// finalization, check just the keys and reread the rows under admission.
export async function hasPendingPayoutCommand(trade:string,actor:string,pairedMaker=false):Promise<boolean>{
  const database=await db();
  return new Promise((resolve,reject)=>{
    const tx=database.transaction("commands"),index=tx.objectStore("commands").index("pendingAction");
    const actions=["prepared","complete","replace_payout"];
    if(pairedMaker)actions.push("pair_bond");
    const keys=actions.map(action=>{
      const prefix=["pending",action,trade,actor];
      return index.getKey(IDBKeyRange.bound(prefix,[...prefix,"\uffff"]));
    });
    tx.oncomplete=()=>resolve(keys.some(key=>key.result!==undefined));
    tx.onabort=()=>reject(tx.error);
  });
}
// Filter before the bounded page, never after an origin-wide limit. The signed
// actor scopes this trade to its account; retries may remove rows behind the cursor.
export async function* pendingCommands<T>(scope:{trade?:string;actor?:string;action?:string;limit?:number}):AsyncGenerator<T>{
  const database=await db(),limit=scope.limit??100;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100||Boolean(scope.trade)!==Boolean(scope.actor))
    throw new TradeValidationError("Invalid pending-command scope.");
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
export async function commandReceipts<T>(scope: { trade: string; action: string; actor: string; payload?: string; limit?: number }): Promise<T[]> {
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
      const row=cursor.value as {signed:SignedTradeCommand;receipt?:T};
      if(row.receipt!==undefined&&(scope.payload===undefined||row.signed.command.payload===scope.payload))receipts.push(row.receipt);
      if(receipts.length===limit)resolve(receipts);else cursor.continue();
    };
    request.onerror=()=>reject(request.error);
  });
}
export function writeMember(value: unknown): Promise<void> {
  return writeRow("members", value);
}

type CommandRow = {
  id: string;
  signed: {
    command: {network?:string; coordinator?:string; action?:string};
    signature?: string;
    recovery?: {digest: string};
  };
  status: "pending" | "done" | "rejected";
  transport?: { request: { id: string } };
  inputsRefused?: true;
};

export async function writeCommand<T extends CommandRow>(value: T, current: () => void): Promise<void> {
  requireCommandDeployment(value);
  const action=value.signed.command.action;
  if(action==="pair_bond"||action==="renew_escrow"){
    if(value.inputsRefused)throw new TradeValidationError("Only an exact refusal can release reserved inputs.");
    return mergeSignedCommands([value],current,(row,existing)=>{
      if(existing?.inputsRefused)throw new TradeValidationError("This reservation was already refused.");
      return row;
    });
  }
  if(action==="match"){
    if(value.status==="done")throw new TradeValidationError("A match requires its verified command receipt.");
    // A details read can finish the same take while a retry is waiting to
    // persist its transport. Never replace the receipt or send a stale retry.
    return mergeSignedCommands([value],current,(row,existing)=>{
      if(existing?.status==="done")throw new TradeValidationError("This take already has a match receipt.");
      return row;
    });
  }
  return writeRow("commands", value, current);
}

// Read identity and merge the current row in the same strict transaction.
// A second occurrence of a slot in a batch must see the first one's write.
async function mergeSignedCommands<T extends Pick<CommandRow,"id"|"signed">>(
  rows: readonly T[], current: () => void,
  merge: (row:T, existing:CommandRow|undefined) => CommandRow|undefined,
):Promise<void>{
  if(!rows.length)return;
  for(const row of rows)requireCommandDeployment(row);
  const database=await db();current();
  return new Promise((resolve,reject)=>{
    const tx=database.transaction("commands","readwrite",{durability:"strict"}),commands=tx.objectStore("commands");
    let failure:unknown;
    function next(index:number){
      if(index===rows.length)return;
      const row=rows[index];
      const request=commands.get(row.id);
      request.onsuccess=()=>{
        try{
          current();
          const existing:CommandRow|undefined=request.result;
          if(existing&&(existing.signed?.signature!==row.signed.signature||
            existing.signed?.recovery?.digest!==row.signed.recovery?.digest||
            !sameSignedFields(existing.signed?.command,row.signed.command)))
            throw new TradeValidationError("The trade command conflicts with the saved operation.");
          const updated=merge(row,existing);
          if(updated)commands.put(updated);
          next(index+1);
        }catch(error){failure=error;tx.abort();}
      };
    }
    next(0);
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(failure??tx.error);
  });
}

// Replaying an archive keeps any newer transport or receipt.
export async function retainRestoredCommand(id:string,signed:SignedTradeCommand,current:()=>void){
  let previous:CommandRow|undefined;
  await mergeSignedCommands([{id,signed}],current,(row,existing)=>{
    previous=existing;
    if(!existing)return {...row,status:"pending"};
  });
  return previous;
}

export function retainMatchReceipts(rows:readonly VerifiedMatch[],current:()=>void){
  return mergeSignedCommands(rows,current,({id,signed,receipt},existing)=>
    existing?.status==="done"?undefined:{...existing,id,signed:existing?.signed??signed,receipt,status:"done"});
}

// A delayed refusal must never overwrite a receipt or clear a newer attempt.
// Only the reservation owner can retire previously accepted reserved inputs.
export type CommandRefusal = {status:"rejected";transport?:undefined;saleInputRefused?:true}|{status:"pending";transport:undefined};
export function writeCommandRefusal(saved:CommandRow, change:CommandRefusal, current:()=>void){
  return mergeSignedCommands([saved],current,(row,existing)=>{
    if(!existing||existing.status==="done"||existing.inputsRefused||
      existing.transport?.request.id!==row.transport?.request.id)
      throw new TradeValidationError("The saved command changed before the refusal was recorded.");
    return {...existing,...change};
  });
}

export async function rejectReservedCommand(row:{id:string;signed:SignedTradeCommand},current:()=>void){
  const {action}=row.signed.command;
  if(action!=="pair_bond"&&action!=="renew_escrow")throw new TradeValidationError("This command cannot release reserved inputs.");
  await mergeSignedCommands([row],current,(_row,existing)=>{
    if(!existing)throw new TradeValidationError("The original reserved command is missing.");
    return {...existing,status:"rejected",transport:undefined,inputsRefused:true};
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
