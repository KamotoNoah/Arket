import {test,expect,type Page} from "@playwright/test";
import {build} from "vite";
import {arkFixture} from "./ark-fixture";
import {createWallet,workerProfiler} from "./helpers";
import {writeFile,rm} from "node:fs/promises";


const byteAccounting=process.env.ARKET_PROFILE_BYTES==="1";
let compiled:Promise<void>|undefined;
const workerFile=new URL("../dist/activity-profile-worker.js",import.meta.url);
test.afterAll(()=>rm(workerFile,{force:true}));
async function profileReader(page:Page,phrase?:string,journal?:number){
  await (compiled??=(async()=>{
  // Test-only dependency comparison; normal application builds never read this.
  const reference=process.env.ARKET_PROFILE_SDK_REFERENCE;
  const nodeEnv=process.env.NODE_ENV;
  // Vite's production build changes the worker process environment. Restore it
  // before later development fixtures resolve React (which exposes act there).
  const bundle=await build({configFile:false,logLevel:"silent",resolve:{alias:reference?[{find:/^@arkade-os\/sdk$/,replacement:reference}]:[]},build:{write:false,minify:false,target:"esnext",rollupOptions:{input:"web/test/activity-profile-worker.ts",output:{inlineDynamicImports:true}}}}).finally(()=>{if(nodeEnv===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=nodeEnv;});
  if(Array.isArray(bundle)||!("output" in bundle))throw new Error("fixture worker build failed");
  const code=bundle.output.find(item=>item.type==="chunk")!;
  if(code.type!=="chunk")throw new Error("fixture worker missing");
    // A fulfilled synthetic worker response has an unknown IP address space
    // in Chromium and cannot reach the isolated local relay. Serve the fixture
    // through the real app host, retaining its normal local-network policy.
    await writeFile(workerFile,code.code);
  })());
    await page.evaluate(()=>{
      const worker=new Worker("/activity-profile-worker.js",{type:"module"}),calls=new Map<string,{resolve:(v:unknown)=>void;reject:(e:Error)=>void}>();
      worker.onmessage=({data})=>{const call=calls.get(data.id)!;calls.delete(data.id);if(data.error)call.reject(new Error(data.error));else call.resolve(data.result);};
      (window as any).activityProfile=(command:unknown)=>new Promise((resolve,reject)=>{const id=crypto.randomUUID();calls.set(id,{resolve,reject});worker.postMessage({id,command});});
    });
    const run=(command:Record<string,unknown>)=>page.evaluate(command=>(window as any).activityProfile(command),command);
    await run({kind:"profile mode",bytes:byteAccounting});
    if(phrase)await run({kind:"setup",phrase,journal});
    return run;
}

test("SDK IndexedDB storage profile: address-scoped snapshots and sparse updates",async({browser})=>{
  test.setTimeout(180000);
  const context=await browser.newContext();let profiler:Awaited<ReturnType<typeof workerProfiler>>|undefined;
  try{
    const page=await context.newPage();await page.goto("/");const run=await profileReader(page);
    profiler=await workerProfiler(browser,new URL("/activity-profile-worker.js",page.url()).href);
    for(const addresses of [1,10,100]){
      const setup=await run({kind:"storage setup",addresses}),retainedBefore=await profiler.collect();
      const samples=[];
      for(const phase of ["unchanged","unchanged","one changed","unchanged","sparse","duplicates"]){
        await profiler.start();
        const result=await run({kind:"storage profile",phase}),profile=await profiler.stop();
        expect(result.writes).toBe(phase==="one changed"?1:0);
        samples.push({...result,...profile});
      }
      await profiler.start({allocations:true});
      const allocationRead=await run({kind:"storage profile",phase:"unchanged"}),allocation=await profiler.stop();
      console.info(JSON.stringify({fixture:"SDK IndexedDB storage",addresses,rows:setup.rows,total:setup.total,samples,allocation:{elapsedMs:allocationRead.elapsedMs,sampledAllocatedBytes:allocation.sampledAllocatedBytes},
        byteAccounting,retainedBefore,retainedAfter:await profiler.collect(),bytes:byteAccounting?"serialized JSON characters, not memory/disk/network":"not collected",allocationScope:"separate 32KiB V8 allocation sample including collected objects; not process/total allocation",live:false}));
    }
  }finally{await profiler?.close();await context.close();}
});

test("retained Activity pages reuse one SDK history snapshot; fresh inputs invalidate it",async({browser})=>{
  const context=await browser.newContext();
  try{
    const page=await context.newPage();await page.goto("/");const phrase=await createWallet(page),sdk=await arkFixture(context,phrase,0);
    for(let i=0;i<74;i++)sdk.addCoin(1000+i,Number(sdk.coin.createdAt));
    // Scope I/O to the existing history fixture. The separate full-app journey
    // keeps SDK maintenance running; a global provider delta cannot isolate it.
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
    const run=await profileReader(page,phrase,0),head=await run({kind:"read"});
    expect(head.items).toBe(50);expect(head.next).toBeTruthy();
    const reads=sdk.calls.vtxos,second=await run({kind:"read",before:head.next,ids:head.rowIDs});
    expect(second.items).toBe(25);expect(second.next).toBeUndefined();
    expect(new Set(second.rowIDs).size).toBe(75);
    for(const name of ["sdkReads","contractSnapshots","vtxoReads","vtxoValueRows","vtxoCursorRows","swapPages","nativeReservationReads","localReads"])
      expect(second[name],name).toBe(0);
    const pageTwoIndexerReads=sdk.calls.vtxos-reads;expect(pageTwoIndexerReads).toBe(0);
    const before=await run({kind:"stats"}),fresh=sdk.addCoin(3210,Number(sdk.coin.createdAt)+1);
    await sdk.hint(fresh);
    await expect.poll(async()=>Number((await run({kind:"stats"})).availableSats)).toBe(Number(before.availableSats)+3210);
    const updated=await run({kind:"read",ids:second.rowIDs});
    expect(updated.rowIDs.some((id:string)=>id.startsWith(fresh.outpoint.txid))).toBe(true);
    expect(updated.sdkReads).toBe(1);
    expect(sdk.calls.bitcoin).toBe(0);expect(sdk.calls.effects).toBe(0);
    console.info(JSON.stringify({fixture:"history-owned pagination I/O",rows:75,pages:[head.items,second.items],
      pageTwo:{sdkReads:second.sdkReads,indexerReads:pageTwoIndexerReads,vtxoReads:second.vtxoReads,materializedRows:second.vtxoValueRows},
      freshInputHistoryReads:updated.sdkReads,liveNetwork:false}));
  }finally{await context.close();}
});

test("Activity profile: substantial public SDK history and displayed journal entries",async({browser})=>{
  // Twelve full public SDK history projections with CPU/heap sampling can
  // exceed three minutes at 10,000 outputs. This bounds only profiling, not
  // foreground feedback, observations or any financial retry deadline.
  test.setTimeout(300000);
  const context=await browser.newContext();let profiler:Awaited<ReturnType<typeof workerProfiler>>|undefined;
  try{
    const page=await context.newPage();await page.goto("/");const phrase=await createWallet(page),sdk=await arkFixture(context,phrase,0);
    // Only the profiling worker should observe these outputs. The app worker
    // would collect their exit graphs and contribute unrelated provider calls.
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
    for(let i=1;i<10000;i++)sdk.addCoin(1000+i);
    const run=await profileReader(page,phrase,1000);
    profiler=await workerProfiler(browser,new URL("/activity-profile-worker.js",page.url()).href);
    const baseline={...sdk.calls},samples=[];
    for(const [name,command]of [
      ["cold",{kind:"read"}], ["displayed",{kind:"read",displayed:1000}],
      ["unchanged hint",{kind:"read",displayed:1000}], ["unchanged hint repeat",{kind:"read",displayed:1000}],
      ["explicit refresh",{kind:"read",displayed:1000,refresh:true}],

    ]as const){
      const indexerBefore=sdk.calls.vtxos;
      await profiler.start();
      const activity=run(command);
      const rpcStarted=performance.now(),foreground=run({kind:"foreground"}).then(result=>({...result,roundTripMs:performance.now()-rpcStarted}));
      const {rowIDs:_,...result}=await activity,foregroundRPC=await foreground,profile=await profiler.stop();samples.push({name,...result,...profile,indexerReads:sdk.calls.vtxos-indexerBefore,foregroundRPC});
    }
    const receiptBefore=await run({kind:"stats"}),receiptIndexerBefore=sdk.calls.vtxos;
    const {rfqId}=await run({kind:"lightning receipt"});
    const {rowIDs:_,...receipt}=await run({kind:"read",displayed:1000,rfqId});
    console.info(JSON.stringify({fixture:"Activity Lightning-only refresh",byteAccounting,...receipt,indexerReads:sdk.calls.vtxos-receiptIndexerBefore,liveNetwork:false}));
    expect(receipt.lightningStatus).toBe("completed");
    expect(receipt.sdkReads).toBe(0);
    expect(receipt.swapPages).toBe(0);
    expect(receipt.rfqRecords).toBe(1);
    expect(sdk.calls.vtxos-receiptIndexerBefore).toBe(0);
    expect((await run({kind:"stats"})).publishes).toBe(receiptBefore.publishes);
    const retainedBefore=await profiler.collect();
    const updates=[];let incoming=sdk.coin;
    for(const kind of ["incoming","spent","status","burst during read"]){
      const before=await run({kind:"stats"}),indexerBefore=sdk.calls.vtxos;
      const changed=kind==="incoming"||kind==="burst during read"?sdk.addCoin(3210):kind==="status"?incoming:sdk.coin;
      if(kind==="incoming")incoming=changed;
      if(kind==="spent"){changed.isSpent=true;changed.spentBy=sdk.coin.outpoint.txid;}
      if(kind==="status")changed.isSwept=true;
      await profiler.start();
      let latestID=changed.outpoint.txid;
      await sdk.hint(changed,kind==="burst during read"?4:1,kind==="spent");
      await expect.poll(async()=>(await run({kind:"stats"})).hints).toBeGreaterThan(before.hints);
      expect((await run({kind:"stats"})).sdkReads).toBe(before.sdkReads); // Activity closed: hints stay lazy.
      if(kind==="burst during read")await run({kind:"hold history"});
      const pending=run({kind:"read",displayed:1000,txid:changed.outpoint.txid});
      void pending.catch(()=>{});
      if(kind==="burst during read"){
        await expect.poll(async()=>(await run({kind:"stats"})).historyEntered).toBe(true);
        const during=(await run({kind:"stats"})).hints,late=sdk.addCoin(3456);latestID=late.outpoint.txid;
        await sdk.hint(late,3);
        await expect.poll(async()=>(await run({kind:"stats"})).hints).toBeGreaterThan(during);
        await run({kind:"release history"});
      }
      const first=await pending;
      const difference=kind==="incoming"?3210:kind==="spent"?-42000:kind==="status"?-3210:6666;
      await expect.poll(async()=>Number((await run({kind:"stats"})).availableSats)).toBe(Number(before.availableSats)+difference);
      const fresh=await run({kind:"read",displayed:1000,txid:latestID});
      const after=await run({kind:"stats"});
      expect(after.sdkReads-before.sdkReads).toBeLessThanOrEqual(kind==="burst during read"?3:2);
      // Exclusions use the SDK unresolved-record index. Ark updates must add
      // neither signed reservation rows nor an unrelated display-history scan.
      expect(after.swapPages-before.swapPages).toBe(0);
      expect(after.reservationRecords-before.reservationRecords).toBe(0);
      if(kind==="incoming"||kind==="burst during read")expect(fresh.rowIDs.some((id:string)=>id.startsWith(latestID))).toBe(true);
      updates.push({kind,contractSnapshots:after.contractSnapshots-before.contractSnapshots,contractRows:after.contractRows-before.contractRows,nativeReservationReads:after.nativeReservationReads-before.nativeReservationReads,indexerReads:sdk.calls.vtxos-indexerBefore,firstMs:first.elapsedMs,sdkReads:after.sdkReads-before.sdkReads,
        vtxoCursorRows:after.vtxoCursorRows-before.vtxoCursorRows,vtxoReads:after.vtxoReads-before.vtxoReads,vtxoValueRows:after.vtxoValueRows-before.vtxoValueRows,vtxoKeyRows:after.vtxoKeyRows-before.vtxoKeyRows,vtxoReadBytes:after.vtxoReadBytes-before.vtxoReadBytes,
        vtxoWrites:after.vtxoWrites-before.vtxoWrites,vtxoWriteBytes:after.vtxoWriteBytes-before.vtxoWriteBytes,
        swapPages:after.swapPages-before.swapPages,reservationPages:after.reservationPages-before.reservationPages,reservationRecords:after.reservationRecords-before.reservationRecords,reservationBytes:after.reservationBytes-before.reservationBytes,terminalSwapPages:after.terminalSwapPages-before.terminalSwapPages,
        publishes:after.publishes-before.publishes,hints:after.hints-before.hints,...await profiler.stop()});
    }
    // A new session rejects the old pending Activity result. It owns its own
    // public SDK callback even when the underlying SDK instance is reused.
    await run({kind:"hold history"});
    const stale=run({kind:"read",displayed:1000,refresh:true}).then(()=>"accepted",()=>"session changed");
    await expect.poll(async()=>(await run({kind:"stats"})).historyEntered).toBe(true);
    await run({kind:"replace"});await run({kind:"release history"});
    expect(await stale).toBe("session changed");
    await run({kind:"read",displayed:1000});
    const retainedAfter=await profiler.collect(),workerTotals=await run({kind:"stats"});
    await run({kind:"dispatch",index:0});const dispatched=await run({kind:"read",displayed:1000});expect(dispatched.firstStatus).toBe("submitted");
    const completed=await run({kind:"complete",index:0,displayed:1000});expect(completed.firstStatus).toBe("completed");
    expect(sdk.calls.bitcoin).toBe(baseline.bitcoin);expect(sdk.calls.effects).toBe(0);
    for(const sample of samples.filter(sample=>sample.name.startsWith("unchanged"))){
      expect(sample.localReads).toBe(0);expect(sample.recordBytes).toBe(0);expect(sample.sdkReads).toBe(0);
    }
    console.info(JSON.stringify({fixture:"Activity large history",byteAccounting,byteFields:byteAccounting?"serialized payload lengths; includes accounting overhead":"disabled, zero byte counters are unmeasured",sdkHistory:10000,journal:1000,displayed:1000,samples,receipt,updates,retainedBefore,retainedAfter,workerTotals,
      routineBitcoinReads:0,effects:0,liveNetwork:false,rowCounts:"vtxoValueRows counts get/getAll values; vtxoCursorRows counts non-null index cursor callbacks separately; keys are not values",swapPages:"reservationPages use the SDK unresolved-record index; swapPages are display history; empty reservation replies contain no signed history",
      memory:"50ms V8 samples: sampled high-water only, not absolute peak/process memory; retained samples force GC; worker stalls use 20ms timer drift per profile window, excluding fixture setup",cpu:"1ms V8 sampling; busy estimate, not OS CPU; inclusive frames overlap and must not be summed"}));
  }finally{await profiler?.close();await context.close();}
});


test("Activity profile: one changed receipt among 1,001 signed Lightning records",async({browser})=>{
  test.setTimeout(90000);
  const context=await browser.newContext();
  try{
    const page=await context.newPage();await page.goto("/");const phrase=await createWallet(page);
    const sdk=await arkFixture(context,phrase,0);
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
    const run=await profileReader(page,phrase,1);
    const seed=await run({kind:"seed lightning history"});
    expect(seed.signed).toBe(true);expect(seed.records).toBe(1001);
    await run({kind:"read",rfqId:seed.rfqId});
    const samples=[];
    for(const full of [true,false,false,false]){
      await run({kind:"change lightning history",rfqId:seed.rfqId,full});
      const reads=sdk.calls.vtxos;
      const {rowIDs:_,...result}=await run({kind:"read",rfqId:seed.rfqId});
      samples.push({mode:full?"full invalidation baseline":"changed ID",...result});
      expect(result.items).toBe(50);expect(sdk.calls.vtxos).toBe(reads);
      expect(result.sdkReads).toBe(0);
      expect(result.rfqRecords).toBe(full?1001:1);expect(result.swapPages).toBe(full?11:0);
    }
    const unchanged=await run({kind:"read",rfqId:seed.rfqId});
    expect(unchanged.rfqRecords).toBe(0);expect(unchanged.rfqBytes).toBe(0);
    expect(sdk.calls.effects).toBe(0);
    console.info(JSON.stringify({fixture:"signed Lightning history",byteAccounting,records:1001,displayed:50,samples,unchangedRecords:0,unchangedBytes:0,
      bytes:"UTF-8 JSON bytes of locally returned SDK records; not disk/heap or network bytes",signedPayloads:"SDK-generated signed PSBTs in synthetic archived receipts; no financial dispatch",liveNetwork:false}));
  }finally{await context.close();}
});

test("SDK script pagination profile: genuine update across 10,000 outputs",async({browser})=>{
 test.setTimeout(180000);
 const context=await browser.newContext();let profiler:Awaited<ReturnType<typeof workerProfiler>>|undefined;
 try{
  const page=await context.newPage();await page.goto("/");const run=await profileReader(page);await run({kind:"storage setup",addresses:10});
  await run({kind:"script pages"}); // Warm SDK/storage; setup and warm-up are excluded.
  const samples=[];
  for(let i=0;i<5;i++){
   if(i===2)await run({kind:"storage profile",phase:"one changed"});
   const result=await run({kind:"script pages"});expect(result.total).toBe(10000);expect(result.sum).toBe(59995000);expect(result.order).toBe(3777099912);samples.push(result);
  }
  profiler=await workerProfiler(browser,new URL("/activity-profile-worker.js",page.url()).href);
  const retainedBefore=await profiler.collect();await profiler.start({allocations:true});await run({kind:"script pages"});const detailed=await profiler.stop(),retainedAfter=await profiler.collect();
  console.info(JSON.stringify({fixture:"SDK script pagination",outputs:10000,addresses:10,pageLimit:100,samples,separateProfile:detailed,retainedBefore,retainedAfter,
   memory:"separate sampled allocations and forced-GC retained heap, not peak/process memory",live:false}));
 }finally{await profiler?.close();await context.close();}
});


test("SDK contract grouping profile: 500 contracts and 10,000 outputs",async({browser})=>{
 test.setTimeout(180000);const context=await browser.newContext();let profiler:Awaited<ReturnType<typeof workerProfiler>>|undefined;
 try{
  const page=await context.newPage();await page.goto("/");const run=await profileReader(page);await run({kind:"groups setup"});await run({kind:"groups read"});
  const samples=[];for(let i=0;i<5;i++){
   const value=await run({kind:"groups read",update:i===2});expect(value.groups).toBe(500);expect(value.total).toBe(10000);expect(value.sum).toBe(59995000);samples.push(value);
  }
  profiler=await workerProfiler(browser,new URL("/activity-profile-worker.js",page.url()).href);
  const retainedBefore=await profiler.collect();await profiler.start({allocations:true});await run({kind:"groups read"});const detailed=await profiler.stop(),retainedAfter=await profiler.collect();
  console.info(JSON.stringify({fixture:"SDK contract grouping",contracts:500,outputs:10000,samples,separateProfile:detailed,retainedBefore,retainedAfter,
    memory:"separate sampled allocations/high-water and forced-GC heap, not peak/process memory",live:false}));
 }finally{await profiler?.close();await context.close();}
});
