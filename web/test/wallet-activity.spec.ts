import {receiveArkAddress,createWallet,connectWallet,unlockWallet} from "./helpers";
import {openDisclosure,navigate} from "../../scripts/live-browser";
import {uiCapture,uiReflow} from "./ui-review";
import {test,expect,type Browser} from "@playwright/test";
import {arkFixture} from "./ark-fixture";
import {boardingFixture} from "./boarding-fixture";
import {ArkAddress} from "@arkade-os/sdk";
import {observeWallet,runWalletJourney} from "../../scripts/live-lightning";
import {activityPage,type ActivityRequest,type WalletActivity as Entry,type WalletActivityPage} from "../src/wallet/activity";
import type {WalletState} from "../src/wallet/types";
import {POLICY,type Trade} from "../src/protocol";

const gate=()=>{let resolve!:()=>void;const promise=new Promise<void>(done=>{resolve=done;});return {promise,resolve};};
const pending=(count:number)=>Array.from({length:count},(_,i):Entry=>({id:`entry-${i}`,kind:"Ark transfer",direction:"out",
  amount:1000,status:"prepared",createdAt:1800000000000-i}));

for(const width of [1440,390])test(`ordinary receipts survive reload and open without wallet effects: ${width}`,async({browser})=>{
  test.setTimeout(90000);
  const f=await boardingFixture(),contexts=await Promise.all([browser.newContext({viewport:{width,height:width===390?844:900}}),browser.newContext({viewport:{width,height:width===390?844:900}})]);
  try{
    for(const context of contexts){await observeWallet(context);await context.route("https://**",route=>route.abort());}
    const [receiver,payer]=await Promise.all(contexts.map(context=>context.newPage()));
    for(const page of [receiver,payer]){await page.goto(f.url);await createWallet(page);await navigate(page,"Home");}
    await payer.getByRole("button",{name:"Receive",exact:true}).click();
    await f.fundVirtual(ArkAddress.decode(receiveArkAddress((await payer.locator("[data-receive-code]").textContent())!)).pkScript,42000);
    await payer.keyboard.press("Escape");await expect(payer.locator("[data-wallet-balance]")).toContainText("42,000");
    // A movement the wallet newly observes celebrates once, then retires; the
    // row below stays the durable statement of what happened.
    const splash=payer.getByRole("status").filter({hasText:"Payment received"});
    await expect(splash).toBeVisible({timeout:30000});
    await expect(splash).toContainText("+42,000");
    await expect(splash).toContainText("sats");
    await expect(splash).toContainText("Ark");
    await uiCapture(payer,"splash","received",true);
    if(width===390){
      await payer.locator(".splash-card").getByRole("button",{name:"View receipt"}).click();
      const receipt=payer.getByRole("dialog",{name:"Bitcoin received"});
      await expect(receipt.getByText("42,000 sats",{exact:true})).toBeVisible();
      await receipt.getByRole("button",{name:"Done"}).click();
      await expect(payer.locator("[data-wallet-balance]")).toBeVisible();
    }
    await expect(payer.locator(".splash-card")).toHaveCount(0,{timeout:15000});
    for(const amount of [10000,11000])await runWalletJourney(receiver,payer,{rail:"ark",amount},()=>{});
    for(const [role,page] of [["sender",payer],["recipient",receiver]] as const){
      await page.reload();await unlockWallet(page);await navigate(page,"Activity");
      await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
      await expect(page.getByText("Updating wallet activity…",{exact:true})).not.toBeVisible();
      const row=page.locator("[data-wallet-activity-id]").filter({hasText:"Ark transfer · 10,000 sats"});
      await expect(row).toHaveCount(1);
      await expect(row.locator(":scope > svg")).toHaveCSS("color",role==="sender"?"rgb(255, 179, 179)":"rgb(162, 217, 178)");
      await uiCapture(page,`activity/receipts/${role}`,"reopened",true);
    }
    // Inspection must work from the already loaded rows, including offline.
    // No refresh, reconciliation or new payment is requested by opening it.
    for(const [role,page] of [["sender",payer],["recipient",receiver]] as const){
      await page.evaluate(()=>{
        const original=Worker.prototype.postMessage,commands:string[]=[];
        (window as unknown as {receiptCommands:string[]}).receiptCommands=commands;
        Worker.prototype.postMessage=function(message,transfer){
          if(message.command?.method!=="networkChanged")commands.push(message.command?.method);
          Reflect.apply(original,this,[message,transfer]);
        };
      });
      const context=page.context();await context.setOffline(true);
      const row=page.locator("[data-wallet-activity-id]").filter({hasText:"Ark transfer · 10,000 sats"}),button=row.getByRole("button",{name:"View receipt",exact:true});
      await button.scrollIntoViewIfNeeded();const scroll=await page.evaluate(()=>scrollY);
      await button.click();
      const receipt=page.getByRole("dialog",{name:role==="sender"?"Bitcoin sent":"Bitcoin received",exact:true});
      await expect(receipt).toBeVisible();
      await expect(receipt.getByText("10,000 sats",{exact:true})).toBeVisible();
      await expect(receipt.getByText("Payment complete in Ark",{exact:true})).toBeVisible();
      await expect(receipt.getByText(role==="sender"?"Amount leaving your wallet":"Amount added to your wallet",{exact:true})).toBeVisible();
      await expect(receipt.getByRole("heading")).toBeFocused();
      await uiCapture(page,`activity/receipts/${role}`,"receipt",true);
      await receipt.getByText("Transaction details",{exact:true}).click();
      await expect(receipt.locator("code")).toHaveText(/^[0-9a-f]{64}$/);
      await uiCapture(page,`activity/receipts/${role}`,"transaction-details",true);
      await uiReflow(page,`activity/receipts/${role}`,"transaction-details");
      const viewport=page.viewportSize()!;
      await page.setViewportSize({width:720,height:450});
      await receipt.getByRole("button",{name:"Done",exact:true}).focus();
      await uiCapture(page,`activity/receipts/${role}`,"short-viewport-controls",true);
      await expect(receipt.getByRole("heading")).toBeInViewport({ratio:1});
      await expect(receipt.getByRole("button",{name:`Close ${role==="sender"?"Bitcoin sent":"Bitcoin received"}`,exact:true})).toBeInViewport({ratio:1});
      await expect(receipt.getByRole("button",{name:"Done",exact:true})).toBeInViewport({ratio:1});
      await page.setViewportSize(viewport);
      expect(await page.evaluate(()=>(window as unknown as {receiptCommands:string[]}).receiptCommands)).toEqual([]);
      await page.keyboard.press("Escape");await expect(receipt).not.toBeVisible();await expect(button).toBeFocused();
      expect(await page.evaluate(()=>scrollY)).toBe(scroll);
      await page.locator("[data-wallet-activity-id]").filter({hasText:"Ark transfer · 11,000 sats"}).getByRole("button",{name:"View receipt",exact:true}).click();
      await expect(page.getByRole("dialog").getByText("11,000 sats",{exact:true})).toBeVisible();
      await page.keyboard.press("Escape");
      expect(await page.evaluate(()=>(window as unknown as {receiptCommands:string[]}).receiptCommands)).toEqual([]);
      await context.setOffline(false);
    }
    expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
    console.info(JSON.stringify({fixture:"ordinary receipts after reload",width,roles:2,ordinarySubmissions:2,
      ordinaryFinalizations:2,receiptWorkerCommands:0,inspectionOffline:true,live:false}));
  }finally{await Promise.allSettled(contexts.map(context=>context.close()));await f.close();}
});

for(const width of [1440,390])test(`wallet payments isolate a marketplace outage: ${width}`,async({browser})=>{
  const context=await browser.newContext({viewport:{width,height:width===390?844:900}});
  let roots:ReturnType<Awaited<ReturnType<typeof arkFixture>>["holdRoots"]>|undefined;
  try{
    const page=await context.newPage();await page.goto("/");const phrase=await createWallet(page);
    const sdk=await arkFixture(context,phrase,0,false,{reopen:false});roots=sdk.holdRoots();
    sdk.serviceHook(async(request,phase)=>{if(request.operation==="snapshot"&&phase==="request"&&JSON.parse(request.payload).history){await sdk.fulfillService(request,503,{code:"unavailable",message:"The trade service is unavailable."});return false;}});
    await page.reload();await unlockWallet(page);await connectWallet(page);
    await roots.started;
    const before={...sdk.calls},tips=sdk.bitcoinKinds["maintenance tip"]??0;
    await navigate(page,"Activity");
    const retry=page.getByRole("button",{name:"Retry history",exact:true});
    await expect(retry).toBeVisible();
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    await expect(page.locator("[data-wallet-activity-id]")).toContainText("Ark transfer · 42,000 sats");
    await uiCapture(page,"activity/service-outage",`wallet-${width}`,true);
    await expect(retry).toBeHidden();
    await page.getByRole("tab",{name:"Trade history",exact:true}).click();
    await expect(retry).toBeVisible();
    await uiCapture(page,"activity/service-outage",`history-${width}`,true);
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    await expect(retry).toBeHidden();
    if(process.env.ARKET_UI_REVIEW)await uiReflow(page,"activity/service-outage",`wallet-${width}`);
    // The SDK retries its chain-tip lookup even with Activity closed.
    // No payment, address, root or transaction read may be added by the tabs.
    expect(sdk.calls.effects).toBe(0);
    expect(sdk.calls.bitcoin-before.bitcoin).toBe((sdk.bitcoinKinds["maintenance tip"]??0)-tips);
  }finally{roots?.release();await context.close();}
});
type ActivityFixtureWindow=Window&{
  inspectionCommands:string[];
  activityFixture:(request:ActivityRequest)=>Promise<{activity:WalletActivityPage}>;
  activityHint:()=>void;activityAccount:(account:string)=>void;
  activitySettled:(account:string)=>Promise<void>;
};
async function pagedWallet(browser:Browser,count:number,rows = pending(count)){
  const context=await browser.newContext(),page=await context.newPage(),requests:ActivityRequest[]=[];
  const fixture={rows,other:[] as Entry[],
    beforeRead:undefined as ((request:ActivityRequest)=>Promise<void>)|undefined};
  const otherAccount="bb".repeat(32);
  // Give this read-only selection check its own listing and current cursor.
  const offer:Trade={id:"45990000-0000-4000-8000-000000000001",revision:"1",state:"listed",maker_role:"seller",maker:"a".repeat(64),
    principal_sats:"100000",fiat_currency:"USD",fiat_minor:"10000",policy_id:POLICY,maker_bond_sats:"10000",
    taker_bond_sats:"10000",maker_fee_sats:"500",taker_fee_sats:"1000",fixture:true};
  await page.exposeBinding("activityFixture",async(_source,request:ActivityRequest)=>{
    requests.push(request);
    // Hold an actual old projection, not a response rebuilt after releasing a
    // gate. Only the display RPC is simulated; vault, SDK and app UI are real.
    const response=structuredClone(activityPage(request.account===otherAccount?fixture.other:fixture.rows,request.before,request.ids));
    await fixture.beforeRead?.(request);return {activity:response};
  });
  await page.addInitScript(()=>{
    const app=window as unknown as ActivityFixtureWindow,Native=Worker;
    app.inspectionCommands=[];
    let worker:Worker,last:WalletState;
    const pending=new Map<string,Set<Promise<void>>>();
    const emit=(state:WalletState)=>worker.dispatchEvent(new MessageEvent("message",{data:{state}}));
    window.Worker=class extends Native{
      constructor(url:string|URL,options?:WorkerOptions){
        super(url,options);worker=this;
        this.addEventListener("message",event=>{const next=event.data.state??event.data.result?.state;if(next)last=next;});
      }
      override postMessage(message:{id:string;command:{method:string}},transfer?:any){
        if(message.command.method!=="activity"){app.inspectionCommands.push(message.command.method);super.postMessage(message,transfer);return;}
        const account=(message.command as unknown as ActivityRequest).account,group=pending.get(account)??new Set<Promise<void>>();pending.set(account,group);
        const work=app.activityFixture(message.command as unknown as ActivityRequest).then(result=>this.dispatchEvent(new MessageEvent("message",{data:{id:message.id,result}})),
          ()=>this.dispatchEvent(new MessageEvent("message",{data:{id:message.id,error:"Fixture activity page unavailable."}})));
        const settled=work.then(()=>{});group.add(settled);void settled.finally(()=>group.delete(settled));
      }
    };
    app.activityHint=()=>emit({...last,activityRevision:(last.activityRevision??0)+1});
    app.activityAccount=account=>{worker.terminate();emit({...last,accountID:account,activityRevision:0});};
    app.activitySettled=async account=>{await Promise.all(pending.get(account)??[]);};
  });
  await page.goto("/");const phrase=await createWallet(page),sdk=await arkFixture(context,phrase,0),roots=sdk.holdRoots();
  sdk.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="snapshot"&&JSON.parse(request.payload).listed){await sdk.fulfillService(request,200,{trades:[offer],cursor:"0"});return false;}});
  await page.reload();await unlockWallet(page);
  await connectWallet(page);
  // Separate the already scheduled exit capture from receipt inspection. Its
  // raw-root read stays held throughout these read-only UI assertions.
  await roots.started;
  await navigate(page,"Market");
  await page.getByRole("article").first().click();
  const room=page.getByRole("complementary",{name:"Trade room",includeHidden:true}),selection=await room.locator(".empty-state").textContent();
  await navigate(page,"Activity");
  await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
  const activity=page.getByRole("region",{name:"Wallet activity"});
  await expect(activity.locator("[data-wallet-activity-id]")).toHaveCount(Math.min(50,count));
  await uiCapture(page,"activity/pagination","pending-first-page");
  const routine={...sdk.calls},routineKinds={...sdk.bitcoinKinds},roomNode=await room.elementHandle();
  await page.evaluate(()=>(window as unknown as ActivityFixtureWindow).inspectionCommands=[]);
  return {context,page,activity,fixture,requests,otherAccount,room,selection,
    row:(id:string)=>activity.locator(`[data-wallet-activity-id="${id}"]`),
    hint:()=>page.evaluate(()=>(window as unknown as ActivityFixtureWindow).activityHint()),
    complete(id:string){fixture.rows=fixture.rows.map(row=>row.id===id?{...row,status:"completed"}:row);},
    async unchanged(){
      // SDK address polls and tip lookup retries continue during long captures.
      // Attribute that existing maintenance work; history/inspection adds none.
      const polls=sdk.calls.boardingProbes-routine.boardingProbes+sdk.calls.feeCoinReads-routine.feeCoinReads;
      const tips=(sdk.bitcoinKinds["maintenance tip"]??0)-(routineKinds["maintenance tip"]??0);
      expect(sdk.calls.bitcoin-routine.bitcoin).toBe(polls+tips);expect(sdk.calls.effects).toBe(0);
      // Ordinary SDK maintenance can refresh outputs independently. Inspecting
      // these retained rows must request no wallet operation of its own.
      expect(await page.evaluate(()=>(window as unknown as ActivityFixtureWindow).inspectionCommands.filter(method=>method!=="networkChanged"))).toEqual([]);
      await expect(room).toBeHidden();
      expect(await roomNode!.evaluate(element=>element.isConnected)).toBe(true);
      await expect(room.locator(".empty-state")).toHaveText(selection!);},
    async close(){roots.release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();},
  };
}

test("wallet activity groups local dates and keeps the full receipt row operable",async({browser})=>{
  const rows=pending(4).map((row,i):Entry=>({...row,status:i===3?"cancelled":"completed",direction:i?"out":"in"}));
  rows[2]={...rows[2],kind:"Trade",tradeID:"trade-123456",direction:"in",amount:0,net:0,tradeStatus:"Funds returned"};
  const f=await pagedWallet(browser,rows.length,rows);
  try {
    const [today,yesterday]=await f.page.evaluate(()=>{
      const date=new Date();
      const current=date.setHours(12,0,0,0);
      return [current,date.setDate(date.getDate()-1)];
    });
    f.fixture.rows=rows.map((row,i)=>({...row,createdAt:[today,today-60000,yesterday,undefined][i]}));
    await f.hint();
    await expect(f.activity.getByRole("heading")).toHaveText(["Today","Yesterday","Date unavailable"]);
    await expect(f.row("entry-0").locator("time")).toHaveAttribute("datetime",new Date(today).toISOString());
    await expect(f.row("entry-0")).toHaveAttribute("data-sign","+");
    await expect(f.row("entry-1")).toHaveAttribute("data-sign","−");
    await expect(f.row("entry-2").locator(".payment-value")).toHaveText("No net change");
    await expect(f.row("entry-2")).toHaveAttribute("data-sign","");
    await expect(f.row("entry-3")).toHaveAttribute("data-sign","");
    await expect(f.row("entry-3").locator("time")).toHaveCount(0);
    for(const width of [320,390,1440]){
      await f.page.setViewportSize({width,height:760});
      const row=f.row("entry-0"),button=row.getByRole("button",{name:"View receipt",exact:true});
      const target=(await button.boundingBox())!,bounds=(await row.boundingBox())!;
      expect(target.width).toBeCloseTo(bounds.width,0);
      expect(target.height).toBeGreaterThanOrEqual(44);
      if(width===320)await row.locator(".payment-value").click();
      else await button.press("Enter");
      const dialog=f.page.getByRole("dialog",{name:"Bitcoin received"});
      await expect(dialog).toBeVisible();
      await f.page.keyboard.press("Escape");
      await expect(button).toBeFocused();
    }
    await f.unchanged();
  }finally{await f.close();}
});

test("a completion crossing the first page boundary updates in place without losing scroll or trade selection",async({browser})=>{
  const f=await pagedWallet(browser,51);try{
    const first=await f.row("entry-0").elementHandle();
    await f.page.evaluate(()=>window.scrollTo(0,700));
    const anchor=await f.row("entry-6").boundingBox();
    f.complete("entry-0");await f.hint();
    await expect(f.row("entry-0")).toHaveAttribute("data-status","completed");
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(51);
    expect(await first!.evaluate(node=>node.isConnected)).toBe(true);
    expect(Math.abs((await f.row("entry-6").boundingBox())!.y-anchor!.y)).toBeLessThan(2);
    await f.unchanged();
  }finally{await f.close();}
});

test("a new credit opens its own receipt and a second payment leaves that receipt alone",async({browser})=>{
  const rows=pending(2).map((row,i)=>({...row,direction:"in" as const,amount:i?900:12500}));
  const f=await pagedWallet(browser,rows.length,rows);
  try{
    await f.page.emulateMedia({reducedMotion:"reduce"});
    const card=f.page.locator(".splash-card");
    await expect(card).toHaveCount(0);
    f.complete("entry-0");await f.hint();
    await expect(card).toContainText("+12,500");
    expect(await card.evaluate(node=>node.getAnimations({subtree:true}).length)).toBe(0);
    await card.getByRole("button",{name:"View receipt"}).press("Enter");
    const receipt=f.page.getByRole("dialog",{name:"Bitcoin received"});
    await expect(receipt.getByText("12,500 sats",{exact:true})).toBeVisible();
    f.complete("entry-1");await f.hint();
    await expect(f.row("entry-1")).toHaveAttribute("data-status","completed");
    await expect(receipt.getByText("12,500 sats",{exact:true})).toBeVisible();
    await receipt.getByRole("button",{name:"Done"}).click();
    await expect(card).toHaveCount(0);
    await f.unchanged();
  }finally{await f.close();}
});

test("an open receipt follows its row without stealing focus and closes with its account",async({browser})=>{
  const f=await pagedWallet(browser,2);try{
    f.fixture.rows=f.fixture.rows.map(row=>({...row,status:"observed",txid:"ab".repeat(32)}));await f.hint();
    await expect(f.row("entry-0")).toHaveAttribute("data-status","observed");
    await f.row("entry-0").getByRole("button",{name:"View receipt",exact:true}).click();
    const receipt=f.page.getByRole("dialog",{name:"Bitcoin sent",exact:true}),done=receipt.getByRole("button",{name:"Done",exact:true});
    await done.focus();
    const reads=f.requests.length;
    f.fixture.rows=f.fixture.rows.map(row=>row.id==="entry-0"?{...row,status:"completed",fee:0}:row);await f.hint();
    await expect(receipt.getByText("Completed",{exact:true})).toBeVisible();
    await expect(receipt.getByText("0 sats",{exact:true})).toBeVisible();
    await expect(done).toBeFocused();expect(f.requests.length).toBe(reads+1);
    await f.unchanged();
    await f.page.evaluate(account=>(window as unknown as ActivityFixtureWindow).activityAccount(account),f.otherAccount);
    await expect(receipt).not.toBeVisible();
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(0);
  }finally{await f.close();}
});

test("renewal and cancellation receipts do not describe a new outgoing payment",async({browser})=>{
  const f=await pagedWallet(browser,1);try{
    const cases=[
      {kind:"Ark renewal",status:"observed",direction:"out",title:"Wallet renewal",label:"Renewed amount"},
      {kind:"Ark transfer",status:"cancelled",direction:"out",title:"Wallet operation",label:"Planned amount"},
      {kind:"Bitcoin withdrawal",status:"confirmed",direction:"out",title:"Bitcoin withdrawal",label:"Amount leaving your wallet"},
      {kind:"Bitcoin boarding",status:"observed",direction:"in",title:"Bitcoin received",label:"Amount added to your wallet"},
    ] as const;
    for(const value of cases){
      const {kind,status,direction}=value;
      f.fixture.rows=[{id:"entry-0",amount:1000,txid:"ab".repeat(32),kind,status,direction}];await f.hint();
      await expect(f.row("entry-0")).toHaveAttribute("data-status",value.status);
      if(kind==="Ark renewal")await expect(f.row("entry-0").locator(".status-label")).toHaveText("Renewal");
      await f.row("entry-0").getByRole("button",{name:"View receipt",exact:true}).click();
      const receipt=f.page.getByRole("dialog",{name:value.title,exact:true});
      await expect(receipt.getByText(value.label,{exact:true})).toBeVisible();
      if(value.status==="cancelled")await expect(receipt.getByRole("status")).toHaveText("Cancelled");
      await uiCapture(f.page,"activity/receipts/operations",`${value.kind}-${value.status}`);
      await f.page.keyboard.press("Escape");
    }
    await f.unchanged();
  }finally{await f.close();}
});

test("opening older payments stays quiet and inspecting a receipt leaves its neighbours alone",async({browser})=>{
  const rows=pending(51).map(row=>({...row,status:"observed" as const}));
  const f=await pagedWallet(browser,rows.length,rows);
  try{
    await f.activity.getByRole("button",{name:"More wallet activity",exact:true}).click();
    await expect(f.row("entry-50")).toBeVisible();
    await expect(f.activity).toHaveAttribute("aria-busy","false");
    await f.page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
    const flashes=await f.page.locator(".splash-card").count();
    if(flashes)await f.page.keyboard.press("Escape");

    // Count only the other fifty fixture timestamps. Receipt metadata and the
    // selected row legitimately format the selected payment's date.
    await f.page.evaluate(timestamps=>{
      const neighbours=new Set(timestamps),format=Date.prototype.toLocaleString;
      const stats={count:0};Object.assign(window,{neighbourFormats:stats});
      Date.prototype.toLocaleString=function(...args:Parameters<typeof format>){
        if(neighbours.has(this.getTime()))stats.count++;
        return format.apply(this,args);
      };
    },rows.slice(1).map(row=>row.createdAt!));
    const reads=f.requests.length;
    await f.row("entry-0").getByRole("button",{name:"View receipt"}).click();
    const receipt=f.page.getByRole("dialog",{name:"Bitcoin sent"});
    await expect(receipt).toBeVisible();
    await receipt.getByRole("button",{name:"Done"}).click();
    await expect(receipt).toHaveCount(0);
    const formats=await f.page.evaluate(()=>(window as unknown as Window&{neighbourFormats:{count:number}}).neighbourFormats.count);
    console.info(JSON.stringify({historyRows:rows.length,oldPaymentFlashes:flashes,neighbourDateFormats:formats,receiptReads:f.requests.length-reads}));
    expect({flashes,formats,reads:f.requests.length-reads}).toEqual({flashes:0,formats:0,reads:0});
    // A real transition on an existing pending row still gets feedback.
    f.fixture.rows.push({...rows[0],id:"fresh-payment",status:"prepared",createdAt:rows[0].createdAt!+1});
    await f.hint();await expect(f.row("fresh-payment")).toHaveAttribute("data-status","prepared");
    f.complete("fresh-payment");await f.hint();
    await expect(f.page.locator(".splash-card")).toContainText("Payment sent");
    await f.unchanged();
  }finally{await f.close();}
});

test("head refresh updates an entry loaded through More and preserves all loaded pages",async({browser})=>{
  const f=await pagedWallet(browser,75);try{
    await f.activity.getByRole("button",{name:"More wallet activity",exact:true}).click();
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(75);
    const node=await f.row("entry-60").elementHandle();
    f.complete("entry-60");await f.hint();
    await expect(f.row("entry-60")).toHaveAttribute("data-status","completed");
    expect(f.requests.at(-1)!.ids).toHaveLength(75);
    await f.activity.getByRole("button",{name:"Refresh wallet activity",exact:true}).click();
    await expect(f.activity.getByText("Updating wallet activity…",{exact:true})).not.toBeVisible();
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(75);
    expect(await node!.evaluate(node=>node.isConnected)).toBe(true);await f.unchanged();
  }finally{await f.close();}
});

test("refresh feedback preserves the restored Activity scroll while its response is held",async({browser})=>{
  const f=await pagedWallet(browser,75),held=gate(),release=gate();try{
    await f.activity.getByRole("button",{name:"More wallet activity",exact:true}).click();
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(75);
    await expect(f.activity.getByText("Updating wallet activity…",{exact:true})).not.toBeVisible();
    await f.page.evaluate(()=>window.scrollTo(0,700));const scroll=await f.page.evaluate(()=>window.scrollY);
    await f.page.getByRole("navigation").getByRole("button",{name:"Home",exact:true}).click();
    f.fixture.beforeRead=async()=>{held.resolve();await release.promise;};
    await f.page.getByRole("navigation").getByRole("button",{name:"Activity",exact:true}).click();await f.hint();await held.promise;
    await expect(f.activity.getByText("Updating wallet activity…",{exact:true})).toBeVisible();
    // Let the browser perform scroll anchoring for the inserted progress line.
    // The response remains held, so this asserts the actual transient layout.
    await f.page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    expect(await f.page.evaluate(()=>window.scrollY)).toBe(scroll);
    release.resolve();await expect(f.activity.getByText("Updating wallet activity…",{exact:true})).not.toBeVisible();
    await f.page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    expect(await f.page.evaluate(()=>window.scrollY)).toBe(scroll);
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(75);await f.unchanged();
  }finally{release.resolve();await f.close();}
});

test("concurrent hints during a stale More response reconcile its newly displayed IDs once",async({browser})=>{
  const f=await pagedWallet(browser,100),held=gate(),release=gate();try{
    let stopped=false;f.fixture.beforeRead=async request=>{if(request.before&&!stopped){stopped=true;held.resolve();await release.promise;}};
    const before=f.requests.length;
    await f.activity.getByRole("button",{name:"More wallet activity",exact:true}).click();await held.promise;
    f.complete("entry-3");f.complete("entry-60");f.fixture.rows=[{...pending(1)[0],id:"new-entry",createdAt:1900000000000},...f.fixture.rows];
    await f.hint();await f.hint();await f.hint();release.resolve();
    await expect(f.row("entry-3")).toHaveAttribute("data-status","completed");await expect(f.row("entry-60")).toHaveAttribute("data-status","completed");
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(101);
    expect(f.requests.length-before).toBe(2);expect(f.requests.at(-1)!.ids).toHaveLength(100);
    const ids=await f.activity.locator("[data-wallet-activity-id]").evaluateAll(rows=>rows.map(row=>row.getAttribute("data-wallet-activity-id")));
    expect(new Set(ids).size).toBe(101);await f.unchanged();
  }finally{release.resolve();await f.close();}
});

test("a failed More cursor survives a concurrent head update and retries without duplicates",async({browser})=>{
  const f=await pagedWallet(browser,75);try{
    let failed=false;f.fixture.beforeRead=async request=>{if(request.before&&!failed){failed=true;throw new Error("page unavailable");}};
    await f.activity.getByRole("button",{name:"More wallet activity",exact:true}).click();
    await expect(f.activity.getByRole("button",{name:"Retry wallet activity",exact:true})).toBeVisible();
    const cursor=f.requests.at(-1)!.before;
    f.complete("entry-0");await f.hint();await expect(f.row("entry-0")).toHaveAttribute("data-status","completed");
    await f.activity.getByRole("button",{name:"Retry wallet activity",exact:true}).click();
    await expect(f.activity.locator("[data-wallet-activity-id]")).toHaveCount(75);
    expect(f.requests.at(-1)!.before).toBe(cursor);await expect(f.activity.getByRole("button",{name:"More wallet activity",exact:true})).toHaveCount(0);
    await f.unchanged();
  }finally{await f.close();}
});

for(const reject of [false,true])test(`account changes ignore the old More ${reject?"failure":"response"} and load independently`,async({browser})=>{
  const f=await pagedWallet(browser,75),held=gate(),release=gate(),newHeld=gate(),newRelease=gate();try{
    const oldAccount=f.requests[0].account;
    f.fixture.beforeRead=async request=>{
      if(request.account===f.otherAccount){newHeld.resolve();await newRelease.promise;}
      else if(request.before){held.resolve();await release.promise;if(reject)throw new Error("old page failed");}
    };
    await f.activity.getByRole("button",{name:"More wallet activity",exact:true}).click();await held.promise;
    f.fixture.other=pending(2).map(row=>({...row,id:`other-${row.id}`,status:"completed"}));
    await f.page.evaluate(account=>(window as unknown as ActivityFixtureWindow).activityAccount(account),f.otherAccount);
    await newHeld.promise;
    expect(f.requests.at(-1)!.account).toBe(f.otherAccount);expect(f.requests.at(-1)!.ids).toEqual([]);
    release.resolve();
    await f.page.evaluate(account=>(window as unknown as ActivityFixtureWindow).activitySettled(account),oldAccount);
    await f.page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())));
    await expect(f.activity.getByText("Updating wallet activity…",{exact:true})).toBeVisible();
    await expect(f.activity.getByRole("button",{name:"Refresh wallet activity",exact:true})).toBeDisabled();
    newRelease.resolve();
    await expect(f.activity.getByText("Updating wallet activity…",{exact:true})).not.toBeVisible();
    await expect(f.activity.locator('[data-wallet-activity-id^="other-"]')).toHaveCount(2);
    await expect(f.activity.getByRole("button",{name:"Retry wallet activity",exact:true})).toHaveCount(0);
  }finally{release.resolve();newRelease.resolve();await f.close();}
});

test("Activity retains 75 transfers and forms while SDK maintenance and fresh inputs progress",async({browser})=>{
  const context=await browser.newContext();let roots:ReturnType<Awaited<ReturnType<typeof arkFixture>>["holdRoots"]>|undefined,
    maintenance:ReturnType<Awaited<ReturnType<typeof arkFixture>>["holdVtxos"]>|undefined;try{
    const page=await context.newPage();await page.goto("/");const phrase=await createWallet(page);
    const f=await arkFixture(context,phrase,0);for(let i=0;i<74;i++)f.addCoin(1000+i);
    roots=f.holdRoots();
    await connectWallet(page);
    await test.step("Wait for background root capture",()=>roots!.started,{timeout:10000});
    // Home keeps the history owner (an observed payment still celebrates there)
    // but prints no rows; the Activity page owns the list.
    await expect(page.getByRole("region",{name:"Wallet activity"})).toHaveCount(0);
    await expect(page.locator("[data-wallet-activity-id]")).toHaveCount(0);
    const bitcoinBefore={...f.bitcoinKinds};
    await navigate(page,"Settings");
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByLabel("Backup service address 1",{exact:true}).fill("ws://127.0.0.1:12345");
    await navigate(page,"Activity");
    const filters=page.getByRole("tablist",{name:"Activity view"}),filterTop=(await filters.boundingBox())!.y;
    const started=performance.now();await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const activity=page.getByRole("region",{name:"Wallet activity"});
    await expect(activity.locator("[data-wallet-activity-id]")).toHaveCount(50);
    expect(Math.abs((await filters.boundingBox())!.y-filterTop)).toBeLessThan(1);
    const firstPageMs=performance.now()-started;
    const head=await activity.locator("[data-wallet-activity-id]").first().elementHandle();
    // Trigger a real SDK input sync instead of racing the first periodic poll.
    // Hold the response until pagination has rendered the original 75 rows.
    maintenance=f.holdVtxos();
    const incoming=f.addCoin(3210);
    await test.step("Wait for SDK input sync",async()=>{
      await f.hint(incoming);
      await maintenance!.started;
    },{timeout:10000});
    const reads=f.calls.vtxos;
    const secondStarted=performance.now();
    await activity.getByRole("button",{name:"More wallet activity",exact:true}).click();
    await expect(activity.locator("[data-wallet-activity-id]")).toHaveCount(75);
    const secondPageMs=performance.now()-secondStarted;
    for(const kind of Object.keys(f.bitcoinKinds).filter(kind=>kind!=="maintenance tip"))
      expect(f.bitcoinKinds[kind],kind).toBe(bitcoinBefore[kind]);
    expect(f.calls.effects).toBe(0);
    expect(await head!.evaluate(node=>node.isConnected)).toBe(true);
    maintenance.release();
    await expect(activity.locator("[data-wallet-activity-id]")).toHaveCount(76);
    await expect(activity.locator(`[data-wallet-activity-id^="${incoming.outpoint.txid}"]`)).toHaveCount(1);
    await activity.getByRole("button",{name:"Refresh wallet activity",exact:true}).click();
    await expect(activity.getByText("Updating wallet activity…",{exact:true})).not.toBeVisible();
    expect(await head!.evaluate(node=>node.isConnected)).toBe(true);
    await page.evaluate(()=>window.scrollTo(0,700));const scroll=await page.evaluate(()=>window.scrollY);
    await navigate(page,"Home");
    await expect(page.getByLabel("Backup service address 1",{exact:true})).toHaveValue("ws://127.0.0.1:12345");
    await navigate(page,"Activity");
    expect(await page.evaluate(()=>window.scrollY)).toBe(scroll);
    await page.evaluate(()=>window.scrollTo(0,0));
    await page.screenshot({path:".local/wallet-activity-desktop.png"});
    await page.setViewportSize({width:390,height:844});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    await page.screenshot({path:".local/wallet-activity-mobile.png"});
    for(const kind of Object.keys(f.bitcoinKinds).filter(kind=>kind!=="maintenance tip"))
      expect(f.bitcoinKinds[kind],kind).toBe(bitcoinBefore[kind]);
    expect(f.calls.effects).toBe(0);
    console.info(JSON.stringify({fixture:"everyday wallet activity with active SDK maintenance",rows:76,pages:[50,25],freshInputs:1,firstPageMs,secondPageMs,
      walletWideArkReads:f.calls.vtxos-reads,readScope:"includes maintenance and fresh-input sync; pagination measured in history fixture",
      maintenanceTipReads:(f.bitcoinKinds["maintenance tip"]??0)-(bitcoinBefore["maintenance tip"]??0),otherBitcoinReads:0,financialEffects:0,liveNetwork:false}));
  }finally{maintenance?.release();roots?.release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();}
});
