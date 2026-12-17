import {loginFixtureAdmin} from "./amber-fixture";
import {test,expect,type Page} from "@playwright/test";
import {writeFile,rm} from "node:fs/promises";
import {APP_STORAGE} from "../src/deployment";
import {relayFixture} from "./relay-fixture";
import {bitcoinDisputeFixture} from "./bitcoin-dispute-fixture";
import {boardingFixture} from "./boarding-fixture";
import {startExitVerifier,workerFaultScript,restoreWallet,unlockWallet} from "./helpers";
import {navigate,openSavedTrade} from "../../scripts/live-browser";
import {uiCapture,uiReflow} from "./ui-review";

test.beforeAll(startExitVerifier);

const seedMember = (page: Page, member: unknown) => page.evaluate(async ({dbName,member}) => {
  const request = indexedDB.open(dbName);
  const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
  try { await new Promise<void>((resolve, reject) => { const tx = db.transaction("members", "readwrite"); tx.objectStore("members").put(member); tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error); }); } finally { db.close(); }
}, {dbName:APP_STORAGE+".market-operations",member});

for(const width of [1440,390])test(`unilateral exit status for the coordinator and the other trader at ${width}px`,async({browser})=>{
 test.setTimeout(90000);
 const network=await boardingFixture(),config=await network.configuration(),
  f=await bitcoinDisputeFixture("buyer","buyer",undefined,0,network.arbiterKey.slice(),100000,false,
   {operator:network.info.signerPubkey.slice(2),feeAddress:config.feeAddress,checkpointScript:network.info.checkpointTapscript});
 const admin=await browser.newContext({viewport:{width,height:width===390?844:900},reducedMotion:"reduce"}),recipient=await browser.newContext({viewport:{width,height:width===390?844:900},reducedMotion:"reduce"});
 const page=await admin.newPage(),receiver=await recipient.newPage(),errors:string[]=[];let chatReads=0;
 network.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="chat"&&JSON.parse(request.payload).id===f.trade.id)chatReads++;});
 page.on("pageerror",error=>errors.push(error.name));receiver.on("pageerror",error=>errors.push(error.name));
 const waiting="The buyer chose a unilateral exit. Waiting for the buyer to approve the fees.";
 try{
  f.data.bitcoinRecoveryRuling=f.data.ruling!.command.command_id;
  f.trade.details=JSON.stringify(f.data);
  f.trade.state="adjudicating";await network.installTrade(f.trade);
  await page.goto(network.url+"/#admin");
  await expect(page.getByRole("button",{name:"Sign in with Amber",exact:true})).toBeVisible({timeout:30000});
  await loginFixtureAdmin(page,network.arbiterKey);
  await page.getByLabel("Trade ID",{exact:true}).fill(f.trade.id);await page.getByRole("button",{name:"Review submissions",exact:true}).click();
  const submissions=page.getByRole("region",{name:"Dispute submissions",exact:true});
  await expect(submissions.getByText(waiting,{exact:true})).toBeVisible({timeout:30000});
  await expect(submissions.locator('input[type="file"], a[download]')).toHaveCount(0);
  await expect(submissions).not.toContainText(/package|payout file|download signed|relay deliver/i);
  await uiCapture(page,`bitcoin-dispute/${width}`,"coordinator-status",true);
  await uiReflow(page,`bitcoin-dispute/${width}`,"coordinator");
  // The other trader can see who acts next without any manual recovery.
  await receiver.goto(network.url);await restoreWallet(receiver,f.phrases.seller);
  await seedMember(receiver,f.sellerMember);
  await receiver.reload();await unlockWallet(receiver);await openSavedTrade(receiver,f.trade.id);
  await receiver.getByRole("button",{name:"Review unilateral exit",exact:true}).click({timeout:30000});
  const dispute=receiver.getByRole("region",{name:"Dispute",exact:true});
  await expect(dispute.getByText(waiting,{exact:true})).toBeVisible({timeout:30000});
  await expect(dispute.locator('input[type="file"], a[download]')).toHaveCount(0);
  await expect(dispute).not.toContainText(/package|payout file|download signed|relay deliver/i);
  await expect(dispute.getByRole("button",{name:/review fees|resume fee review/i})).toHaveCount(0);
  await expect(receiver.getByRole("button",{name:"Continue saved action",exact:true})).toHaveCount(0);
  await expect(receiver.getByText("Loading chat…",{exact:true})).toHaveCount(0);
  expect(chatReads).toBe(0);
  await receiver.getByText(waiting,{exact:true}).scrollIntoViewIfNeeded();
  await uiCapture(receiver,`bitcoin-dispute/${width}`,"recipient-status",true);
  await uiReflow(receiver,`bitcoin-dispute/${width}`,"recipient");
  expect(network.calls.submitArk).toBe(0);expect(network.calls.finalizeArk).toBe(0);expect(network.calls.register).toBe(0);expect(network.calls.bitcoinBroadcast).toBe(0);expect(errors).toEqual([]);
 }finally{await admin.close();await recipient.close();await network.close();f.close();}
});

test("an interrupted context write retries without a new market read or a financial effect", async ({browser})=>{
  test.setTimeout(300000);
  const a = await relayFixture(), b = await relayFixture();
  const network = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const config = await network.configuration();
  const f = await bitcoinDisputeFixture("buyer", "buyer", undefined, 0, network.arbiterKey.slice(), 100000, false,
    { operator: network.info.signerPubkey.slice(2), feeAddress: config.feeAddress, checkpointScript: network.info.checkpointTapscript });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const errors: string[] = [];
  let marketReads=0,readsAtAbort:number|undefined;
  const faultFile=network.webFile("worker-context-interruption.js");
  network.serviceHook(async(request,phase)=>{if(phase==="request"&&["trade","snapshot","listing"].includes(request.operation))marketReads++;});
  try {
    await context.exposeBinding("contextWriteAborted",()=>{readsAtAbort=marketReads;});
    await context.addInitScript(()=>{
      const NativeWorker=Worker;
      window.Worker=class extends NativeWorker{constructor(...args:ConstructorParameters<typeof Worker>){
        const script=new URL("/worker-context-interruption.js",location.origin);
        script.searchParams.set("entry",new URL(String(args[0]),location.href).href);
        super(script,args[1]);this.addEventListener("message",event=>{
          if(event.data?.contextWriteAborted)void (window as unknown as {contextWriteAborted:()=>Promise<void>}).contextWriteAborted();
        });
      }};
    });
    const fault=`{
 const put=IDBObjectStore.prototype.put;let aborted=false;
 IDBObjectStore.prototype.put=function(...args){
  const request=put.apply(this,args);
  if(!aborted&&this.name==="records"&&args[0]?.entity?.startsWith("trade-context:")){
   aborted=true;this.transaction.abort();self.postMessage({contextWriteAborted:true});
  }
  return request;
 };
}\n`;
    await writeFile(faultFile,workerFaultScript(fault));
    const page = await context.newPage();
    page.on("pageerror", error => errors.push(error.name));
    f.trade.state = "adjudicating";
    const ruled=JSON.parse(f.trade.details!);
    f.trade.details=JSON.stringify({...ruled,bitcoinRecoveryRuling:ruled.ruling.command.command_id});
    await network.installTrade(f.trade, { fundOutputs: false });
    const stopReads=network.serviceHook(async(request,phase)=>{if(phase==="request"&&["trade","snapshot","listing"].includes(request.operation)){await network.fulfillService(request,503,{code:"unavailable",message:"Fixture context unavailable."});return false;}});
    await page.goto(network.url);
    await restoreWallet(page, f.phrases.seller, true);
    await seedMember(page, f.sellerMember);
    await page.reload();
    await unlockWallet(page);
    await navigate(page, "Home");
    expect(a.reads.filter(filter => (filter as { kinds?: number[] }).kinds?.[0] === 1059)).toHaveLength(0);
    stopReads();
    await navigate(page, "Market");
    await expect.poll(()=>page.evaluate(async ({dbName,entity})=>{
      const open=indexedDB.open(dbName);
      const db=await new Promise<IDBDatabase>((resolve,reject)=>{
        open.onsuccess=()=>resolve(open.result);
        open.onerror=()=>reject(open.error);
      });
      try {
        const read=db.transaction("records").objectStore("records").getKey(entity);
        return await new Promise<boolean>((resolve,reject)=>{
          read.onsuccess=()=>resolve(read.result===entity);
          read.onerror=()=>reject(read.error);
        });
      } finally { db.close(); }
    },{dbName:`${APP_STORAGE}.recovery:${f.seller.accountID}`,entity:`trade-context:${f.trade.id}`}),{timeout:30000}).toBe(true);
    expect(readsAtAbort).toBeDefined();
    expect(marketReads).toBe(readsAtAbort);
    expect(network.calls.submitArk+network.calls.finalizeArk).toBe(0);
    for(const relay of [a,b])expect(relay.reads.filter(filter=>filter.kinds?.includes(1059))).toHaveLength(0);
    expect(network.calls.bitcoinBroadcast).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await rm(faultFile,{force:true});
    await context.close(); f.close(); await network.close(); await a.close(); await b.close();
  }
});
