import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {pendingCommands,writeCommand,read} from "./storage";
import {loadVault} from "../wallet/vault";
import {localRecovery} from "../wallet/recovery-store";
import {seedCommandRows} from "../../test/command-rows";

test("a fresh profile ignores previous test sign-ins, commands and recovery without deleting them",async()=>{
 const previous=[
  ["arket.v2.vault:mutinynet:arket-local-v1","vault","current"],
  ["arket.v2.market-operations:mutinynet:arket-local-v1","members","offer"],
  ["arket.v2.recovery.mutinynet:arket-local-v1:alice","records","trade:offer"],
 ];
 for(const [name,store,key] of previous){
  await new Promise<void>((resolve,reject)=>{
   const open=indexedDB.open(name);
   open.onupgradeneeded=()=>open.result.createObjectStore(store).put({id:key},key);
   open.onsuccess=()=>{open.result.close();resolve();};
   open.onerror=()=>reject(open.error);
  });
 }
 assert.equal(await loadVault(),undefined);
 assert.equal(await read("members","offer"),undefined);
 assert.deepEqual(await localRecovery("alice"),[]);
 const current=await indexedDB.databases();
 for(const [name] of previous)assert.ok(current.some(db=>db.name===name&&db.version===1));
});

test("pending commands page within signed trade/account scope and keep retries beyond 100",async t=>{
 const trade=crypto.randomUUID(),actor=crypto.randomUUID();
 for(let i=0;i<101;i++)await writeCommand({id:`a:${trade}:${i}`,status:"pending",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",trade_id:trade,actor:"other-account",action:"chat"}}},()=>{});
 for(let i=0;i<103;i++)await writeCommand({id:`z:${trade}:${String(i).padStart(3,"0")}`,status:"pending",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",trade_id:trade,actor,action:"chat"}}},()=>{});
 await writeCommand({id:`zz:${trade}`,status:"pending",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",trade_id:trade,actor,action:"complete"}}},()=>{});
 const rows:{id:string;signed:{command:{action:string;network:string;coordinator:string}}}[]=[];
 for await(const row of pendingCommands<typeof rows[number]>({trade,actor,action:"chat"})){
  rows.push(row);await writeCommand({...row,status:"done"},()=>{});
 }
 assert.equal(rows.length,103);assert.equal(new Set(rows.map(row=>row.id)).size,103);
 const completion=[];for await(const row of pendingCommands<{id:string}>({trade,actor,action:"complete"}))completion.push(row);
 assert.deepEqual(completion.map(row=>row.id),[`zz:${trade}`]);
 const priority=[];for await(const row of pendingCommands<{id:string}>({trade,actor,limit:1})){priority.push(row);break;}
 assert.equal(priority.length,1);assert.equal(priority[0].id,`zz:${trade}`);
 t.diagnostic("103 scoped chat retries consumed across bounded pages; 101 other-account records excluded; completion and startup priority retained.");
});

test("pending take recovery reads the same indexed page with completed take history",async t=>{
 const row=(status:"pending"|"done",id:string)=>({id:`take:${id}`,status,
  signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",trade_id:id,actor:"same-wallet",action:"match"}}});
 await writeCommand(row("pending","pending-return"),()=>{});
 const original=IDBIndex.prototype.getAll;
 let reads=0;
 t.mock.method(IDBIndex.prototype,"getAll",function(this:IDBIndex,...args:Parameters<IDBIndex["getAll"]>){
  if(this.name==="pendingAction")reads++;
  return original.apply(this,args);
 });
 const pending=async()=>{
  reads=0;
  const ids=[];
  for await(const row of pendingCommands<{id:string}>({action:"match"}))ids.push(row.id);
  return {ids,reads};
 };
 const baseline=await pending();
 await seedCommandRows(Array.from({length:120},(_,i)=>row("done",`historical-${i}`)));
 assert.deepEqual(baseline,{ids:["take:pending-return"],reads:1});
 assert.deepEqual(await pending(),baseline);
});

test("pending commands require the deployment on initial save and on replay",async()=>{
 for(const [network,coordinator] of [["mainnet","arket-local-v1"],["mutinynet","another-market"]]){
  const trade=crypto.randomUUID(),actor=crypto.randomUUID();
  const row={id:crypto.randomUUID(),status:"pending" as const,signed:{command:{trade_id:trade,actor,action:"chat",network,coordinator}}};
  await assert.rejects(writeCommand(row,()=>{}),/different deployment/);
  // Simulate a misplaced on-disk row independently of the normal write path.
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
   const req=indexedDB.open("arket.v3.mutinynet:arket-local-v1.market-operations");
   req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
  });
  try{
   await new Promise<void>((resolve,reject)=>{
    const tx=db.transaction("commands","readwrite");tx.objectStore("commands").put(row);
    tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);
   });
   await assert.rejects(read("commands",row.id),/different deployment/);
   await assert.rejects(pendingCommands({trade,actor}).next(),/different deployment/);
  }finally{db.close();}
 }
});
