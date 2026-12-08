import {loginFixtureAdmin} from "./amber-fixture";
import {test,expect} from "@playwright/test";
import {readFile} from "node:fs/promises";
import {bitcoinDisputeFixture} from "./bitcoin-dispute-fixture";
import {boardingFixture} from "./boarding-fixture";
import {openBitcoinDispute} from "../src/wallet/bitcoin-dispute";
import {restoreWallet,unlockWallet,openSavedTrade,openDisclosure} from "./helpers";
import {uiCapture,uiReflow} from "./ui-review";

await import(new URL("../public/wasm_exec.js",import.meta.url).href);
const runtime=globalThis as typeof globalThis & {Go:new()=>{importObject:WebAssembly.Imports;run(instance:WebAssembly.Instance):Promise<void>}};
const go=new runtime.Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);

for(const width of [1440,390])test(`current Bitcoin award inspection, encrypted delivery and recipient retention at ${width}px`,async({browser})=>{
 test.setTimeout(90000);
 const network=await boardingFixture(),config=await network.configuration(),
  f=await bitcoinDisputeFixture("buyer","buyer",undefined,0,network.arbiterKey.slice(),100000,false,
   {operator:network.info.signerPubkey.slice(2),feeAddress:config.feeAddress,checkpointScript:network.info.checkpointTapscript});
 const admin=await browser.newContext({viewport:{width,height:width===390?844:900},reducedMotion:"reduce"}),recipient=await browser.newContext({viewport:{width,height:width===390?844:900},reducedMotion:"reduce"});
 const page=await admin.newPage(),receiver=await recipient.newPage(),errors:string[]=[],requests:string[]=[];let chatReads=0;
 network.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="chat"&&JSON.parse(request.payload).id===f.trade.id)chatReads++;});
 let confirmed=false,hold=false,release!:()=>void,entered!:()=>void;
 const gate=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 page.on("pageerror",error=>errors.push(error.name));receiver.on("pageerror",error=>errors.push(error.name));
 await admin.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
  const request=route.request(),path=new URL(request.url()).pathname;requests.push(`${request.method()}:${path.split("/").at(-1)}`);
  expect(request.method()).toBe("GET");
  if(hold){entered();await gate;}
  if(path.endsWith("/status"))return route.fulfill({json:{confirmed,...confirmed?{block_height:100,block_time:10000,block_hash:"03".repeat(32)}:{}}});
  if(path.endsWith("/hex"))return route.fulfill({body:path.includes(f.parent.id)?f.value.parent:f.value.child});
  if(path.endsWith("/outspends"))return route.fulfill({json:f.data.locks.some(lock=>path.includes(lock.txid))?Array.from({length:3},()=>({spent:true,txid:f.parent.id})):
   path.includes(f.coin.id)?[{spent:true,txid:f.child.id}]:Array.from({length:4},(_,i)=>({spent:i===3,txid:i===3?f.child.id:undefined}))});
  return route.abort();
 });
 try{
  // Inspect an existing package after the coordinator opened this exact ruling.
  f.data.bitcoinRecoveryRuling=f.data.ruling!.command.command_id;
  f.trade.details=JSON.stringify(f.data);
  f.trade.state="adjudicating";await network.installTrade(f.trade);
  await page.goto(network.url+"/#admin");
  await loginFixtureAdmin(page,network.arbiterKey);
  await page.getByLabel("Trade ID",{exact:true}).fill(f.trade.id);await page.getByRole("button",{name:"Review submissions",exact:true}).click();
  await openDisclosure(page,"Bitcoin dispute package");
  const upload=page.getByLabel("Signed Bitcoin dispute package",{exact:true});
  await upload.scrollIntoViewIfNeeded();
  await upload.setInputFiles({name:"invalid.json",mimeType:"application/json",buffer:Buffer.from("{}")});
  await expect(page.getByText(/This package could not be verified against the exact ruling/)).toBeVisible();
  await uiCapture(page,`bitcoin-dispute/${width}`,"invalid-package",true);
  await upload.setInputFiles({name:"payout.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(f.value))});
  await expect(page.getByText("The signatures and amounts match the ruling. Bitcoin payment is not confirmed.",{exact:true})).toBeVisible();
  expect(requests).toHaveLength(0);
  await uiCapture(page,`bitcoin-dispute/${width}`,"verified-package",true);
  await page.getByRole("button",{name:"Check Bitcoin",exact:true}).click();
  await expect(page.getByRole("button",{name:"Check Bitcoin",exact:true})).toBeEnabled();
  await expect(page.getByText("The signatures and amounts match the ruling. Bitcoin payment is not confirmed.",{exact:true})).toBeVisible();
  confirmed=true;await page.getByRole("button",{name:"Check Bitcoin",exact:true}).click();
  await expect(page.getByText("Bitcoin confirms this payout and its network fee.",{exact:true})).toBeVisible();
  const download=page.waitForEvent("download");await page.getByRole("button",{name:"Download seller package",exact:true}).click();
  const file=await download,content=await readFile((await file.path())!),delivery=JSON.parse(content.toString());
  expect((await openBitcoinDispute(f.trade,delivery,f.seller)).value).toEqual(f.value);
  await uiCapture(page,`bitcoin-dispute/${width}`,"observed-package",true);
  await uiReflow(page,`bitcoin-dispute/${width}`,"inspection");
  hold=true;await page.getByRole("button",{name:"Check Bitcoin",exact:true}).click();await waiting;
  await upload.setInputFiles({name:"invalid.json",mimeType:"application/json",buffer:Buffer.from("{}")});
  await expect(page.getByText(/This package could not be verified against the exact ruling/)).toBeVisible();
  hold=false;release();
  await expect(page.getByRole("button",{name:"Download seller package",exact:true})).toHaveCount(0);
  // Empty browser profile, new worker/signer, then restored public membership.
  // Import is read-only and remains usable while account admission is pending.
  await receiver.goto(network.url);await restoreWallet(receiver,f.phrases.seller);
  await receiver.evaluate(async member=>{
   // Open the app's current store version; a downgrade open cannot run after
   // unlock already created it, and the stores/indices above are current.
   const request=indexedDB.open("arket.v2.market-operations:mutinynet:arket-local-v1");
   const db=await new Promise<IDBDatabase>((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
   try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction("members","readwrite");tx.objectStore("members").put(member);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});}finally{db.close();}
  },f.sellerMember);
  await receiver.reload();await unlockWallet(receiver);await openSavedTrade(receiver,f.trade.id);
  await receiver.getByRole("button",{name:"Review onchain payout",exact:true}).click();
  await openDisclosure(receiver,"Bitcoin recovery package");
  await receiver.getByLabel("Encrypted Bitcoin dispute package",{exact:true}).setInputFiles({name:"delivery.json",mimeType:"application/json",buffer:content});
  await expect(receiver.getByText("Your wallet verified and saved the recovery file.",{exact:true})).toBeVisible();
  await expect(receiver.getByRole("button",{name:"Continue saved action",exact:true})).toHaveCount(0);
  await expect(receiver.getByText("Loading the signed conversation…",{exact:true})).toHaveCount(0);
  expect(chatReads).toBe(0);
  await receiver.getByText("Your wallet verified and saved the recovery file.",{exact:true}).scrollIntoViewIfNeeded();
  await uiCapture(receiver,`bitcoin-dispute/${width}`,"recipient-saved",true);
  await uiReflow(receiver,`bitcoin-dispute/${width}`,"recipient");
  expect(network.calls.submitArk).toBe(0);expect(network.calls.finalizeArk).toBe(0);expect(network.calls.register).toBe(0);expect(network.calls.bitcoinBroadcast).toBe(0);expect(errors).toEqual([]);
  expect(requests).toHaveLength(18); // Two 8-read passes; stale selection stops after 2 held status reads.
 }finally{release();await admin.close();await recipient.close();await network.close();f.close();}
});
