import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {pendingCommands,writeCommand,read} from "./storage";

test("pending commands page within signed trade/account scope and keep retries beyond 100",async t=>{
 // Existing records keep their bytes while native indexes are added once.
 const retained={id:"retained-signed-record",status:"done",signed:{command:{trade_id:"retained",actor:"retained-actor",action:"complete"},signature:"exact retained bytes"}};
 await new Promise<void>((resolve,reject)=>{
  const request=indexedDB.open("arket.v2.market-operations",5);
  request.onupgradeneeded=()=>{
   for(const name of ["members","views"])request.result.createObjectStore(name,{keyPath:"id"});
   const commands=request.result.createObjectStore("commands",{keyPath:"id"});
   commands.createIndex("pendingTrade",["status","signed.command.trade_id","signed.command.actor","id"]);
   commands.createIndex("pendingAction",["status","signed.command.trade_id","signed.command.actor","signed.command.action","id"]);
  };
  request.onerror=()=>reject(request.error);request.onsuccess=()=>{
   const db=request.result,tx=db.transaction("commands","readwrite");tx.objectStore("commands").put(retained);
   tx.oncomplete=()=>{db.close();resolve();};tx.onabort=()=>reject(tx.error);
  };
 });
 const trade=crypto.randomUUID(),actor=crypto.randomUUID();
 for(let i=0;i<101;i++)await writeCommand({id:`a:${trade}:${i}`,status:"pending",signed:{command:{trade_id:trade,actor:"other-account",action:"chat"}}},()=>{});
 for(let i=0;i<103;i++)await writeCommand({id:`z:${trade}:${String(i).padStart(3,"0")}`,status:"pending",signed:{command:{trade_id:trade,actor,action:"chat"}}},()=>{});
 await writeCommand({id:`zz:${trade}`,status:"pending",signed:{command:{trade_id:trade,actor,action:"complete"}}},()=>{});
 const rows:{id:string;signed:{command:{action:string}}}[]=[];
 for await(const row of pendingCommands<typeof rows[number]>({trade,actor,action:"chat"})){
  rows.push(row);await writeCommand({...row,status:"done"},()=>{});
 }
 assert.deepEqual(await read("commands",retained.id),retained);
 assert.equal(rows.length,103);assert.equal(new Set(rows.map(row=>row.id)).size,103);
 const completion=[];for await(const row of pendingCommands<{id:string}>({trade,actor,action:"complete"}))completion.push(row);
 assert.deepEqual(completion.map(row=>row.id),[`zz:${trade}`]);
 const priority=[];for await(const row of pendingCommands<{id:string}>({trade,actor,limit:1})){priority.push(row);break;}
 assert.equal(priority.length,1);assert.equal(priority[0].id,`zz:${trade}`);
 t.diagnostic("103 scoped chat retries consumed across bounded pages; 101 other-account records excluded; completion and startup priority retained.");
});

test("pending take recovery reads the same indexed page with completed take history",async t=>{
 const builds=(status:"pending"|"done",id:string)=>writeCommand({id:`take:${id}`,status,
  signed:{command:{trade_id:id,actor:"same-wallet",action:"match"}}},()=>{});
 await builds("pending","pending-return");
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
 for(let i=0;i<120;i++)await builds("done",`historical-${i}`);
 assert.deepEqual(baseline,{ids:["take:pending-return"],reads:1});
 assert.deepEqual(await pending(),baseline);
});
