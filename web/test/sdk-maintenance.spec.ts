import {receiveArkAddress,createWallet,connectWallet,unlockWallet} from "./helpers";
import {openDisclosure,chooseReceiveFormat,openSettingsSection,navigate} from "../../scripts/live-browser";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {uiCapture,uiReflow} from "./ui-review";

// A deposit can arrive just after an empty read. With Receive closed the SDK
// waits 20s before its next poll, which still has to read and price the inputs.
const depositDiscovery = {timeout:30_000};

test("manual renewal explains when eligible funds cannot form a batch",async({browser})=>{
 const {observeWallet,walletState}=await import("../../scripts/live-lightning");
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 await observeWallet(context);
 const page=await context.newPage();
 try{
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await page.keyboard.press("Escape");
  const script=ArkAddress.decode(address).pkScript;
  await f.fundVirtual(script,134793);
  await expect(page.locator("[data-wallet-balance]")).toContainText("134,793");
  f.quietHints(true);
  const change=await f.fundVirtual(script,277);
  const small=f.coins.find(coin=>coin.outpoint.txid===change)!;
  small.isSwept=true;f.quietHints(false);f.hint();
  // The available amount stays the same. Wait for the wallet to see the change.
  const checkBalance=async(recoverableSats:string)=>{
   await expect.poll(()=>walletState(page)).toMatchObject({availableSats:"134793",recoverableSats,renewalSats:"0"});
   await expect(page.locator("[data-wallet-balance]")).toHaveText(/^134,793\s*sats$/);
   await expect(page.locator(".balance-details > div")).toHaveCount(0);
  };
  await checkBalance("277");
  await navigate(page,"Settings");
  await openDisclosure(page,"Payment recovery details");
  const renew=page.getByRole("button",{name:"Renew expiring Ark funds",exact:true});
  await renew.click();
  await expect(page.getByRole("status").filter({hasText:"This renewal would return 277 sats. The minimum is 330 sats."})).toBeInViewport({ratio:1});
  await expect(page.getByText("Arket could not complete this request.",{exact:true})).toHaveCount(0);
  await uiCapture(page,"ordinary-maintenance","small-change-renewal",true);
  await navigate(page,"Home");
  await checkBalance("277");
  await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
  small.isSpent=true;f.hint();
  await checkBalance("0");
  await navigate(page,"Settings");
  if(!await renew.isVisible())await openDisclosure(page,"Payment recovery details");
  await renew.click();
  await expect(page.getByRole("status").filter({hasText:"No Ark funds are ready to renew yet."})).toBeVisible();
  expect(f.calls.register).toBe(0);expect(f.calls.submitArk).toBe(0);
 }finally{await context.close();await f.close();}
});

for(const mode of ["renewal","swept recovery","lost reply","fee"] as const)
test(`SDK ordinary maintenance without coordinator permission or recovery relays: ${mode}`,async({browser})=>{
 test.setTimeout(60000);
 const a=await relayFixture(),b=await relayFixture();a.rejectWrites=b.rejectWrites=true;a.disconnectOnRead=b.disconnectOnRead=true;
 const f=await boardingFixture({recoveryRelays:[a.url,b.url]});
 const context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
 let writerRequests=0;
 let releaseNonces!:()=>void,enteredNonces!:()=>void;
 const noncesHeld=new Promise<void>(resolve=>{releaseNonces=resolve;});
 const noncesEntered=new Promise<void>(resolve=>{enteredNonces=resolve;});
 if(mode==="renewal")await context.route("**/v1/batch/tree/submitNonces",async route=>{
  enteredNonces();await noncesHeld;await route.continue().catch(()=>{});
 });
 const failures:{name:string;message:string}[]=[];
 page.on("console",message=>{
  if(message.type()!=="error"&&message.type()!=="warning")return;
  for(const arg of message.args())void arg.evaluate(value=>value instanceof Error?{name:value.name,message:value.message.replace(/[A-Za-z0-9+/=_-]{32,}/g,"[data]").slice(0,200)}:undefined)
   .then(value=>{if(value)failures.push(value);}).catch(()=>{});
 });
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writerRequests++;return false;}});
 try{
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await page.keyboard.press("Escape");
  if(mode==="lost reply"){
   await f.fundVirtual(ArkAddress.decode(address).pkScript,5000);
   await expect(page.locator("[data-wallet-balance]")).toContainText("5,000");
   f.loseRegisterReply(true);
  }
  const point=await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  await expect(page.locator("[data-wallet-balance]")).toContainText(mode==="lost reply"?"47,000":"42,000");
  if(mode==="fee")f.info.fees.intentFee.offchainInput="100.0";
  const coin=f.coins.find(c=>c.outpoint.txid===point)!;
  coin.expiresAt=String(Math.floor(Date.now()/1000)+120);
  if(mode==="swept recovery")coin.isSwept=true;
  f.hint();
  await uiCapture(page,"ordinary-maintenance",`${mode}-starting`,true);
  if(mode==="renewal"){
   await noncesEntered;
   await expect(page.locator(".wallet-security-line")).toContainText("Renewing your wallet funds");
   await expect(page.getByText("Waiting for renewal confirmation",{exact:true})).toHaveCount(0);
   await uiCapture(page,"ordinary-maintenance","renewal-running",true);
   await navigate(page,"Activity");await navigate(page,"Home");
   releaseNonces();
  }
  if(mode==="renewal"||mode==="swept recovery"){
   await expect.poll(()=>coin.isSpent,{timeout:30000}).toBe(true);
   await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
   await expect(page.locator("[data-wallet-total]")).toHaveText(/^42,000\s*sats$/);
   await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
   expect(f.calls.register).toBe(1);
  }else if(mode==="lost reply"){
   await expect.poll(()=>f.calls.register,{timeout:30000}).toBe(1);
   await page.reload();await unlockWallet(page);await navigate(page,"Home");
   await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
   await expect(page.locator("[data-wallet-balance]")).toContainText("5,000");
   await expect(page.locator(".wallet-security-line")).toContainText("Waiting for the provider to confirm wallet maintenance. You can still spend unreserved funds.");
   await expect(page.locator(".wallet-security-line").getByRole("button",{name:"View details",exact:true})).toBeVisible();
   expect(coin.isSpent).toBe(false);expect(f.calls.register).toBe(1);
  }else{
   await expect(page.locator(".wallet-security-line").getByText(/would deduct a fee/)).toBeVisible({timeout:15000});
   await page.getByRole("button",{name:"Retry renewal",exact:true}).click();
   await expect(page.getByRole("button",{name:"Retry renewal",exact:true})).toBeEnabled();
   await expect(page.getByText("Could not complete the wallet operation. Your saved vault is unchanged.",{exact:true})).toHaveCount(0);
   expect(f.calls.register).toBe(0);expect(coin.isSpent).toBe(false);
  }
  expect(writerRequests).toBe(0);expect(f.calls.abort).toBe(0);
  await uiCapture(page,"ordinary-maintenance",`${mode}-outcome`,true);
 }catch(error){
  console.info(JSON.stringify({mode,register:f.calls.register,confirm:f.calls.confirm,nonces:f.calls.nonces,signatures:f.calls.signatures,finalize:f.calls.finalize,errors:f.calls.errors,failures}));
  await uiCapture(page,"ordinary-maintenance",`${mode}-failure`,true);throw error;
 }finally{releaseNonces();await context.close();await f.close();await a.close();await b.close();}
});

for(const receiving of ["enabled","paused"] as const)
test(`Bitcoin conversion after reload on Home preserves receiving ${receiving}`,async({browser})=>{
 test.setTimeout(60000);
 const a=await relayFixture(),b=await relayFixture();a.rejectWrites=b.rejectWrites=true;
 const f=await boardingFixture({recoveryRelays:[a.url,b.url]});
 // Equal delays give the baseline key a shared Bitcoin and Ark script.
 if(receiving==="paused")f.info.boardingExitDelay=f.info.unilateralExitDelay;
 const context=await browser.newContext(),page=await context.newPage();
 let writerRequests=0;
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writerRequests++;return false;}});
 try{
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await chooseReceiveFormat(page,"Bitcoin");
  await expect(page.locator("[data-receive-code]")).toHaveText(/^bitcoin:tb1p/);
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];
  await page.keyboard.press("Escape");
  if(receiving==="paused"){
   await navigate(page,"Settings");await openSettingsSection(page,"wallet");
   await page.getByRole("button",{name:"Pause automatic conversion",exact:true}).click();
  }
  await page.reload();await unlockWallet(page,false);
  // Stay on Home after unlock: no Receive, Settings, explicit refresh or
  // renewal action may be needed to restore the SDK receiving lifecycle.
  await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
  await expect(page.locator("[data-wallet-balance]")).toContainText("0");
  await f.deposit(address,42000);
  if(receiving==="paused"){
   // Refresh/reconnect and hints are reads, never renewed conversion consent.
   f.hint();
   await connectWallet(page);
   expect(f.calls.register).toBe(0);expect(f.calls.finalize).toBe(0);
   await navigate(page,"Settings");await openSettingsSection(page,"wallet");
   await page.getByRole("button",{name:"Resume automatic conversion",exact:true}).click();
   await navigate(page,"Home");
  }
  await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(1);
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  await expect(page.locator("[data-wallet-total]")).toHaveText(/^42,000\s*sats$/);
  await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
  expect(writerRequests).toBe(0);expect(f.calls.register).toBe(1);expect(f.calls.abort).toBe(0);
 }finally{await context.close();await f.close();await a.close();await b.close();}
});

test("SDK converts received Bitcoin without coordinator permission or recovery relays",async({browser})=>{
 test.setTimeout(60000);
 const a=await relayFixture(),b=await relayFixture();a.rejectWrites=b.rejectWrites=true;
 const f=await boardingFixture({recoveryRelays:[a.url,b.url]});
 const context=await browser.newContext({viewport:{width:1440,height:900}}),page=await context.newPage();
 let writerRequests=0;
 const failures:string[]=[];
 page.on("console",message=>{
  if(message.type()!=="error")return;
  for(const arg of message.args())void arg.evaluate(value=>value instanceof Error?value.message.replace(/[A-Za-z0-9+/=_-]{32,}/g,"[data]").slice(0,200):undefined)
   .then(value=>{if(value)failures.push(value);}).catch(()=>{});
 });
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writerRequests++;return false;}});
 try{
  await page.goto(f.url);await createWallet(page);await connectWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  await chooseReceiveFormat(page,"Bitcoin");
  await expect(page.locator("[data-receive-code]")).toHaveText(/^bitcoin:tb1p/);
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];
  await f.deposit(address,42000);
  await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  await expect(page.locator("[data-wallet-total]")).toHaveText(/^42,000\s*sats$/);
  await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
  expect(writerRequests).toBe(0);expect(f.calls.register).toBe(1);expect(f.calls.abort).toBe(0);
  await uiCapture(page,"ordinary-maintenance","bitcoin-conversion-observed",true);
 }catch(error){
  console.info(JSON.stringify({fixture:"native boarding",calls:f.calls,failures}));
  await uiCapture(page,"ordinary-maintenance","bitcoin-conversion-failure",true);throw error;
 }finally{await context.close();await f.close();await a.close();await b.close();}
});

for(const width of [1440,390])test(`Bitcoin conversion fee review, progress and completion use normal UI: ${width}`,async({browser})=>{
 test.setTimeout(90000);
 const {observeWallet,walletState}=await import("../../scripts/live-lightning");
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:width===390?844:900}});
 await observeWallet(context);await context.route("https://**",route=>route.abort());
 let writers=0,release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
 f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){writers++;return false;}});
 await context.route("**/v1/batch/tree/submitNonces",async route=>{entered();await held;await route.continue().catch(()=>{});});
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  f.info.fees.intentFee.onchainInput="100.0";
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];await page.keyboard.press("Escape");
  await f.deposit(address,42000);
  await expect.poll(async()=>(await walletState(page)).conversion?.phase,depositDiscovery).toBe("needs_review");
  await uiCapture(page,"bitcoin-conversion","needs-review-home",true);
  await page.getByRole("button",{name:"Review conversion",exact:true}).click();
  const panel=page.getByRole("region",{name:"Bitcoin conversion",exact:true});
  await expect(panel).toHaveAttribute("data-conversion-phase","review");
  await uiCapture(page,"bitcoin-conversion","review",true);
  await expect(panel.getByRole("figure",{name:"Signing overview"})).toContainText("42,000 sats");await expect(panel.getByText("100 sats",{exact:true})).toBeVisible();
  await expect(panel.getByText("41,900 sats",{exact:true})).toBeVisible();
  expect(f.calls.register).toBe(0);
  await panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true}).click();
  await started;await expect(panel).toHaveAttribute("data-conversion-phase","running");
  await uiCapture(page,"bitcoin-conversion","pending",true);
  if(width===390){await page.keyboard.press("Escape");await navigate(page,"Activity");await navigate(page,"Home");}
  release();await expect.poll(()=>f.calls.finalize,{timeout:20000}).toBe(1);
  await expect.poll(async()=>(await walletState(page)).conversion?.phase).toBe("completed");
  if(width===1440){await uiCapture(page,"bitcoin-conversion","completed-receipt",true);await page.keyboard.press("Escape");}
  await expect(page.locator("[data-wallet-balance]")).toContainText("41,900");
  await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  await expect(page.getByText("Opening Bitcoin receiving…",{exact:true})).toHaveCount(0);
  await uiCapture(page,"bitcoin-conversion","completed-receiving",true);
  expect(writers).toBe(0);expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(1);expect(f.calls.abort).toBe(0);
  if(width===1440){
   await page.keyboard.press("Escape");
   const ordinary=f.coins.find(coin=>!coin.isSpent&&coin.amount==="41900")!;
   ordinary.expiresAt=String(Math.floor(Date.now()/1000)+120);f.info.fees.intentFee.offchainInput="100.0";f.hint();
   await navigate(page,"Settings");
   await openDisclosure(page,"Payment recovery details");
   await page.getByRole("button",{name:"Renew expiring Ark funds",exact:true}).click();
   await expect.poll(async()=>(await walletState(page)).renewal?.phase).toBe("paused");
   await navigate(page,"Home");
   await expect(page.locator(".wallet-security-line")).toContainText("would deduct a fee",{timeout:15000});
   await expect(page.getByRole("button",{name:"Retry renewal",exact:true})).toBeVisible();
   expect(f.calls.register).toBe(1);
  }
 }finally{release();await context.close();await f.close();}
});

for(const mode of ["changed terms and cancellation","lost reply and reload","provider outage"] as const)
test(`Bitcoin conversion review preserves ${mode}`,async({browser})=>{
 test.setTimeout(60000);
 const {observeWallet,walletState}=await import("../../scripts/live-lightning");
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 // A lost reply must restore the exact conversion even when the SDK
 // retained a default/both contract instead of a dedicated boarding row.
 if(mode==="lost reply and reload")f.info.boardingExitDelay=f.info.unilateralExitDelay;
 await observeWallet(context);await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  f.info.fees.intentFee.onchainInput="100.0";
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];await page.keyboard.press("Escape");await f.deposit(address,42000);
  await expect.poll(async()=>(await walletState(page)).conversion?.phase,depositDiscovery).toBe("needs_review");
  if(mode==="provider outage")f.bitcoinOutage(true);
  await page.getByRole("button",{name:"Review conversion",exact:true}).click();
  const panel=page.getByRole("region",{name:"Bitcoin conversion",exact:true});
  if(mode==="provider outage"){
   await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
   await uiCapture(page,"bitcoin-conversion","provider-unavailable",true);
   await expect(panel.getByRole("button",{name:"Review again",exact:true})).toBeEnabled();
   expect(f.calls.register).toBe(0);f.bitcoinOutage(false);
   await panel.getByRole("button",{name:"Review again",exact:true}).click();
   await expect(panel).toHaveAttribute("data-conversion-phase","review");
   await expect(panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true})).toBeVisible();
   await expect(page.getByRole("dialog").getByRole("alert")).toHaveCount(0);
   await uiCapture(page,"bitcoin-conversion","provider-restored-review",true);
   expect(f.calls.register).toBe(0);return;
  }
  await expect(panel).toHaveAttribute("data-conversion-phase","review");
  if(mode==="changed terms and cancellation"){
   f.info.fees.intentFee.onchainInput="200.0";
   await panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true}).click();
   await expect(panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true})).toBeVisible();
   await expect(panel).toContainText("Inputs, fees or review validity changed");expect(f.calls.register).toBe(0);
   await uiCapture(page,"bitcoin-conversion","changed-review",true);
   await uiReflow(page,"bitcoin-conversion","changed-review");
   for(const [width,height] of [[320,844],[768,900],[720,450]]){
    await page.setViewportSize({width,height});
    await page.getByRole("dialog").getByRole("button",{name:"Close Bitcoin conversion",exact:true}).focus();
    // Native Tab must expose approval even when it begins below a short viewport.
    for(let i=0;i<8&&!await panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true}).evaluate(node=>node===document.activeElement);i++)await page.keyboard.press("Tab");
    await expect(panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true})).toBeFocused();
    await expect(panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true})).toBeInViewport();
    await uiCapture(page,"bitcoin-conversion",`approval-keyboard-${width}`,true);
   }
   await page.setViewportSize({width:390,height:844});
   await page.keyboard.press("Escape");
   await expect(page.getByRole("button",{name:"Review conversion",exact:true})).toBeFocused();
   expect(f.calls.register).toBe(0);
   await navigate(page,"Settings");await openSettingsSection(page,"wallet");await page.getByRole("button",{name:"Pause automatic conversion",exact:true}).click();await navigate(page,"Home");
   await page.getByRole("button",{name:"Review conversion",exact:true}).click();
   await expect(panel.getByRole("button",{name:"Resume conversion",exact:true})).toBeVisible();
   await expect(panel.getByRole("button",{name:/Approve .* fee/})).toHaveCount(0);
   await uiCapture(page,"bitcoin-conversion","paused-receiving",true);
   expect(f.calls.register).toBe(0);
   await panel.getByRole("button",{name:"Resume conversion",exact:true}).click();
   await expect(panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true})).toBeVisible();
   expect(f.calls.register).toBe(0);
  }else{
   f.loseRegisterReply(true);
   await panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true}).click();
   await expect(panel).toHaveAttribute("data-conversion-phase","paused");
   const id=(await walletState(page)).conversion?.id;expect(id).toBeTruthy();
   await uiCapture(page,"bitcoin-conversion","unknown-outcome",true);
   await page.reload();await unlockWallet(page);await navigate(page,"Home");
   await expect(page.locator(".wallet-security-line")).toContainText("Bitcoin conversion");
   await expect(page.getByText("42,000 sats in a saved Bitcoin conversion · needs provider confirmation",{exact:true})).toBeVisible();
   await expect(page.getByText("Your wallet is empty. Receive Bitcoin to fund it.",{exact:true})).toHaveCount(0);
   await uiCapture(page,"bitcoin-conversion","unknown-restored-home",true);
   await page.getByRole("button",{name:"View conversion details",exact:true}).click();
   await expect(panel).toHaveAttribute("data-conversion-phase","paused");
   expect((await walletState(page)).conversion?.id).toBe(id);
   await expect(panel).toContainText("paused until the provider confirms its result");
   await expect(panel.getByRole("button",{name:/Approve .* fee/})).toHaveCount(0);
   await panel.getByText("Batch details",{exact:true}).click();await expect(panel.getByText(id!,{exact:true})).toBeVisible();
   await uiCapture(page,"bitcoin-conversion","unknown-restored",true);
   expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(0);expect(f.calls.abort).toBe(0);
  }
 }finally{await context.close();await f.close();}
});

for(const width of [1440,390])test(`automatic zero-fee completion invalidates an overlapping paid review: ${width}`,async({browser})=>{
 test.setTimeout(100000);
 const {observeWallet,walletState}=await import("../../scripts/live-lightning");
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:width===390?844:900}});
 await observeWallet(context);await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  f.info.fees.intentFee.onchainInput="100.0";
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  await f.deposit((await page.locator("[data-receive-code]").textContent())!,42000);await page.keyboard.press("Escape");
  await expect(page.getByRole("button",{name:"Review conversion",exact:true})).toBeVisible(depositDiscovery);await page.getByRole("button",{name:"Review conversion",exact:true}).click();
  const panel=page.getByRole("region",{name:"Bitcoin conversion",exact:true});await expect(panel).toHaveAttribute("data-conversion-phase","review");
  await uiCapture(page,"conversion-lifecycle","paid-review-before-automatic",true);
  f.info.fees.intentFee.onchainInput="0.0";
  // Use the existing SDK poll/backoff. No manual renewal, refresh or second owner.
  await expect.poll(()=>f.calls.finalize,{timeout:80000}).toBe(1);
  await uiCapture(page,"conversion-lifecycle","provider-finalization-returned",true);
  await expect(panel).toHaveAttribute("data-conversion-phase","completed");
  await expect(panel.getByRole("button",{name:/Approve .* fee/})).toHaveCount(0);
  await expect(panel.getByRole("definition").filter({hasText:/^0 sats$/})).toBeVisible();
  await expect(panel.getByText("42,000 sats",{exact:true}).first()).toBeVisible();
  expect((await walletState(page)).conversion?.review?.fee).toBe("0");
  await uiCapture(page,"conversion-lifecycle","after-automatic-completion",true);
  await page.keyboard.press("Escape");await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  await expect(page.getByRole("button",{name:"Review conversion",exact:true})).toHaveCount(0);
  expect(f.calls.register).toBe(1);expect(f.calls.abort).toBe(0);
 }finally{await context.close();await f.close();}
});

test("pausing conversion during durable marker persistence permits a normal reviewed retry",async({browser})=>{
 test.setTimeout(60000);
 const {observeWallet,walletState}=await import("../../scripts/live-lightning");
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 await observeWallet(context);await context.route("https://**",route=>route.abort());
 let release:(()=>Promise<void>)|undefined;
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");f.info.fees.intentFee.onchainInput="100.0";
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  await f.deposit((await page.locator("[data-receive-code]").textContent())!,42000);await page.keyboard.press("Escape");
  await expect(page.getByRole("button",{name:"Review conversion",exact:true})).toBeVisible(depositDiscovery);await page.getByRole("button",{name:"Review conversion",exact:true}).click();
  const panel=page.getByRole("region",{name:"Bitcoin conversion",exact:true});await expect(panel).toHaveAttribute("data-conversion-phase","review");
  const worker=page.workers().find(worker=>worker.url().includes("/assets/worker-"))!;
  // Hold acknowledgement of a real committed IndexedDB transaction, never a
  // fabricated intent or a network response. The UI still drives every command.
  await worker.evaluate(()=>{
   const fixture=globalThis as typeof globalThis&{markerCommitted?:boolean;releaseMarker?:()=>void};
   const put=IDBObjectStore.prototype.put,descriptor=Object.getOwnPropertyDescriptor(IDBTransaction.prototype,"oncomplete")!,held=new WeakSet<IDBTransaction>();let armed=true;
   IDBObjectStore.prototype.put=function(value,...args){
    if(armed&&this.transaction.db.name.endsWith(".batches")&&value?.state==="waiting_for_batch"&&!value.registrationId){armed=false;held.add(this.transaction);}
    return Reflect.apply(put,this,[value,...args]);
   };
   Object.defineProperty(IDBTransaction.prototype,"oncomplete",{...descriptor,set(callback){
    // Atomic SDK writes read the current row before put, after installing this
    // handler. Decide at commit, once the actual write has selected its transaction.
    descriptor.set!.call(this,function(this:IDBTransaction,event:Event){
     if(!held.has(this)){callback.call(this,event);return;}
     fixture.markerCommitted=true;fixture.releaseMarker=()=>callback.call(this,event);
    });
   }});
  });
  release=()=>worker.evaluate(()=>{(globalThis as typeof globalThis&{releaseMarker?:()=>void}).releaseMarker?.();}).catch(()=>{});
  await panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true}).click();
  await expect.poll(()=>worker.evaluate(()=>(globalThis as typeof globalThis&{markerCommitted?:boolean}).markerCommitted)).toBe(true);
  expect(f.calls.register).toBe(0);
  await page.keyboard.press("Escape");await navigate(page,"Settings");await openSettingsSection(page,"wallet");await page.getByRole("button",{name:"Pause automatic conversion",exact:true}).click();
  await release();await navigate(page,"Home");
  await expect.poll(async()=>(await walletState(page)).conversion?.phase).toBe("paused");
  await uiCapture(page,"conversion-lifecycle","paused-before-transport",true);
  const rows=await worker.evaluate(async()=>{
   const names=await indexedDB.databases(),name=names.find(db=>db.name?.endsWith(".batches"))!.name!;
   const db=await new Promise<IDBDatabase>((resolve,reject)=>{const request=indexedDB.open(name);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
   try{return await new Promise<{state:string}[]>((resolve,reject)=>{const request=db.transaction("intents").objectStore("intents").getAll();request.onsuccess=()=>resolve(request.result.map(row=>({state:row.state})));request.onerror=()=>reject(request.error);});}finally{db.close();}
  });
  expect(rows).toEqual([{state:"cancelled"}]);expect(f.calls.register).toBe(0);expect((await walletState(page)).conversion?.id).toBeUndefined();
  await page.getByRole("button",{name:"View conversion details",exact:true}).click();
  await panel.getByRole("button",{name:"Resume conversion",exact:true}).click();
  await expect(panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true})).toBeVisible();
  await panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true}).click();
  await expect(panel).toHaveAttribute("data-conversion-phase","completed");await uiCapture(page,"conversion-lifecycle","retry-completed",true);
  expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(1);expect(f.calls.abort).toBe(0);
 }finally{await release?.();await context.close();await f.close();}
});

for(const width of [1440,390])test(`conversion approval accepts reordered equal deposits through normal UI: ${width}`,async({browser})=>{
 test.setTimeout(60000);
 const {observeWallet,walletState}=await import("../../scripts/live-lightning");
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:width===390?844:900}});
 await observeWallet(context);await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");f.info.fees.intentFee.onchainInput="100.0";
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];await f.deposit(address,42000);await f.deposit(address,5000);await page.keyboard.press("Escape");
  await expect(page.getByRole("button",{name:"Review conversion",exact:true})).toBeVisible(depositDiscovery);await page.getByRole("button",{name:"Review conversion",exact:true}).click();
  const panel=page.getByRole("region",{name:"Bitcoin conversion",exact:true});await expect(panel).toHaveAttribute("data-conversion-phase","review");f.reverseDeposits(address);
  await panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true}).click();
  await expect.poll(async()=>["completed","paused"].includes((await walletState(page)).conversion?.phase??"")).toBe(true);
  await uiCapture(page,"conversion-edge-cases","reordered-after-approval",true);
  await expect(panel).toHaveAttribute("data-conversion-phase","completed");await expect(panel).toContainText("46,800");expect(f.calls.register).toBe(1);expect(f.calls.finalize).toBe(1);
 }finally{await context.close();await f.close();}
});

for(const width of [1440,390])test(`review new deposits while an older conversion stays uncertain: ${width}`,async({browser})=>{
 test.setTimeout(75000);
 const {observeWallet,walletState}=await import("../../scripts/live-lightning");
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width,height:width===390?844:900}});await observeWallet(context);await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");f.info.fees.intentFee.onchainInput="100.0";
  await page.getByRole("button",{name:"Receive",exact:true}).click();await chooseReceiveFormat(page,"Bitcoin");
  const address=(await page.locator("[data-receive-code]").textContent())!.split("?")[0];await f.deposit(address,42000);await page.keyboard.press("Escape");
  await expect(page.getByRole("button",{name:"Review conversion",exact:true})).toBeVisible(depositDiscovery);await page.getByRole("button",{name:"Review conversion",exact:true}).click();
  const panel=page.getByRole("region",{name:"Bitcoin conversion",exact:true});f.loseRegisterReply(true);
  await panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true}).click();await expect(panel).toHaveAttribute("data-conversion-phase","paused");
  const oldID=(await walletState(page)).conversion!.id!;
  await f.deposit(address,5000);await page.reload();await unlockWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"View conversion details",exact:true}).click();await expect(panel).toHaveAttribute("data-conversion-phase","paused");
  await uiCapture(page,"conversion-edge-cases","old-unknown-with-new-deposits",true);
  await panel.getByRole("button",{name:"Review other deposits",exact:true}).click();
  await expect(panel).toHaveAttribute("data-conversion-phase","review");await expect(panel).toContainText("4,900");
  await uiCapture(page,"conversion-edge-cases","new-deposit-review",true);
  await panel.getByText("Saved conversions",{exact:true}).click();
  await panel.getByRole("button",{name:"View saved conversion of 42,000 sats",exact:true}).click();
  await expect.poll(async()=>(await walletState(page)).conversion?.id).toBe(oldID);await expect(panel).toContainText("42,000");
  await panel.getByRole("button",{name:"Review other deposits",exact:true}).click();
  await expect(panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true})).toBeVisible();
  f.info.fees.intentFee.onchainInput="200.0";await panel.getByRole("button",{name:"Approve 100-sat fee & convert",exact:true}).click();
  await expect(panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true})).toBeVisible();expect(f.calls.register).toBe(1);
  f.loseRegisterReply(false);await panel.getByRole("button",{name:"Approve 200-sat fee & convert",exact:true}).click();await expect(panel).toHaveAttribute("data-conversion-phase","completed");
  await expect(panel).toContainText("4,800");await uiCapture(page,"conversion-edge-cases","new-completed-old-retained",true);await uiReflow(page,"conversion-edge-cases","new-completed-old-retained");
  await page.keyboard.press("Escape");await page.getByRole("button",{name:"View saved conversions",exact:true}).click();
  await expect.poll(async()=>(await walletState(page)).conversion?.id).toBe(oldID);await expect(panel).toHaveAttribute("data-conversion-phase","paused");
  await uiCapture(page,"conversion-edge-cases","old-details-after-new-completion",true);
  await page.reload();await unlockWallet(page);await expect(page.locator("[data-wallet-balance]")).toContainText("4,800");
  await expect.poll(async()=>(await walletState(page)).conversion?.id).toBe(oldID);expect(f.calls.register).toBe(2);expect(f.calls.finalize).toBe(1);expect(f.calls.abort).toBe(0);
 }finally{await context.close();await f.close();}
});
