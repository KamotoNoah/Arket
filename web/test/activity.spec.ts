import {test,expect,type Page} from "@playwright/test";
import {createWallet,unlockWallet,openMarket} from "./helpers";
import {navigate} from "../../scripts/live-browser";
import {boardingFixture} from "./boarding-fixture";
import {labFixture} from "../src/dev/trade-scenes";
import {POLICY,type Snapshot,type Trade} from "../src/protocol";
import {details} from "../src/trade/model";
import {deriveKeys,tradeIdentity} from "../src/wallet/keys";

const gate=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
const row=(n:number,state:Trade["state"]="completed"):Trade=>({
 id:`41000000-0000-4000-8000-${String(n).padStart(12,"0")}`,revision:"3",state,maker_role:"seller",maker:"a".repeat(64),
 principal_sats:"100000",fiat_currency:"USD",fiat_minor:"10000",policy_id:POLICY,maker_bond_sats:"10000",
 taker_bond_sats:"10000",maker_fee_sats:"500",taker_fee_sats:"1000",fixture:true,
});

async function seedViews(page:Page,trades:Trade[],unknown:string[]=[]){
 await page.evaluate(async({trades,unknown})=>{
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{const open=indexedDB.open("arket.v3.mutinynet:arket-local-v1.market-operations");open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
  try{await new Promise<void>((resolve,reject)=>{
   const tx=db.transaction(["members","views"],"readwrite");
   for(const {id,revision,state,maker:actor} of trades){
    // Display indices use the current protocol. No signing descriptor or
    // spending authority is supplied by this read-only history fixture.
    tx.objectStore("members").put({protocol:"arket.market.v1",id,actor,generation:"fixture-generation"});
    if(!unknown.includes(id))tx.objectStore("views").put({id,revision,state});
   }
   tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);
  });}finally{db.close();}
 },{trades,unknown});
}

for(const mode of ["large blocked history","failed history","unknown discovery","paged history"] as const)test(`active startup isolates ${mode}`,async({browser})=>{
 // Unlike the startup checks, this case authorizes two full pages (76 identities).
 if(mode==="paged history")test.setTimeout(75000);
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage(),blocked=gate(),release=gate();
 const grants:string[]=[],summaries:string[]=[],fullReads:string[]=[],granted=new Set<string>();let activeReads=0,historyReads=0,held=0,maxHeld=0,failHistory=true;
 await page.goto(f.url);const keys=deriveKeys(await createWallet(page));
 const owned=(n:number,state:Trade["state"])=>{const trade=row(n,state);return {...trade,maker:tradeIdentity(keys,trade.id).actor};};
 const history=Array.from({length:mode==="large blocked history"?1000:mode==="paged history"?75:8},(_,i)=>owned(i+1,"completed"));
 const active=owned(mode==="paged history"?0:2000,"matched"),all=[...history,active];
 try{
  await openMarket(page); // Market storage is intentionally absent on ordinary-wallet startup.
  await seedViews(page,all,mode==="unknown discovery"?history.map(trade=>trade.id):[]);
  f.serviceHook(async(request,phase)=>{
   const input=JSON.parse(request.payload);
   if(request.operation==="authorize"){
    const actor=input.public_key;
    if(phase!=="request"){if(phase==="reply")granted.add(actor);return;}
    grants.push(actor);
    if(actor!==active.maker&&mode==="large blocked history"){held++;maxHeld=Math.max(maxHeld,held);blocked.resolve();await release.promise;held--;}
    if(actor===history[0].maker&&(mode==="failed history"||mode==="unknown discovery")&&failHistory){await f.fulfillService(request,503,{code:"unavailable",message:"Fixture historical grant unavailable."});return false;}
   }
   if(phase!=="request")return;
   if(request.operation==="snapshot"&&!input.listed){
    let trades:Trade[];
    // These are summary rows. A recent page must supply any omitted details.
    if(input.recent)trades=[];
    else if(input.history){historyReads++;trades=history.filter(trade=>granted.has(trade.maker)&&(!input.after||trade.id>input.after)&&(!input.through||trade.id<=input.through));}
    else{activeReads++;trades=granted.has(active.maker)?[active]:[];}
    await f.fulfillService(request,200,{trades,cursor:"0"});return false;
   }
   if(request.operation==="trade"&&input.id.startsWith("41000000-")){
    if(input.summary){summaries.push(input.id);if(mode==="unknown discovery"){blocked.resolve();await release.promise;}}else fullReads.push(input.id);
    const trade=all.find(trade=>trade.id===input.id)!;
    await f.fulfillService(request,200,input.summary?{...trade,recipient_recovery:{generation:"fixture-generation",recipients:{}}}:trade);return false;
   }
  });
  await page.reload();await unlockWallet(page);await openMarket(page);
  await navigate(page,"Trades");
  await expect(page.locator(`[data-activity-trade="${active.id}"]`)).toBeVisible();
  expect(activeReads).toBeGreaterThan(0);expect(historyReads).toBe(0);
  if(mode==="unknown discovery"){
   await blocked.promise;expect(fullReads).toEqual([]);release.resolve();
   await expect(page.getByText(/^Some saved trades couldn.t be loaded\./)).toBeVisible();
   await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
   await expect(page.getByText("Trade updates are temporarily unavailable.",{exact:true})).toHaveCount(0);
   await expect(page.getByRole("button",{name:"Retry saved trades",exact:true})).toBeVisible();
   await navigate(page,"Home");
   await expect(page.getByText(/^Some saved trades couldn.t be loaded\./)).toHaveCount(0);
   await navigate(page,"Activity");
   await expect(page.getByText(/^Some saved trades couldn.t be loaded\./)).toBeVisible();
   expect(summaries).toHaveLength(7);expect(fullReads).toEqual([]);
   await expect.poll(()=>page.evaluate(async()=>{
    const db=await new Promise<IDBDatabase>((resolve,reject)=>{const open=indexedDB.open("arket.v3.mutinynet:arket-local-v1.market-operations");open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
    try{return await new Promise<number>((resolve,reject)=>{const read=db.transaction("views").objectStore("views").count();read.onsuccess=()=>resolve(read.result);read.onerror=()=>reject(read.error);});}finally{db.close();}
   })).toBe(8);
   failHistory=false;grants.length=0;summaries.length=0;
   await page.reload();await unlockWallet(page);await openMarket(page);
   await navigate(page,"Trades");
   await expect(page.locator(`[data-activity-trade="${active.id}"]`)).toBeVisible();
   await expect.poll(()=>summaries.length).toBe(8);
   expect(new Set(summaries)).toEqual(new Set(history.map(trade=>trade.id)));expect(new Set(grants)).toEqual(new Set(all.map(trade=>trade.maker)));
   return;
  }
  expect(grants[0]).toBe(active.maker);expect(fullReads).toEqual([]);
  if(mode==="failed history")await expect.poll(()=>summaries.length).toBe(7);
  await navigate(page,"Activity");
  if(mode==="large blocked history"){
   await blocked.promise;await expect.poll(()=>held).toBe(4);expect(historyReads).toBe(0);
   await navigate(page,"Trades");
   await page.locator(`[data-activity-trade="${active.id}"]`).click();
   await expect(page.getByRole("heading",{name:"Trade details unavailable",exact:true})).toBeVisible();
   expect(maxHeld).toBeLessThanOrEqual(4);
   console.info(JSON.stringify({fixture:"active startup with held recovery discovery",closedIdentities:1000,activeGrants:1,startupHistoryRequests:0,startupSummaryRequests:0,maxHeldRecoveryGrants:maxHeld,liveNetwork:false}));
  }else if(mode==="paged history"){
   // Background recovery can authorize later identities before this page
   // renders. Check the identities needed for this page, then its exact rows.
   const waitForPage=async(pageNumber:number,rows:number)=>{
    const required=[active,...history.slice(0,rows)];
    await expect.poll(()=>({historyReads,missing:required.filter(row=>!granted.has(row.maker)).length}),
      {timeout:30000,message:`Requesting authorized history page ${pageNumber}`}).toEqual({historyReads:pageNumber,missing:0});
    await expect(page.locator("[data-activity-trade]")).toHaveCount(rows);
   };
   await waitForPage(1,50);
   expect(new Set(grants).size).toBe(grants.length);expect(historyReads).toBe(1);
   await page.getByRole("button",{name:"More history",exact:true}).click();
   await waitForPage(2,75);
   expect(grants).toHaveLength(76);expect(historyReads).toBe(2);
   expect(summaries.length).toBeGreaterThan(0);expect(summaries.length).toBeLessThanOrEqual(75);expect(new Set(summaries).size).toBe(summaries.length);expect(fullReads).toEqual([]);
  }else{
   await expect(page.getByText("Some history identities could not be authorized. Retry history; your active trades remain available.",{exact:true})).toBeVisible();
   await expect(page.getByText("Trade updates are temporarily unavailable.",{exact:true})).toHaveCount(0);
   await expect(page.locator("[data-activity-trade]")).toHaveCount(7);
   const refusedGrants=grants.filter(actor=>actor===history[0].maker).length;
   await navigate(page,"Trades");
   await expect(page.locator(`[data-activity-trade="${active.id}"]`)).toBeVisible();
   failHistory=false;await navigate(page,"Home");await navigate(page,"Activity");
   await expect(page.locator("[data-activity-trade]")).toHaveCount(8);
   expect(historyReads).toBe(2);expect(grants.filter(actor=>actor===active.maker)).toHaveLength(1);
   expect(grants.filter(actor=>actor===history[0].maker)).toHaveLength(refusedGrants+1);
   for(const trade of history.slice(1))expect(grants.filter(actor=>actor===trade.maker)).toHaveLength(1);
  }
 }finally{release.resolve();await page.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("Activity loads history lazily, keeps navigation responsive and retries an exact page without losing newer rows",async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage(),entered=gate(),release=gate();
 const historyURLs:string[]=[],details:string[]=[],financial:string[]=[],external:string[]=[];let rejectMore=true;
 const history=Array.from({length:75},(_,i)=>row(i+1));
 const updatedFirst={...history[0],revision:"4",state:"refunded" as const};
 page.on("request",request=>{
  const url=new URL(request.url());
  if(url.protocol.startsWith("http")&&url.origin!==new URL(f.url).origin)external.push(url.origin);
 });
 f.serviceHook(async(request,phase)=>{
  if(phase!=="request")return;const input=JSON.parse(request.payload);
  if(["command","writer","execute"].includes(request.operation))financial.push(request.operation);
  if(request.operation==="snapshot"&&input.history){
   historyURLs.push(JSON.stringify(input));
   if(!input.after){entered.resolve();await release.promise;await f.fulfillService(request,200,{trades:history.slice(0,50),cursor:"0",next:history[49].id});}
   else if(rejectMore){rejectMore=false;await f.fulfillService(request,503,{code:"unavailable",message:"Fixture history read interrupted."});}
   else await f.fulfillService(request,200,{trades:[updatedFirst,...history.slice(50)],cursor:"0"});return false;
  }
  if(request.operation==="trade"&&input.id.startsWith("41000000-")){details.push(input.id);await f.fulfillService(request,200,input.id===updatedFirst.id?updatedFirst:history.find(trade=>trade.id===input.id));return false;}
 });
 try{
  await page.goto(f.url);await createWallet(page);await openMarket(page);
  expect(historyURLs).toHaveLength(0);expect(details).toHaveLength(0);
  const nav=page.getByRole("navigation",{name:"Main navigation"});
  await nav.getByRole("button",{name:"Activity",exact:true}).click();await entered.promise;
  await expect(page.getByText("Loading trades...",{exact:true})).toBeVisible();
  await nav.getByRole("button",{name:"Home",exact:true}).click();await expect(page.getByRole("region",{name:"Ark wallet"})).toBeVisible();
  release.resolve();await nav.getByRole("button",{name:"Activity",exact:true}).click();
  await expect(page.locator("[data-activity-trade]")).toHaveCount(50);expect(historyURLs).toHaveLength(1);expect(details).toHaveLength(0);
  await page.getByRole("button",{name:"More history",exact:true}).click();
  await expect(page.getByText("Fixture history read interrupted.",{exact:true})).toBeVisible();await expect(page.locator("[data-activity-trade]")).toHaveCount(50);
  await page.getByRole("button",{name:"Retry history",exact:true}).click();await expect(page.locator("[data-activity-trade]")).toHaveCount(75);
  expect(historyURLs[1]).toBe(historyURLs[2]);
  const first=page.locator(`[data-activity-trade="${history[0].id}"]`);await expect(first.locator(".status-label")).toHaveText("Cancelled");
  await first.click();await expect(page.getByRole("complementary",{name:"Trade room"}).getByRole("heading",{name:"Cancelled",exact:true})).toBeVisible();
  expect(details).toEqual([history[0].id]);
  await nav.getByRole("button",{name:"Activity",exact:true}).click();
  await first.click();
  await expect(page.getByRole("complementary",{name:"Trade room"}).getByRole("heading",{name:"Cancelled",exact:true})).toBeVisible();
  // The fixture returns a summary. Only a full record satisfies a later detail read.
  expect(details).toEqual([history[0].id,history[0].id]);
  await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  expect(financial).toEqual([]);expect(external).toEqual([]);
  console.info(JSON.stringify({fixture:"lazy trade history",historyRequests:historyURLs.length,detailRequests:details.length,loadedRows:75,financialRequests:0,bitcoinRequests:0,liveNetwork:false}));
 }finally{release.resolve();await context.close();await f.close();}
});

test("a delayed public page cannot resurrect a changed listing or discard loaded offers",async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage(),entered=gate(),release=gate(),changed=gate();
 let snapshot:Snapshot|undefined;
 await context.route("https://**",route=>route.abort());
 f.serviceHook(async(request,phase)=>{
  if(phase!=="request")return;const input=JSON.parse(request.payload);
  if(request.operation==="snapshot"&&input.listed){
   if(input.after){entered.resolve();await release.promise;await f.fulfillService(request,200,{trades:[snapshot!.trades[0],...Array.from({length:25},(_,i)=>row(i+51,"listed"))],cursor:snapshot!.cursor});}
   else{snapshot={trades:Array.from({length:50},(_,i)=>row(i+1,"listed")),cursor:"0",next:row(50).id};await f.fulfillService(request,200,snapshot);}return false;
  }
  if(request.operation==="changes"){await changed.promise;await f.fulfillService(request,200,{events:input.after==="0"?[{seq:"1",change:{kind:"listing_changed",trade_id:snapshot!.trades[0].id,revision:"4"}}]:[],cursor:"1",more:false});return false;}
  if(request.operation==="listing"){await f.fulfillService(request,404,{code:"not_found",message:"Offer no longer available."});return false;}
 });
 try{
  await page.goto(f.url);await createWallet(page);await openMarket(page,false);
  await expect(page.getByRole("article")).toHaveCount(50);
  await page.getByRole("button",{name:"More offers",exact:true}).click();await entered.promise;
  const id=snapshot!.trades[0].id;
  changed.resolve();await expect(page.locator(`[data-offer-id="${id}"]`)).toHaveCount(0);
  release.resolve();await expect(page.getByRole("article")).toHaveCount(74);
  await expect(page.locator(`[data-offer-id="${id}"]`)).toHaveCount(0);
 }finally{changed.resolve();release.resolve();await context.close();await f.close();}
});

test("authenticated cursor reset reconciles an active trade that completed while disconnected",async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage(),ready=gate(),reset=gate(),release=gate();
 const {trade}=labFixture({scene:"completed",maker:"seller",viewer:"seller"});
 trade.id=row(1).id;
 trade.revision="4";
 let completed=false,streams=0,detailReads=0,history=0;
 f.serviceHook(async(request,phase)=>{
  if(phase!=="request")return;const input=JSON.parse(request.payload);
  if(request.operation==="snapshot"&&!input.listed){
   await ready.promise;
   if(input.history)history++;
   // Neither the active nor the recent snapshot supplies the completed row.
   const matched={...trade,state:"matched",revision:"3",details:undefined,event_at:undefined};
   await f.fulfillService(request,200,{trades:completed||input.recent||input.history?[]:[matched],cursor:"0"});
   return false;
  }
  if(request.operation==="trade"&&input.id===trade.id&&!input.summary&&completed){
   detailReads++;
   await f.fulfillService(request,200,trade);
   return false;
  }
  // Update heads use the same operation, but only a cursor read can reset.
  if(request.operation==="changes"&&typeof input.after==="string"&&++streams===1){
   reset.resolve();await release.promise;
   await f.fulfillService(request,409,{code:"cursor_reset",message:"Reload the market snapshot."});return false;
  }
 });
 try{
  await page.goto(f.url);
  const keys=deriveKeys(await createWallet(page));
  try{
   const seller=tradeIdentity(keys,trade.id),terms=details(trade);
   trade.maker=seller.actor;
   terms.maker.actor=seller.actor;
   terms.maker.chat=seller.chatPublicKey;
   trade.details=JSON.stringify(terms);
  }finally{keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
  ready.resolve();
  await openMarket(page,false);await navigate(page,"Trades");
  await page.locator(`[data-activity-trade="${trade.id}"]`).click();
  await expect(page.getByRole("heading",{name:"Trade details unavailable",exact:true})).toBeVisible();
  completed=true;await reset.promise;release.resolve();
  const room=page.getByRole("complementary",{name:"Trade room"});
  await expect(room.getByRole("heading",{name:"Trade complete.",exact:true})).toBeVisible();
  await expect(room.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","completed");
  expect(detailReads).toBeGreaterThan(0);expect(history).toBe(0);
  await navigate(page,"Activity");
  await expect(page.locator("[data-activity-trade]")).toHaveCount(1);
  await expect(page.locator("[data-activity-trade]").locator(".status-label")).toHaveText("Completed");
  await expect(page.getByRole("navigation",{name:"Main navigation"}).getByRole("button",{name:"Your trades",exact:true}).locator(".nav-count")).toHaveCount(0);
 }finally{ready.resolve();release.resolve();await context.close();await f.close();}
});

for(const failedRead of [false,true])test(`overlapping listing hints retain the newest removal revision; failed fresh read ${failedRead}`,async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage(),entered=gate(),release=gate(),stop=gate();
 const trade={...row(1,"listed"),revision:"4"};let streams=0,reads=0;
 f.serviceHook(async(request,phase)=>{
  if(phase!=="request")return;const input=JSON.parse(request.payload);
  if(request.operation==="snapshot"&&input.listed){await f.fulfillService(request,200,{trades:[trade],cursor:"0"});return false;}
  if(request.operation==="listing"&&input.id===trade.id){
   reads++;if(reads===1){entered.resolve();await release.promise;}
   await f.fulfillService(request,failedRead&&reads===2?503:404,{code:failedRead&&reads===2?"unavailable":"not_found",message:"Offer no longer available."});return false;
  }
  if(request.operation==="changes"){
   if(streams++){await stop.promise;return false;}
   await f.fulfillService(request,200,{events:["5","6"].map((revision,i)=>({seq:String(i+1),change:{kind:"listing_changed",trade_id:trade.id,revision}})),cursor:"2",more:false});return false;
  }
 });
 try{
  await page.goto(f.url);await createWallet(page);await openMarket(page,false);
  await entered.promise;await expect(page.getByRole("article")).toHaveCount(1);
  release.resolve();await expect.poll(()=>reads).toBe(failedRead?3:2);
  await expect(page.getByRole("article")).toHaveCount(0);
 }finally{release.resolve();stop.resolve();await context.close();await f.close();}
});
