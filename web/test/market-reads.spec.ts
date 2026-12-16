import {test,expect} from "@playwright/test";
import {createServer} from "vite";

test("trade retries retain the original review and wallet failure at phone width",async({page})=>{
 await page.setViewportSize({width:390,height:844});
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{const {tradeFailureProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return tradeFailureProbe();});
  expect(result).toEqual({cancellationRetry:true,wrongRetry:false,reviewOpen:true,calls:["cancel_early","lock"],
   duplicateFunding:false,busyStatus:"Securing trade funds…",blockedStatus:"Securing this trade is paused.",walletAction:true,exactError:true,genericError:false});
 }finally{await server.close();}
});

test("an overdue disputed trade keeps background renewal quiet and recovers without polling",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{const {disputeRenewalProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return disputeRenewalProbe();});
  expect(result).toEqual({quiet:true,actionable:true,recoveryOpened:true,checks:3,cleared:true});
 }finally{await server.close();}
});

test("offer controls retry the saved action even before pending membership arrives",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{const {offerAvailabilityProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return offerAvailabilityProbe();});
  expect(result).toEqual({before:"Resume offer",after:{label:"Check saved result",status:"Checking whether your offer paused. Retry the saved action to check its result."},
    reconciled:"Resume offer",calls:["resume","pause"]});
 }finally{await server.close();}
});

test("marketplace read owner reuses complete replies and preserves newer hints and accounts",async({page})=>{
 test.setTimeout(60000);
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,strictPort:false,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const samples=await page.evaluate(async()=>{const {marketReadProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return marketReadProbe();});
  console.info(JSON.stringify({fixture:"marketplace response reuse",samples,live:false}));
  expect(samples).toEqual([
   ...["buyer","seller"].map(makerRole=>({fixture:"action before unchanged hints",makerRole,hints:20,detailReads:0,returnedBytes:0,detailDecodes:0,workerMessages:0})),
   {fixture:"newer hint during read",detailReads:2,finalRevision:"6"},
   {fixture:"same hints during read",detailReads:1,finalRevision:"7"},
   {fixture:"action supersedes held hint read",detailReads:1,finalRevision:"9"},
   {fixture:"account replacement",detailReads:1,finalRevision:"1",staleSelection:false,stalePersona:false},
   {fixture:"summary requires detail",detailReads:1,hasDetails:true},
   {fixture:"same account reconnect",detailReads:0,finalRevision:"1"},
   {fixture:"publication reply before listing hints",listingReads:0,listed:true},
   {fixture:"old account read completes late",finalRevision:"1"},
   {fixture:"action completes while receipt read is held",opening:false,revision:"2",hasDetails:true},
   {fixture:"lock and reopen same account",revision:"1"},
   {fixture:"complete reply supersedes failed refresh",errorCleared:true,detailReads:0},
   {fixture:"rejected worker notification",retried:true,retained:true,detailReads:0,staleNotifications:0},
   {fixture:"accepted completed hints",hints:20,workerMessages:0,workerJSONBytes:0,detailReads:0},
   {fixture:"newer completed observation",workerMessages:1},
   {fixture:"pending notifications and account replacement",workerMessages:3,latestRevision:"53"},
   {fixture:"paused listing resists delayed pages and receipts",afterPage:false,afterReconnect:false,available:false,revision:"61"},
   {fixture:"offline reopen across delayed snapshots",beforePause:{revision:"60",available:false,details:false},afterPause:{revision:null,available:false,details:false}},
   {fixture:"resume restores the same listing",listed:true,revision:"62"},
   {fixture:"public removal",listed:false,listingReads:0},
   {fixture:"offer results while private membership is held",loaded:true,privateReady:false},
   {fixture:"50 row offer snapshot",comparisons:49,offers:50},
   {fixture:"private trades ready while public refresh is held",loaded:true,offers:50,privateReady:true},
   {fixture:"initial listing page preserves newer rows and selected details",updated:"63",fresh:true,full:true},
   {fixture:"older recipient outside recent and outgoing work",summaryReads:1,detailReads:1,workerMessages:1,saved:true},
   {fixture:"unchanged older recipient hints",reads:0,workerMessages:0},
   {fixture:"older recipient remount uses durable admission",summaryReads:1,detailReads:0,workerMessages:0},
   {fixture:"recipient summary cannot hide other pending work",detailReads:1,workerMessages:1},
   {fixture:"missing recipient check remains retryable",summaryReads:2,detailReads:0,errorCleared:true},
   {fixture:"recipient catches up without another change",summaryReads:2,detailReads:0,checked:["71"]},
   {fixture:"full reply during recipient recovery check",detailReads:0,workerMessages:1},
   {fixture:"public market viewers",removed:100,listingReads:0},
   {fixture:"public market publication",listingReads:0},
   {fixture:"open public listing",listingReads:1},
  ]);
 }finally{await server.close();}
});

test("an offer, a selected listing and saved details keep independent warnings for one observer",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
   await server.listen();const address=server.httpServer!.address();
   if(!address||typeof address==="string")throw Error("No fixture port.");
   await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
   const result=await page.evaluate(async()=>{
     const {marketReadWarningProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");
     return marketReadWarningProbe();
   });
   const clear={offers:"",saved:"",any:false},listing={offers:"Listing unavailable",saved:"",any:true};
   expect(result).toEqual({
     both:{...listing,saved:"Saved trade unavailable"},afterDetail:listing,
     opening:{...listing,offers:"Offer terms unavailable"},afterClose:listing,
     stale:{...listing,offers:"Offer update is still loading.",published:false},
     afterRemoval:clear,reopened:clear,beforeSwitch:listing,afterSwitch:clear,
   });
 }finally{await server.close();}
});

test("a recent or history retry clears only the matching persona grant warning",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  for(const withHistory of [false,true]){
   const result=await page.evaluate(async withHistory=>{
     const {personaGrantProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");
     return personaGrantProbe(withHistory);
   },withHistory);
   expect(result).toEqual({recent:{warning:withHistory,owner:true,revision:"7"},attempts:withHistory?[2,2]:[2],
     heads:withHistory?[1,1]:[1],history:withHistory?1:0,warning:""});
  }
 }finally{await server.close();}
});

test("reconnect checks unchanged and completed trades across the 50 row and 4 MiB limits",async({page})=>{
 test.setTimeout(60_000);
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  for(const [count,payloadBytes,boundary] of [[50,0,0],[51,0,50],[12,370*1024,11]]){
   const result=await page.evaluate(async args=>{
     const {reconnectPageProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");
     return reconnectPageProbe(args.count,args.payloadBytes);
   },{count,payloadBytes});
   expect(result).toEqual({boundary,unchanged:{active:count,reads:boundary?["7"]:[],error:""},
     completed:{active:count-1,history:1,selected:"completed",reads:["8"],error:""}});
  }
 }finally{await server.close();}
});

test("authenticated recent details correct the cached room even at the same revision",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{const {cachedTradeCorrectionProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return cachedTradeCorrectionProbe();});
  expect(result).toEqual({before:{room:"funded",confirmed:false},corrected:"completed",room:"completed",details:true,received:true,
    confirmed:true,history:["completed"],active:0,view:"completed",reads:0,notices:["completed"],saved:["completed"]});
 }finally{await server.close();}
});

test("only the visible conversation catches up, including a hint during a held read",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{const {chatReadProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return chatReadProbe();});
  console.info(JSON.stringify({fixture:"visible conversation",...result}));
  expect(result).toEqual({unrelated:0,otherThreads:0,hidden:0,reopened:{reads:1,latest:true},gap:{reads:1,latest:true},whileHeld:1,afterHeld:2,keptHistory:true});
 }finally{await server.close();}
});

test("maker room catches up during a throttled read and notification navigation joins the retry",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{const {staleMakerProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return staleMakerProbe();});
  expect(result).toEqual({opened:"4",reads:2,room:"matched"});
 }finally{await server.close();}
});

test("room sync distinguishes deferred wallet wakes from covered coordinator revisions",async({page})=>{
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,hmr:false}});
 try{
  await server.listen();const address=server.httpServer!.address();
  if(!address||typeof address==="string")throw Error("No fixture port.");
  await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
  const result=await page.evaluate(async()=>{const {roomSyncProbe}=await import(/* @vite-ignore */ "/test/"+"market-read-browser.tsx");return roomSyncProbe();});
  expect(result).toEqual({held:1,repeated:2,unrelated:2,coalesced:3,recovered:5,applied:5});
 }finally{await server.close();}
});
