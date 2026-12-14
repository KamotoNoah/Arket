import {APP_STORAGE} from "../deployment";
import { NETWORK } from "../protocol";
import type { Event } from "nostr-tools/pure";
import { recoveryDigest, decodeRecovery, recoveryBundle, terminalRecoveryRecord, type RecoveryRecord } from "./recovery";
import {timings,type TimingSample} from "./timings";

export type LocalDispatch = {
  state: "prepared" | "attempted" | "acknowledged" | "refused";
  response?: Event;
  responseParts?: Event[];
};
export type SavedRecord = {
 service?:import("../service").SavedServiceAttempt;
  entity: string;
  event: Event;
  parts?: Event[];
  digest: string;
  pending: 0 | 1;
  dispatch?: LocalDispatch;
  background?: 1;
  replicated?: string[];
  outputs?: string[];
  // Local display projection only; never published or used as spending evidence.
  bitcoinStatus?:{txid:string;confirmed:boolean;checkedAt:number};
  tradeObserved?:string[]; // Display-only exact outcomes, never spending authority.
  // Operator delivery transport only: the original relay route this exact
  // ciphertext must keep using. Never part of financial evidence.
  route?:string[];
};
export const recoveryOutputs=(payload:Record<string,unknown>)=>Array.isArray(payload.exits)
  ? payload.exits.map((exit:{outpoint:string})=>exit.outpoint)
  : (payload.kind==="exit"||payload.kind==="escrow")&&typeof payload.outpoint==="string"?[payload.outpoint]:undefined;
// One local writer owns an account. Notify its session cache only after the
// strict commit; replica flags can change without changing authenticated bytes.
const listeners = new Map<string, Set<(record: SavedRecord) => void>>();
export function watchRecoveryRecords(account: string, changed: (record: SavedRecord) => void) {
  const group = listeners.get(account) ?? new Set();
  group.add(changed); listeners.set(account, group);
  return () => { group.delete(changed); if (!group.size) listeners.delete(account); };
}
export { recoveryDigest } from "./recovery";
// Comparison only: never changes recovery hashes or existing signed bytes.
export function sameRecoveryValue(left:unknown,right:unknown){
  const json=(value:unknown)=>JSON.stringify(value,(_,v)=>typeof v==="bigint"?v.toString():
    v&&v.constructor===Object?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v);
  return json(left)===json(right);
}
const dbFor = (actor: string) =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(`${APP_STORAGE}.recovery:${actor}`, 1);
    request.onupgradeneeded = () => {
      const records = request.result.createObjectStore("records", { keyPath: "entity" });
      records.createIndex("outbox", ["background", "pending"]);
      records.createIndex("outputs","outputs",{multiEntry:true});
      // Incomplete coordinator pages are durable, but not admitted financial
      // records. Unlock/audits never mistake an orphan finalize for an operation.
      request.result.createObjectStore("imports",{keyPath:"id"});
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(new Error("Could not open recovery storage."));
  });
// Optional session diagnostics, never financial persistence. Bound both each
// operation and the whole session; locking/reloading may discard these samples.
const localTimings:{account:string;sample:TimingSample}[]=[];
function keepTiming(account:string,sample:TimingSample){
  localTimings.push({account,sample});
  const same=localTimings.filter(row=>row.account===account&&row.sample.operation===sample.operation);
  if(same.length>128)localTimings.splice(localTimings.indexOf(same[0]),1);
  if(localTimings.length>256)localTimings.shift();
}
export function timingMark(account:string,operation:string,step:string,startedAt=Date.now()){
  keepTiming(account,{id:crypto.randomUUID(),operation,step,startedAt,outcome:"completed",elapsedMs:0});
}
export async function recordedTimings(account:string,operation:string):Promise<TimingSample[]>{
  return localTimings.filter(row=>row.account===account&&row.sample.operation===operation).map(row=>structuredClone(row.sample));
}
// Optional diagnostics reuses the bounded memory-only samples. Export no account,
// operation IDs, request content or storage values.
export function recordedTimingSpans(since:number){
  return localTimings.filter(row=>row.sample.startedAt>=since).map(({sample})=>{
    const counters=sample.counters?Object.fromEntries(Object.entries(sample.counters).filter(([,v])=>typeof v==="number"&&v!==0).map(([k,v])=>[k,Math.round(v*1000)/1000])):undefined;
    return {step:sample.step,startedAt:sample.startedAt,elapsedMs:sample.elapsedMs!==undefined?Math.round(sample.elapsedMs*100)/100:undefined,outcome:sample.outcome,...(counters&&Object.keys(counters).length?{counters}:{})};
  });
}
export async function measured<T>(account:string,operation:string,step:string,action:()=>Promise<T>):Promise<T>{
  const sample:TimingSample={id:crypto.randomUUID(),operation,step,startedAt:Date.now(),outcome:"running"};
  const before={...timings},started=performance.now();
  keepTiming(account,sample);
  try{const result=await action();sample.outcome="completed";return result;}
  catch(error){
    // Diagnostic labels grant no dispatch authority. Avoid importing the
    // financial engine into storage just to recognize its explicit status.
    sample.outcome=error instanceof Error&&"code" in error&&
      error.code==="financial_pending"?"pending":"failed";
    throw error;
  }
  finally{
    sample.elapsedMs=performance.now()-started;
    sample.counters=Object.fromEntries(Object.keys(timings).map(k=>[k,timings[k as keyof typeof timings]-before[k as keyof typeof timings]])) as typeof timings;
    if(sample.outcome==="failed"&&step.includes("SDK/coordinator")&&sample.counters.sdkMs===0)
      sample.unknown=["sdkMs","coordinatorMs"];
  }
}
function mergeSavedRecord(previous:SavedRecord|undefined,record:SavedRecord):SavedRecord {
  const same=previous?.event.id===record.event.id;
  return {...record,
    dispatch:same?previous.dispatch:record.dispatch,
    service:same?previous.service:record.service,
    bitcoinStatus:same?previous.bitcoinStatus:record.bitcoinStatus,
    tradeObserved:same?previous.tradeObserved:record.tradeObserved,
    outputs:record.outputs??(same?previous.outputs:undefined),
    pending:same&&previous.pending===0?0:record.pending,
    background:record.background??(same?previous.background:undefined),
    replicated:same?[...new Set([...(previous.replicated??[]),...(record.replicated??[])])]:record.replicated};
}
// A page/cursor commits together. Admission moves one fully validated operation
// atomically; a crash cannot expose a finalize without its original submission.
// This is import staging inside the existing journal DB, never a dispatch queue.
export async function commitRecoveryImport(account:string,authority:string,records:SavedRecord[],progress:SavedRecord,admit=false){
  const db=await dbFor(account),committed:SavedRecord[]=[];
  let conflict=false;
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction(["records","imports"],"readwrite",{durability:"strict"});
    const canonical=tx.objectStore("records"),imports=tx.objectStore("imports");
    for(const record of records){
      const id=`${authority}:${record.entity}`,local=canonical.get(record.entity),staged=imports.get(id);
      staged.onsuccess=()=>{
        const previous=local.result as SavedRecord|undefined,waiting=staged.result?.record as SavedRecord|undefined;
        if(previous&&previous.event.id!==record.event.id||waiting&&waiting.event.id!==record.event.id){conflict=true;tx.abort();return;}
        if(admit){
          const saved=mergeSavedRecord(previous,record);canonical.put(saved);imports.delete(id);committed.push(saved);
        }else if(!previous&&!waiting)imports.add({id,record});
      };
    }
    imports.put({id:`${authority}:progress`,record:progress});
    tx.oncomplete=()=>resolve();
    tx.onabort=tx.onerror=()=>reject(new Error(conflict?"Recovery contains conflicting exact financial records.":"Could not retain recovery import progress."));
  });}finally{db.close();}
  for(const record of committed)for(const changed of listeners.get(account)??[])changed(record);
}
export async function recoveryImportProgress(account:string,authority:string):Promise<SavedRecord|undefined>{
  const db=await dbFor(account);
  try{return await new Promise((resolve,reject)=>{
    const request=db.transaction("imports").objectStore("imports").get(`${authority}:progress`);
    request.onsuccess=()=>resolve(request.result?.record);request.onerror=()=>reject(request.error);
  });}finally{db.close();}
}
export async function nextRecoveryImport(account:string,authority:string):Promise<SavedRecord[]|undefined>{
  const db=await dbFor(account),prefix=`${authority}:financial:`;
  try{return await new Promise((resolve,reject)=>{
    const store=db.transaction("imports").objectStore("imports");
    const first=store.openKeyCursor(IDBKeyRange.bound(prefix,prefix+"\uffff"));
    first.onsuccess=()=>{
      if(!first.result){resolve(undefined);return;}
      const id=String(first.result.key).slice(prefix.length).split(":")[0],operation=prefix+id+":";
      const request=store.getAll(IDBKeyRange.bound(operation,operation+"\uffff"),3);
      request.onsuccess=()=>resolve(request.result.map(row=>row.record));
      request.onerror=()=>reject(request.error);
    };
    first.onerror=()=>reject(first.error);
  });}finally{db.close();}
}
export async function saveRecovery(
  actor: string,
  record: SavedRecord,
  guard: () => void = () => {},
  expected?:string|null,
  refusedSubmit?:SavedRecord,
): Promise<void> {
  const db = await dbFor(actor);
  let committed: SavedRecord,refused:SavedRecord|undefined,failure:Error|undefined;
  try {
    guard();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("records", "readwrite", {
        durability: "strict",
      });
      const records = tx.objectStore("records");
      const current = records.get(record.entity);
      const submit=refusedSubmit&&records.get(refusedSubmit.entity);
      current.onsuccess = () => {
        // Audit/readback updates replica status, never local transport evidence.
        // No such evidence is invented when installing a phrase-only restore.
        const previous = current.result as SavedRecord | undefined;
        try{guard();if(expected!==undefined&&(previous?.event.id??null)!==expected)throw new Error("Recovery record changed before commit.");}
        catch(error){failure=error as Error;tx.abort();return;}
        // A second tab can finish the same operation during a receipt read.
        // Check both directions in the transaction that inserts the phase.
        const phase=!previous&&/^(financial:[0-9a-f]{64}:)(admission-refused|finalize)$/.exec(record.entity);
        if(phase){
          const other=records.getKey(phase[1]+(phase[2]==="finalize"?"admission-refused":"finalize"));
          other.onsuccess=()=>{
            if(other.result!==undefined){failure=new Error("Financial refusal conflicts with finalization.");tx.abort();}
          };
        }
        const write=()=>{
          try{
            guard();
            if(refusedSubmit){
              const previousSubmit=submit?.result as SavedRecord|undefined;
              if(!previousSubmit||previousSubmit.event.id!==refusedSubmit.event.id||
                previousSubmit.dispatch?.state!=="prepared"||previousSubmit.dispatch.response)
                throw new Error("Funding dispatch changed before refusal was saved.");
              refused={...previousSubmit,dispatch:{state:"refused"}};
              records.put(refused);
            }
            committed=mergeSavedRecord(previous,record);
            records.put(committed);
          }catch(error){failure=error as Error;tx.abort();}
        };
        if(submit)submit.onsuccess=write;else write();
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () =>
        reject(failure??new Error("Could not save recovery record."));
    });
  } finally {
    db.close();
  }
  for (const changed of listeners.get(actor) ?? []){
    if(refused)changed(refused);
    changed(committed!);
  }
}
export async function saveBitcoinStatus(actor:string,entity:string,eventID:string,status:NonNullable<SavedRecord["bitcoinStatus"]>){
  const db=await dbFor(actor);let committed:SavedRecord|undefined;
  try{await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction("records","readwrite",{durability:"strict"}),store=tx.objectStore("records"),request=store.get(entity);
    request.onsuccess=()=>{
      const current=request.result as SavedRecord|undefined;
      if(!current||current.event.id!==eventID){tx.abort();return;}
      if((current.bitcoinStatus?.checkedAt??0)>status.checkedAt)return;
      committed={...current,bitcoinStatus:status};store.put(committed);
    };
    tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error("Could not save Bitcoin display status."));
  });}finally{db.close();}
  if(committed)for(const changed of listeners.get(actor)??[])changed(committed);
}
// Merge only display evidence into the current member record. Concurrent recovery
// commits keep their ciphertext, transport state and financial fields intact.
export async function saveTradeObservation(account:string,entity:string,eventID:string,id:string,current=()=>{}){
 if(!entity.startsWith("trade:")||!/^[a-f0-9]{64}$/.test(id))throw new Error("Invalid trade display observation.");
 const db=await dbFor(account);let committed:SavedRecord|undefined;
 try{current();await new Promise<void>((resolve,reject)=>{
  const tx=db.transaction("records","readwrite",{durability:"strict"}),store=tx.objectStore("records"),request=store.get(entity);
  request.onsuccess=()=>{
   const current=request.result as SavedRecord|undefined;
   if(!current||current.event.id!==eventID){tx.abort();return;}
   const observed=new Set(current.tradeObserved??[]);if(observed.has(id))return;observed.add(id);
   if(observed.size>4){tx.abort();return;}
   committed={...current,tradeObserved:[...observed]};store.put(committed);
  };
  tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error("Could not save trade display status."));
 });}finally{db.close();}
 if(committed)for(const changed of listeners.get(account)??[])changed(committed);
}
export async function queueRecovery(
  actor: string,
  key: Uint8Array,
  entity: string,
  payload: Record<string, unknown>,
  dispatchable = false,
  current: () => void = () => {},
  retained?:{record:SavedRecord|undefined;decoded?:RecoveryRecord},
  refusedSubmit?:SavedRecord,
): Promise<SavedRecord> {
  let existing = retained?retained.record:await recoveryRecord(actor, entity);
  if(existing&&existing.entity!==entity||retained?.decoded&&retained.decoded.entity!==entity)throw new Error("Recovery record scope changed.");
  current();
  const digest = recoveryDigest(payload);
  const background = payload.kind === "trade-context" || payload.family === "rfq" && entity === `rfq:${payload.id}` &&
    (payload.kind === "lightning_receive" || payload.kind === "lightning_send");
  // Contexts are background recovery copies. Preserve/publish an exact
  // pending copy before replacing it with a newer signed observation.
  if(payload.kind === "trade-context" && existing && !existing.background){
    existing={...existing,background:1};await saveRecovery(actor,existing,current);current();
  }
  if (existing && (existing.digest === digest || retained?.decoded && recoveryDigest(retained.decoded.payload)===digest)) {
    if (background && !existing.background) {
      const admitted = {...existing, background: 1 as const};
      await saveRecovery(actor, admitted,current);
      return admitted;
    }
    return existing;
  }
  // Session progress is only an optimization. A cold/evicted observer must
  // not replace a newer durable context with an older authenticated row.
  const context = payload.kind === "trade-context" && existing ? decodeRecovery(key,existing.event,existing.parts) : undefined;
  if(context?.payload.kind === "trade-context"){
    const retained=context.payload.trade as {id:string;revision:string}|undefined,incoming=payload.trade as typeof retained;
    if(retained&&incoming&&retained.id===incoming.id&&BigInt(retained.revision)>BigInt(incoming.revision))return existing!;
  }
  if (existing?.pending)
    throw new Error("Finish the pending recovery record before changing it.");
  const previous = context ?? retained?.decoded ?? (existing && decodeRecovery(key, existing.event,existing.parts));
  const record: RecoveryRecord = {
    domain: "arket.recovery.v2",
    network: NETWORK,
    entity,
    revision: previous ? previous.revision + 1 : 1,
    parent: existing?.event.id ?? null,
    payload,
  };
  const started=performance.now();let bundle:ReturnType<typeof recoveryBundle>;
  try{bundle=recoveryBundle(key,record);}finally{timings.encodingMs+=performance.now()-started;}
  const saved = {
    entity,
    ...bundle,
    digest,
    pending: 1 as const,
    ...(dispatchable ? { dispatch: { state: "prepared" as const } } : {}),
    outputs:recoveryOutputs(payload),
    ...(background || terminalRecoveryRecord(record) || payload.protocol==="arket.market.v1" || payload.kind === "exit" || payload.kind === "escrow" || payload.kind==="trade" || payload.kind==="bitcoin-dispute-delivery" || payload.kind==="bitcoin-dispute-preparation" || payload.kind==="bitcoin-dispute-review" || payload.kind==="bitcoin-dispute-signature" ? { background: 1 as const } : {}),
  };
  // Ciphertext and pending flag commit together; a crash never needs a fresh
  // signature/nonce for retry. History is never uploaded as one account blob.
  await saveRecovery(actor, saved,current,existing?.event.id??null,refusedSubmit);current();
  return saved;
}
// Commit a complete prepared bundle in one transaction: partial preparation
// cannot enter the outbox. Every record commits or none does.
export async function saveRecoveryBundle(actor: string, records: SavedRecord[]): Promise<void> {
  if (!records.length) return;
  const db = await dbFor(actor);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("records", "readwrite", { durability: "strict" });
      const store = tx.objectStore("records");
      // Any failing write aborts the whole transaction: a partially prepared
      // bundle can never commit or enter the outbox.
      let failed = false;
      tx.oncomplete = () => failed ? reject(new Error("Could not retain the prepared delivery.")) : resolve();
      tx.onabort = tx.onerror = () => reject(new Error("Could not retain the prepared delivery."));
      for (const record of records) {
        try { store.put(record).onerror = () => { failed = true; }; }
        catch (error) { failed = true; try { tx.abort(); } catch { /* already aborting */ } reject(error instanceof Error ? error : new Error("Could not retain the prepared delivery.")); return; }
      }
    });
  } finally { db.close(); }
  for (const record of records) for (const changed of listeners.get(actor) ?? []) changed(record);
}
// Atomic one-per-prefix admission: within a single transaction, either this
// exact record commits, an identical record is already canonical, or another
// package owns the prefix and the attempt conflicts. Competing concurrent
// imports cannot both win; identical work coalesces upstream of this store.
export type Admission<T extends SavedRecord> =
  | { state: "committed"; record: T }
  | { state: "duplicate"; existing: SavedRecord }
  | { state: "conflict"; existing: SavedRecord };
export async function admitRecoveryRecord<T extends SavedRecord>(
  actor: string, prefix: string, entity: string, prepared: T,
  identical: (existing: SavedRecord) => boolean, current: () => void,
): Promise<Admission<T>> {
  const db = await dbFor(actor);
  let outcome: Admission<T> | undefined;
  let committed: T | undefined;
  try {
    current();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("records", "readwrite", { durability: "strict" });
      const store = tx.objectStore("records");
      const all = store.getAll(IDBKeyRange.bound(prefix, prefix + "\uffff"));
      all.onsuccess = () => {
        try { current(); }
        catch (error) { reject(error); tx.abort(); return; }
        const rows = all.result as SavedRecord[];
        const own = rows.find(row => row.entity === entity);
        if (own) { outcome = identical(own) ? { state: "duplicate", existing: own } : { state: "conflict", existing: own }; return; }
        if (rows.length) { outcome = { state: "conflict", existing: rows[0]! }; return; }
        committed = prepared;
        store.put(committed);
        outcome = { state: "committed", record: committed };
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error("Could not retain the recovery record."));
    });
  } finally { db.close(); }
  if (committed) for (const changed of listeners.get(actor) ?? []) changed(committed);
  return outcome!;
}

export async function recoveryByOutput(actor:string,point:string):Promise<SavedRecord|undefined> {
  const db=await dbFor(actor);
  try {return await new Promise((resolve,reject)=>{
    const request=db.transaction("records").objectStore("records").index("outputs").get(point);
    request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(new Error("Could not read recovery output index."));
  });}finally{db.close();}
}

export async function pendingReplication(actor: string,after?:string) {
  const db = await dbFor(actor);
  try {
    return await new Promise<SavedRecord[]>((resolve, reject) => {
      const store=db.transaction("records").objectStore("records"),index=store.index("outbox"),range=IDBKeyRange.only([1,1]);
      if(after!==undefined){
        const rows:SavedRecord[]=[],request=index.openKeyCursor(range);
        request.onsuccess=()=>{
          const cursor=request.result;if(!cursor){resolve(rows);return;}
          const key=String(cursor.primaryKey);
          if(key<=after){if(key<after)cursor.continuePrimaryKey([1,1],after);else cursor.continue();return;}
          const read=store.get(cursor.primaryKey);
          read.onsuccess=()=>{rows.push(read.result);if(rows.length===4)resolve(rows);else cursor.continue();};
          read.onerror=()=>reject(new Error("Could not read recovery outbox."));
        };
        request.onerror=()=>reject(new Error("Could not read recovery outbox."));return;
      }
      const request = index.getAll(range, 4);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new Error("Could not read recovery outbox."));
    });
  } finally { db.close(); }
}

export async function saveDispatch(
  actor: string,
  entity: string,
  eventID: string,
  dispatch: LocalDispatch,
  expected?: LocalDispatch["state"],
) {
  const db = await dbFor(actor);
  let committed:SavedRecord|undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("records", "readwrite", { durability: "strict" });
      const records = tx.objectStore("records");
      const request = records.get(entity);
      request.onsuccess = () => {
        const current = request.result as SavedRecord | undefined;
        if (!current || current.event.id !== eventID ||
          (expected !== undefined && current.dispatch?.state !== expected)) {
          tx.abort();
          return;
        }
        committed={ ...current, dispatch };records.put(committed);
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new Error("Could not save financial dispatch evidence."));
    });
  } finally { db.close(); }
  for(const changed of listeners.get(actor)??[])changed(committed!);
}

export async function recoveryRecord(
  actor: string,
  entity: string,
): Promise<SavedRecord | undefined> {
  timings.recoveryRecordReads++;
  const db = await dbFor(actor);
  try {
    return await new Promise((resolve, reject) => {
      const request = db
        .transaction("records")
        .objectStore("records")
        .get(entity);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(new Error("Could not read recovery record."));
    });
  } finally {
    db.close();
  }
}
// Full local history lookup belongs only to an explicit archive audit. Normal
// writes and pending retries use one entity key.
export async function recoveryRecordKeys(actor:string,prefix:string):Promise<string[]>{
  const db=await dbFor(actor);
  try{return await new Promise((resolve,reject)=>{
    const request=db.transaction("records").objectStore("records").getAllKeys(IDBKeyRange.bound(prefix,prefix+"\uffff"));
    request.onsuccess=()=>resolve(request.result as string[]);
    request.onerror=()=>reject(new Error("Could not read recovery record keys."));
  });}finally{db.close();}
}
export async function localRecovery(actor: string,scope?:string|readonly string[]): Promise<SavedRecord[]> {
  const db = await dbFor(actor);
  try {
    return await new Promise((resolve, reject) => {
      const store=db.transaction("records").objectStore("records");
      if(Array.isArray(scope)){
        const rows:SavedRecord[]=[];
        for(const entity of scope){
          const request=store.get(entity);
          request.onsuccess=()=>{if(request.result)rows.push(request.result);};
        }
        store.transaction.oncomplete=()=>resolve(rows);
        store.transaction.onabort=store.transaction.onerror=()=>reject(new Error("Could not read recovery records."));
        return;
      }
      const prefix=scope as string|undefined;
      const request = store.getAll(prefix?IDBKeyRange.bound(prefix,prefix+"\uffff"):undefined);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () =>
        reject(new Error("Could not read recovery records."));
    });
  } finally {
    db.close();
  }
}
export async function acknowledgeRecovery(
  actor: string,
  entity: string,
  eventID: string,
) {
  const current = await recoveryRecord(actor, entity);
  if (!current || current.event.id !== eventID)
    throw new Error("Recovery record changed during acknowledgement.");
  await saveRecovery(actor, { ...current, pending: 0 });
}

// A complete exact readback commits independently of slower routes. Merge only
// replica metadata: a stale publication must never overwrite a newer record.
export async function retainRecoveryReplica(account:string,entity:string,eventID:string,verified:readonly string[],destinations:readonly string[],guard:()=>void=()=>{}){
 const db=await dbFor(account);let committed:SavedRecord|undefined;
 try{
  guard();
  await new Promise<void>((resolve,reject)=>{
   const tx=db.transaction("records","readwrite",{durability:"strict"}),store=tx.objectStore("records"),read=store.get(entity);
   read.onsuccess=()=>{
    try{guard();}catch{tx.abort();return;}
    const current=read.result as SavedRecord|undefined;
    if(!current||current.event.id!==eventID||verified.some(url=>!destinations.includes(url))){tx.abort();return;}
    const replicated=[...new Set([...(current.replicated??[]),...verified])];
    const pending=destinations.length&&destinations.every(url=>replicated.includes(url))?0:current.pending;
    if(pending===current.pending&&replicated.length===(current.replicated??[]).length)return;
    committed={...current,replicated,pending};store.put(committed);
   };
   tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error("Could not retain this exact backup copy."));
  });
 }finally{db.close();}
 if(committed)for(const changed of listeners.get(account)??[])changed(committed);
 return committed;
}

// Counts use native keys only. Coverage displayed beside them comes from the
// bounded pending batch already read by the outbox, never a history scan.
export async function replicationCounts(account:string){
 const db=await dbFor(account);
 try{return await new Promise<{total:number;pending:number}>((resolve,reject)=>{
  const store=db.transaction("records").objectStore("records"),index=store.index("outbox");
  const total=store.count(),pending=index.count(IDBKeyRange.only([1,1]));
  index.objectStore.transaction.oncomplete=()=>resolve({total:total.result,pending:pending.result});
  index.objectStore.transaction.onabort=index.objectStore.transaction.onerror=()=>reject(new Error("Could not check background backup counts."));
 });}finally{db.close();}
}

// Attach the exact encrypted service attempt to the existing phase atomically.
// A concurrent replica/display update cannot replace signing or dispatch state.
export async function retainServiceAttempt(account:string,entity:string,eventID:string,attempt:import("../service").SavedServiceAttempt){
 const db=await dbFor(account);
 try{await new Promise<void>((resolve,reject)=>{
  const tx=db.transaction("records","readwrite",{durability:"strict"}),store=tx.objectStore("records"),read=store.get(entity);
  read.onsuccess=()=>{const current=read.result as SavedRecord|undefined;if(!current||current.event.id!==eventID){tx.abort();return;}store.put({...current,service:attempt});};
  tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new Error("Could not retain the exact service attempt. No request was sent."));
 });}finally{db.close();}
}
