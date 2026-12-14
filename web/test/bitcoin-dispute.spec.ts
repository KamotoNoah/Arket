import {loginFixtureAdmin} from "./amber-fixture";
import {test,expect} from "@playwright/test";
import {bitcoinDisputeFixture} from "./bitcoin-dispute-fixture";
import {boardingFixture} from "./boarding-fixture";
import {startExitVerifier,restoreWallet,unlockWallet,openSavedTrade} from "./helpers";
import {uiCapture,uiReflow} from "./ui-review";

test.beforeAll(startExitVerifier);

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
  await receiver.evaluate(async member=>{
   // Open the app's current store version; a downgrade open cannot run after
   // unlock already created it, and the stores/indices above are current.
   const request=indexedDB.open("arket.v3.mutinynet:arket-local-v1.market-operations");
   const db=await new Promise<IDBDatabase>((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
   try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction("members","readwrite");tx.objectStore("members").put(member);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});}finally{db.close();}
  },f.sellerMember);
  await receiver.reload();await unlockWallet(receiver);await openSavedTrade(receiver,f.trade.id);
  await receiver.getByRole("button",{name:"Review unilateral exit",exact:true}).click({timeout:30000});
  const dispute=receiver.getByRole("region",{name:"Dispute",exact:true});
  await expect(dispute.getByText(waiting,{exact:true})).toBeVisible({timeout:30000});
  await expect(dispute.locator('input[type="file"], a[download]')).toHaveCount(0);
  await expect(dispute).not.toContainText(/package|payout file|download signed|relay deliver/i);
  await expect(dispute.getByRole("button",{name:/review fees|resume fee review/i})).toHaveCount(0);
  await expect(receiver.getByRole("button",{name:"Continue saved action",exact:true})).toHaveCount(0);
  await expect(receiver.getByText("Loading the signed conversation…",{exact:true})).toHaveCount(0);
  expect(chatReads).toBe(0);
  await receiver.getByText(waiting,{exact:true}).scrollIntoViewIfNeeded();
  await uiCapture(receiver,`bitcoin-dispute/${width}`,"recipient-status",true);
  await uiReflow(receiver,`bitcoin-dispute/${width}`,"recipient");
  expect(network.calls.submitArk).toBe(0);expect(network.calls.finalizeArk).toBe(0);expect(network.calls.register).toBe(0);expect(network.calls.bitcoinBroadcast).toBe(0);expect(errors).toEqual([]);
 }finally{await admin.close();await recipient.close();await network.close();f.close();}
});
