import {reconnectWallet} from "./helpers";
import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {createWallet,unlockWallet,restoreWallet,navigate,openPayment,openDisclosure} from "./helpers";
import {uiCapture} from "./ui-review";

for(const malformed of [false,true])test(`SDK batch database cutover preserves old inputs and independent balance: malformed ${malformed}`,async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext({viewport:process.env.ARKET_UI_PHONE?{width:390,height:844}:{width:1440,height:900}});
  let releaseGraphs!:()=>void;
  const graphs=new Promise<void>(resolve=>{releaseGraphs=resolve;});
  await context.route("**/bitcoin/api/tx/*/hex",async route=>{await graphs;await route.continue().catch(()=>{});});
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=(await page.locator("[data-receive-code]").textContent())!;
    const reserved=await f.fundVirtual(ArkAddress.decode(address).pkScript,22000);
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    await page.keyboard.press("Escape");await expect(page.locator("[data-wallet-balance]")).toContainText("64,000");
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await page.evaluate(async({reserved,malformed})=>{
      const wallet=(await indexedDB.databases()).find(db=>db.name?.endsWith(".wallet"))!;
      const request=indexedDB.open(wallet.name!.replace(/\.wallet$/,".intents"),5);
      request.onupgradeneeded=()=>request.result.createObjectStore("intents",{keyPath:"proofTxId"})
        .put({proofTxId:"retained",state:"waiting_for_batch",proofInputs:malformed?[]:[{txid:reserved,vout:0}]});
      const db=await new Promise<IDBDatabase>((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});db.close();
    },{reserved,malformed});
    await unlockWallet(page);await navigate(page,"Home");
    if(malformed){
      await expect(page.locator("[data-wallet-total]")).toContainText("64,000");
      await expect(page.getByRole("button",{name:"Send",exact:true})).toBeDisabled();
      await expect(page.getByText("An unfinished payment needs its original records",{exact:true})).toBeVisible();
      await expect(page.getByRole("button",{name:"Check pending payments",exact:true})).toHaveCount(0);
      await uiCapture(page,"wallet/retained-inputs","missing-bindings",true);
      expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);return;
    }
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await expect(page.getByText("22,000 sats reserved",{exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    await uiCapture(page,"wallet/retained-inputs","bound-inputs",true);
    await openPayment(page,"ark");await page.getByLabel("Recipient",{exact:true}).fill(address);
    await page.getByLabel("Amount in sats",{exact:true}).fill("10000");
    await page.getByRole("button",{name:"Review payment",exact:true}).click();
    await page.getByRole("button",{name:"Send 10000 sats",exact:true}).click();
    await expect.poll(()=>f.calls.finalizeArk).toBe(1);
    expect(f.coins.find(coin=>coin.outpoint.txid===reserved)?.isSpent).toBe(false);
    expect(f.calls.submitArk).toBe(1);expect(f.calls.bitcoin).toBe(0);
  }finally{releaseGraphs();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});

for(const interrupted of [undefined,"submit","finalize"] as const)test(`ordinary SDK send without backup/marketplace; lost reply ${interrupted??"none"}`,async({browser})=>{
  const a=await relayFixture(),b=await relayFixture();
  a.rejectWrites=true;b.disconnectOnRead=true;
  const f=await boardingFixture({recoveryRelays:[a.url,b.url]}),context=await browser.newContext();
  let releaseGraphs!:()=>void;
  const graphs=new Promise<void>(resolve=>{releaseGraphs=resolve;});
  await context.route("**/bitcoin/api/tx/*/hex",async route=>{await graphs;await route.continue().catch(()=>{});});
  const requests:string[]=[];let backupConnections=0;
  context.on("page",page=>page.on("websocket",socket=>{if([a.url,b.url].includes(socket.url()))backupConnections++;}));
  f.serviceHook(async(request,phase)=>{if(phase!=="request")return;if(["writer","execute"].includes(request.operation))requests.push(request.operation);if(["writer","execute","trade"].includes(request.operation)){await f.fulfillService(request,503,{code:"unavailable",message:"Fixture unavailable"});return false;}});
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage(),response=await page.goto(f.url);
    const csp=response!.headers()["content-security-policy"];
    // worker-src falls back through child-src to script-src. This policy
    // deliberately uses that self-only fallback and permits WASM separately.
    expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-inline'");
    expect(csp).not.toContain("'unsafe-eval'");
    await createWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const receive=page.getByRole("dialog",{name:"Receive Bitcoin",exact:true});
    const address=(await receive.locator("[data-receive-code]").textContent())!;
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await openPayment(page,"ark");
    await page.getByLabel("Recipient").fill(address);
    await page.getByLabel("Amount in sats").fill("10000");
    await page.getByRole("button",{name:"Review payment",exact:true}).click();
    const diagram=page.getByRole("dialog").getByRole("figure",{name:"Signing overview"});
    await expect(diagram).toContainText("To recipient");await expect(diagram).toContainText("10,000 sats");
    await expect(diagram.getByRole("img",{name:"Platform",exact:true})).toHaveCount(0);
    await expect.poll(()=>diagram.locator(".signing-connections path").count()).toBe(2);
    expect(f.calls.submitArk).toBe(0);
    await uiCapture(page,"signing-wallet","ark-review",true);
    if(interrupted==="submit")f.loseArkSubmitReply();
    if(interrupted==="finalize")f.loseArkFinalizeReply();
    const started=performance.now();
    await page.getByRole("button",{name:"Send 10000 sats",exact:true}).click();
    if(interrupted){
      await expect(page.getByRole("status").filter({hasText:"Submission outcome is not confirmed"}).first()).toBeVisible();
      await page.keyboard.press("Escape");
      f.hideArkPending(true);
      await page.reload();await unlockWallet(page);await navigate(page,"Home");
      await page.getByRole("button",{name:"Check pending payments",exact:true}).click();
      await expect.poll(()=>f.calls.pendingArk).toBe(1);
      await expect(page.getByText("Waiting for payment confirmation",{exact:true})).toBeVisible();
      await expect(page.getByRole("button",{name:"Check pending payments",exact:true})).toHaveCount(0);
      await page.getByRole("button",{name:"View details",exact:true}).click();
      await expect(page.getByText("Provider confirmation needed",{exact:true})).toBeVisible();
      expect(f.calls.finalizeArk).toBe(interrupted==="finalize"?1:0);
      expect(f.calls.submitArk).toBe(1);
      await page.reload();await unlockWallet(page);await navigate(page,"Home");
      await expect(page.getByRole("button",{name:"Check pending payments",exact:true})).toBeVisible();
      if(interrupted==="finalize"){
        // Accepted finalization has left the pending set. No terminal receipt
        // exists in the public API, so retain the SDK flag rather than guess.
        expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
        expect(requests).toEqual([]);expect(f.calls.bitcoin).toBe(0);expect(backupConnections).toBe(0);
        await page.setViewportSize({width:390,height:844});
        await page.screenshot({path:".local/ordinary-wallet-unknown-phone.png"});
        return;
      }
      f.hideArkPending(false);
      await page.getByRole("button",{name:"Check pending payments",exact:true}).click();
    }
    await expect.poll(async()=>({finalized:f.calls.finalizeArk,errors:f.calls.errors.filter(e=>!e.includes("fixture lost Ark submit reply"))})).toEqual({finalized:1,errors:[]});
    if(!interrupted)await expect(page.getByRole("dialog").getByText(/Bitcoin sent|Payment observed|Payment complete in Ark/).first()).toBeVisible();
    expect(f.calls.submitArk).toBe(1);expect(requests).toEqual([]);
    expect(f.calls.bitcoin).toBe(0);expect(backupConnections).toBe(0);
    const observedMs=performance.now()-started;
    await page.screenshot({path:`.local/ordinary-wallet-${interrupted?"recovered":"ready"}.png`});
    await page.setViewportSize({width:390,height:844});
    await page.screenshot({path:`.local/ordinary-wallet-${interrupted?"recovered":"ready"}-phone.png`});
    console.info(JSON.stringify({fixture:interrupted?"ordinary SDK recovery with two reloads and an inconclusive check":"fresh ordinary SDK self payment",samples:1,clickToFixtureObservationMs:observedMs,writerRequests:requests.length,mandatoryReplicaWaits:0,bitcoinReads:f.calls.bitcoin}));
  }finally{releaseGraphs();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();await a.close();await b.close();}
});

test("fresh phrase discovery shows funds without opening recovery or writer services",async({browser})=>{
  const f=await boardingFixture();
  const original=await browser.newContext(),restored=await browser.newContext();
  let writerRequests=0;
  f.serviceHook(async(request,phase)=>{if(phase!=="request")return;if(["writer","execute"].includes(request.operation))writerRequests++;if(["writer","execute","trade"].includes(request.operation)){await f.fulfillService(request,503,{code:"unavailable",message:"Fixture unavailable"});return false;}});
  for(const context of [original,restored]){

    await context.route("https://**",route=>route.abort());
  }
  try{
    const before=await original.newPage();await before.goto(f.url);
    let phrase=await createWallet(before);await navigate(before,"Home");
    await before.getByRole("button",{name:"Receive",exact:true}).click();
    const address=(await before.locator("[data-receive-code]").textContent())!;
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    await original.close(); // no original worker, signer or IndexedDB is retained
    const page=await restored.newPage();await page.goto(f.url);await restoreWallet(page,phrase,true);phrase="";
    await navigate(page,"Home");
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await expect(page.getByText("Wallet discovery hasn't finished.",{exact:false})).toHaveCount(0);
    await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    expect(writerRequests).toBe(0);expect(f.calls.submitArk).toBe(0);expect(f.calls.register).toBe(0);
    await page.screenshot({path:".local/ordinary-wallet-fresh-restore.png"});
  }finally{await original.close();await restored.close();await f.close();}
});

test("Home trade discovery failure does not block an ordinary wallet after reopening",async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext();
  let marketRequests=0;
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&["challenge","authenticate","authorize"].includes(request.operation)){marketRequests++;await f.fulfillService(request,503,{code:"unavailable",message:"Fixture unavailable"});return false;}});
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    await navigate(page,"Market");await expect.poll(()=>marketRequests).toBeGreaterThan(0);
    await expect(page.getByText("Trade updates are temporarily unavailable.",{exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
    await unlockWallet(page);await navigate(page,"Home");
    await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await reconnectWallet(page);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=(await page.locator("[data-receive-code]").textContent())!;
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    expect(f.calls.submitArk).toBe(0);expect(f.calls.register).toBe(0);
  }finally{await context.close();await f.close();}
});

test("held SDK discovery does not block ordinary balance inspection",async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext();
  let held:ReturnType<typeof f.holdBoardingReads>|undefined;
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    await navigate(page,"Home");await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    held=f.holdBoardingReads();await navigate(page,"Settings");
    await openDisclosure(page,"Payment recovery details");
    await page.getByRole("button",{name:/Discover existing funds|Check wallet discovery/}).click();
    await held.entered;
    await navigate(page,"Home");
    await reconnectWallet(page);
    await expect(page.locator("[data-wallet-balance]")).toContainText("0");
    expect(f.calls.register).toBe(0);expect(f.calls.submitArk).toBe(0);
    held.release();held=undefined;
  }finally{held?.release();await context.close();await f.close();}
});


test("ordinary SDK send never turns unapproved change into a fee",async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 f.info.vtxoMinAmount="6000";
 await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=(await page.locator("[data-receive-code]").textContent())!;
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  await page.keyboard.press("Escape");await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  await openPayment(page,"ark");await page.getByLabel("Recipient",{exact:true}).fill(address);
  await page.getByLabel("Amount in sats",{exact:true}).fill("41000");
  await page.getByRole("button",{name:"Review payment",exact:true}).click();
  await uiCapture(page,"ordinary-sdk","zero-fee-review");
  await page.getByRole("button",{name:"Send 41000 sats",exact:true}).click();
  const feeError=page.getByText("This amount cannot be sent with zero fees using the available funds. Try a different amount.",{exact:true});
  await expect.poll(async()=>await feeError.isVisible()||await page.getByRole("dialog").getByText("Bitcoin sent",{exact:true}).isVisible()).toBe(true);
  await uiCapture(page,"ordinary-sdk","zero-fee-outcome");
  await expect(feeError).toBeVisible();
  expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
  const edit=page.getByRole("button",{name:"Edit payment",exact:true});
  if(await edit.isVisible())await edit.click();
  await expect(page.getByLabel("Amount in sats",{exact:true})).toHaveValue("41000");
  await expect(page.getByLabel("Recipient",{exact:true})).toHaveValue(address);
  await page.getByLabel("Amount in sats",{exact:true}).fill("42000");
  await page.getByRole("button",{name:"Review payment",exact:true}).click();
  await page.getByRole("button",{name:"Send 42000 sats",exact:true}).click();
  await expect(page.getByRole("dialog").getByText("Bitcoin sent",{exact:true})).toBeVisible();
  await uiCapture(page,"ordinary-sdk","zero-fee-corrected-complete");
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
 }finally{await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});


test("ordinary send keeps feedback and navigation usable while exact output observation is held",async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 let release!:()=>void,entered!:()=>void,outputReads=0;
 const gate=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=(await page.locator("[data-receive-code]").textContent())!;
  await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
  await page.keyboard.press("Escape");await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  await openPayment(page,"ark");await page.getByLabel("Recipient",{exact:true}).fill(address);
  await page.getByLabel("Amount in sats",{exact:true}).fill("10000");
  await page.getByRole("button",{name:"Review payment",exact:true}).click();
  await context.route("**/v1/indexer/vtxos?**",async route=>{
   if(new URL(route.request().url()).searchParams.has("outpoints")){outputReads++;entered();await gate;}
   await route.fallback();
  });
  await page.getByRole("button",{name:"Send 10000 sats",exact:true}).click();await waiting;
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  await expect(page.getByRole("dialog").getByText("Bitcoin sent",{exact:true})).toHaveCount(0);
  await uiCapture(page,"ordinary-send","pending-output-observation");
  const check=page.getByRole("button",{name:"Check payment",exact:true});
  await expect(check).toBeEnabled();await check.click();
  await page.keyboard.press("Escape");await navigate(page,"Activity");
  await expect(page.getByRole("tablist",{name:"Activity view"})).toBeVisible();
  await navigate(page,"Home");
  await reconnectWallet(page);
  // The financial effect has finished. A held read-only recipient lookup must
  // not keep the command queue occupied or imply observed completion.
  expect(f.calls.submitArk).toBe(1);expect(outputReads).toBe(1);release();
  await page.getByRole("button",{name:"View payment",exact:true}).click();
  await expect(page.getByRole("dialog").getByText("Bitcoin sent",{exact:true})).toBeVisible();
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});

for(const first of ["empty","error"] as const)test(`SDK events converge an ordinary receipt after an initial ${first} lookup`,async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
 let outputReads=0,release!:()=>void,entered!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;});
 await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=(await page.locator("[data-receive-code]").textContent())!,script=ArkAddress.decode(address).pkScript;
  await f.fundVirtual(script,42000);await page.keyboard.press("Escape");
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  await openPayment(page,"ark");await page.getByLabel("Recipient",{exact:true}).fill(address);
  await page.getByLabel("Amount in sats",{exact:true}).fill("10000");
  await page.getByRole("button",{name:"Review payment",exact:true}).click();
  await context.route("**/v1/indexer/vtxos?**",async route=>{
   if(new URL(route.request().url()).searchParams.has("outpoints")){
    outputReads++;
    if(outputReads===1)return route.fulfill({status:first==="error"?503:200,contentType:"application/json",body:JSON.stringify(first==="error"?{error:"fixture unavailable"}:{vtxos:[]})});
    if(outputReads===2){entered();await held;return route.fulfill({status:200,contentType:"application/json",body:'{"vtxos":[]}'});}
   }
   await route.fallback();
  });
  await page.getByRole("button",{name:"Send 10000 sats",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Waiting for payment confirmation",exact:true})).toBeVisible();
  await expect.poll(()=>outputReads).toBe(1);
  await page.keyboard.press("Escape");
  await f.fundVirtual(script,1000);await waiting;
  await expect(page.locator("[data-wallet-balance]")).toContainText("43,000");
  // Newer SDK hints during the held lookup retain one follow-up. A manual
  // check joins it, rather than creating another request or financial effect.
  await f.fundVirtual(script,1000);for(let i=0;i<20;i++)f.hint();
  await expect(page.locator("[data-wallet-balance]")).toContainText("44,000");
  await page.getByRole("button",{name:"View payment",exact:true}).click();
  await page.getByRole("button",{name:"Check payment",exact:true}).click();
  expect(outputReads).toBe(2);release();
  await expect(page.getByRole("dialog").getByText("Bitcoin sent",{exact:true})).toBeVisible();
  expect(outputReads).toBe(3);expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  await uiCapture(page,"ordinary-send",`event-converged-${first}`);
  await page.keyboard.press("Escape");await f.fundVirtual(script,1000);
  await expect(page.locator("[data-wallet-balance]")).toContainText("45,000");
  expect(outputReads).toBe(3);expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});

for(const replacement of ["payment","session"] as const)test(`a late exact output read cannot replace a newer ${replacement}`,async({browser})=>{
 const f=await boardingFixture(),context=await browser.newContext();
 let release!:()=>void,entered!:()=>void,outputReads=0,oldFinished!:()=>void;
 const held=new Promise<void>(resolve=>{release=resolve;}),waiting=new Promise<void>(resolve=>{entered=resolve;}),finished=new Promise<void>(resolve=>{oldFinished=resolve;});
 await context.route("https://**",route=>route.abort());
 try{
  const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=(await page.locator("[data-receive-code]").textContent())!,script=ArkAddress.decode(address).pkScript;
  await f.fundVirtual(script,42000);await page.keyboard.press("Escape");
  await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
  await context.route("**/v1/indexer/vtxos?**",async route=>{
   if(new URL(route.request().url()).searchParams.has("outpoints")&&++outputReads===1){
    entered();await held;
    try{await route.fulfill({status:200,contentType:"application/json",body:'{"vtxos":[]}'});}finally{oldFinished();}
    return;
   }
   await route.fallback();
  });
  const send=async(amount:string)=>{
   await page.getByRole("button",{name:"Send",exact:true}).click();
   await page.getByLabel("Recipient",{exact:true}).fill(address);await page.getByLabel("Amount in sats",{exact:true}).fill(amount);
   await page.getByRole("button",{name:"Review payment",exact:true}).click();
   await page.getByRole("button",{name:`Send ${amount} sats`,exact:true}).click();
  };
  await send("10000");await waiting;await page.keyboard.press("Escape");
  if(replacement==="session"){
   await page.getByRole("button",{name:"Lock wallet",exact:true}).click();await unlockWallet(page);await navigate(page,"Home");
  }
  await send("12000");
  await expect(page.getByRole("dialog").getByText("Bitcoin sent",{exact:true})).toBeVisible();
  release();await finished;
  await page.keyboard.press("Escape");await f.fundVirtual(script,1000);
  await expect(page.locator("[data-wallet-balance]")).toContainText("43,000");
  await page.getByRole("button",{name:"View payment",exact:true}).click();
  await expect(page.getByRole("dialog").getByText("Bitcoin sent",{exact:true})).toBeVisible();
  await expect(page.getByRole("dialog")).toContainText("12,000 sats");
  expect(outputReads).toBe(2);expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
 }finally{release();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();}
});
