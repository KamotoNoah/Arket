import {APP_STORAGE} from "../deployment";
import { NETWORK, TradeValidationError } from "../protocol";
import type { Event } from "nostr-tools/pure";
import { recoveryDigest, decodeRecovery, recoveryBundle, terminalRecoveryRecord, type RecoveryRecord, type RecoveryReplicas } from "./recovery";
import {timings,type TimingSample} from "./timings";

type LocalDispatch = {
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
  output?: string;
  // Local display projection only; never published or used as spending evidence.
  tradeObserved?:string[]; // Display-only exact outcomes, never spending authority.
};
export const recoveryOutput=(payload:Record<string,unknown>)=>
  (payload.kind==="exit"||payload.kind==="escrow")&&typeof payload.outpoint==="string"?payload.outpoint:undefined;
// One local writer owns an account. Notify its session cache only after the
// strict commit; replica flags can change without changing authenticated bytes.
const listeners = new Map<string, Set<(record: SavedRecord) => void>>();
export function watchRecoveryRecords(account: string, changed: (record: SavedRecord) => void) {
  const group = listeners.get(account) ?? new Set();
  group.add(changed); listeners.set(account, group);
  return () => { group.delete(changed); if (!group.size) listeners.delete(account); };
}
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
      records.createIndex("output","output");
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
    tradeObserved:same?previous.tradeObserved:record.tradeObserved,
    output:record.output??(same?previous.output:undefined),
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
// The coordinator assigns archive positions in commit order. A submission
// referenced by a later command can be staged on a previous page or admitted.
export async function importedPhase(account:string,authority:string,entity:string):Promise<SavedRecord|undefined>{
  const db=await dbFor(account);
  try{return await new Promise((resolve,reject)=>{
    const tx=db.transaction(["imports","records"]);
    const staged=tx.objectStore("imports").get(`${authority}:${entity}`),local=tx.objectStore("records").get(entity);
    tx.oncomplete=()=>resolve(staged.result?.record??local.result);
    tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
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
): Promise<SavedRecord> {
  const db = await dbFor(actor);
  let committed: SavedRecord,reused:SavedRecord|undefined,refused:SavedRecord|undefined,failure:Error|undefined;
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
        try{
          guard();
          if(expected!==undefined&&(previous?.event.id??null)!==expected){
            // Approval and the trade observer can encrypt the same snapshot
            // concurrently. Checkpoint the winning ciphertext and its exact ID.
            if(!refusedSubmit&&!record.dispatch&&record.entity.startsWith("trade-context:")&&previous?.digest===record.digest){
              reused=previous;
              return;
            }
            throw new Error("Recovery record changed before commit.");
          }
        }
        catch(error){failure=error as Error;tx.abort();return;}
        // A second tab can finish the same operation during a receipt read.
        // Check both directions in the transaction that inserts the phase.
        const phase=!previous&&/^(financial:[0-9a-f]{64}:)(admission-refused|finalize)$/.exec(record.entity);
        if(phase){
          const other=records.getKey(phase[2]==="finalize"?phase[1]+"admission-refused":
            IDBKeyRange.bound(phase[1]+"finalize",phase[1]+"observed"));
          other.onsuccess=()=>{
            if(other.result!==undefined){failure=new Error("Financial refusal conflicts with finalization.");tx.abort();}
          };
        }
        const write=()=>{
          try{
            guard();
            if(refusedSubmit){
              const previousSubmit=submit?.result as SavedRecord|undefined;
              const dispatch=previousSubmit?.dispatch,request=previousSubmit?.service?.request;
              // Compare exactly the dispatch the journal vetted. A restored
              // joint contribution may have neither local marker nor request.
              if(!previousSubmit||previousSubmit.event.id!==refusedSubmit.event.id||
                dispatch&&dispatch.state!=="prepared"&&dispatch.state!=="attempted"||
                dispatch?.state!==refusedSubmit.dispatch?.state||dispatch?.response||dispatch?.responseParts||
                !sameRecoveryValue(request,refusedSubmit.service?.request))
                throw new TradeValidationError("Funding dispatch changed before refusal was saved.");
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
        reject(failure??new TradeValidationError("Could not save recovery record."));
    });
  } finally {
    db.close();
  }
  if(reused)return reused;
  for (const changed of listeners.get(actor) ?? []){
    if(refused)changed(refused);
    changed(committed!);
  }
  return committed!;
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
    throw new TradeValidationError("Finish the pending recovery record before changing it.");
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
    output:recoveryOutput(payload),
    ...(background || terminalRecoveryRecord(record) || payload.protocol==="arket.market.v1" || payload.kind === "exit" || payload.kind === "escrow" || payload.kind==="trade" || payload.kind==="bitcoin-outcome" || payload.kind==="bitcoin-dispute-preparation" || payload.kind==="bitcoin-dispute-signature" ? { background: 1 as const } : {}),
  };
  // Ciphertext and pending flag commit together; a crash never needs a fresh
  // signature/nonce for retry. History is never uploaded as one account blob.
  const committed=await saveRecovery(actor,saved,current,existing?.event.id??null,refusedSubmit);current();
  return committed;
}
export async function recoveryByOutput(actor:string,point:string):Promise<SavedRecord|undefined> {
  const db=await dbFor(actor);
  try {return await new Promise((resolve,reject)=>{
    const request=db.transaction("records").objectStore("records").index("output").get(point);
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
  duringCommit?:()=>undefined,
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
        if (!current || current.event.id !== eventID || current.dispatch?.state==="refused" ||
          (expected !== undefined && current.dispatch?.state !== expected)) {
          tx.abort();
          return;
        }
        committed={ ...current, dispatch };records.put(committed);
        // Start the strict commit before independent local verification.
        // Engines without explicit commit use the normal serial path.
        if(duringCommit&&typeof tx.commit==="function"){
          tx.commit();
          duringCommit();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(new TradeValidationError("Could not save financial dispatch evidence."));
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
// A relay wait can outlive the wallet session or the event it backed up.
// Read, check and update only the current row in one strict transaction.
async function commitBackupProof(
  account: string,
  entity: string,
  eventID: string,
  guard: () => void,
  update: (record: SavedRecord) => SavedRecord | undefined,
) {
  const db = await dbFor(account);
  let committed: SavedRecord | undefined, failure: unknown;
  try {
    guard();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("records", "readwrite", {durability: "strict"});
      const store = tx.objectStore("records"), read = store.get(entity);
      read.onsuccess = () => {
        try {
          guard();
          const current = read.result as SavedRecord | undefined;
          if (!current || current.event.id !== eventID)
            throw new Error("Recovery record changed during acknowledgement.");
          committed = update(current);
          if (committed) store.put(committed);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(failure ?? new Error("Could not retain this exact backup copy."));
    });
  } finally {
    db.close();
  }
  if (committed) for (const changed of listeners.get(account) ?? []) changed(committed);
  return committed;
}

// A strict checkpoint requires fresh acknowledgement and exact readback on
// every selected relay, even when the outbox already cleared this event.
export async function checkpointRecovery(
  account: string,
  {entity, event, parts}: SavedRecord,
  {replicas, current}: {replicas: Pick<RecoveryReplicas, "checkpoint">; current: () => void},
  retryUnavailable?: AbortSignal,
) {
  const eventID = event.id;
  const guard = () => {
    retryUnavailable?.throwIfAborted();
    current();
  };
  guard();
  await replicas.checkpoint(event, parts, retryUnavailable ? {retryUnavailable} : undefined);
  guard();
  // A temporary reader's routes do not replace the outbox's replica metadata.
  await commitBackupProof(account, entity, eventID, guard, row => row.pending ? {...row, pending: 0} : undefined);
  guard();
}

// The outbox commits each complete readback independently of slower routes.
export function retainRecoveryReplica(account:string,entity:string,eventID:string,verified:readonly string[],destinations:readonly string[],guard:()=>void=()=>{}){
  return commitBackupProof(account, entity, eventID, guard, current => {
    if (verified.some(url => !destinations.includes(url))) throw new Error("Unexpected recovery replica.");
    const replicated = [...new Set([...(current.replicated ?? []), ...verified])];
    const pending = destinations.length && destinations.every(url => replicated.includes(url)) ? 0 : current.pending;
    if (pending === current.pending && replicated.length === (current.replicated ?? []).length) return;
    return {...current, replicated, pending};
  });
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
  read.onsuccess=()=>{const current=read.result as SavedRecord|undefined;if(!current||current.event.id!==eventID||current.dispatch?.state==="refused"){tx.abort();return;}store.put({...current,service:attempt});};
  tx.oncomplete=()=>resolve();tx.onabort=tx.onerror=()=>reject(new TradeValidationError("Could not retain the exact service attempt. No request was sent."));
 });}finally{db.close();}
}
