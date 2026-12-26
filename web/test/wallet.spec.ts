import {createWallet,unlockWallet,password,readRecoveryPhrase} from "./helpers";
import {openSavedTrade,enterRestorePhrase,navigate,openSettingsSection,prepareOfferReview,confirmOffer} from "../../scripts/live-browser";
import { expect, test } from "@playwright/test";
import { boardingFixture } from "./boarding-fixture";

const savedSession=(page:import("@playwright/test").Page)=>page.evaluate(async()=>{
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{const open=indexedDB.open("arket.v3.mutinynet:arket-local-v1.vault");open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
  try{return await new Promise<boolean>((resolve,reject)=>{const read=db.transaction("vault").objectStore("vault").get("session");read.onsuccess=()=>resolve(!!read.result);read.onerror=()=>reject(read.error);});}finally{db.close();}
});
// The encrypted trade cache lands before an explicit lock cancels pending writes.
const cachedTradesSaved=(page:import("@playwright/test").Page)=>page.evaluate(async()=>{
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{const open=indexedDB.open("arket.v3.mutinynet:arket-local-v1.vault");open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);});
  try{return await new Promise<boolean>(resolve=>{const cursor=db.transaction("vault").objectStore("vault").openKeyCursor(IDBKeyRange.bound("secret:settings:cached-trades:","secret:settings:cached-trades:\uffff"));cursor.onsuccess=()=>resolve(!!cursor.result);cursor.onerror=()=>resolve(false);});}finally{db.close();}
});
const fixtureClock=()=>{const now=Date.now.bind(Date);Date.now=()=>now()+Number(sessionStorage.getItem("fixture-clock-offset")??0);};

test("a saved session reopens a closed tab until its idle deadline, which removes it",async({browser})=>{
  const context=await browser.newContext({viewport:{width:390,height:844}});
  try{
    await context.addInitScript(fixtureClock);
    const page=await context.newPage();
    await page.goto("/");
    await createWallet(page);
    await openSettingsSection(page,"lock");
    const timing=page.getByLabel("Lock after",{exact:true});
    await expect(timing.locator("option")).toHaveText(["5 minutes","15 minutes","30 minutes","1 hour","4 hours","12 hours","24 hours","Only when I lock it"]);
    await timing.selectOption("60");
    await expect(timing).toHaveValue("60");
    expect(JSON.parse((await page.evaluate(()=>localStorage.getItem("arket.v3.mutinynet:arket-local-v1.reload")))!)).toMatchObject({lastActive:expect.any(Number)});
    expect(await savedSession(page)).toBe(true);
    // Nothing survives in page memory: a new tab continues the unlocked wallet.
    await page.close();
    const reopened=await context.newPage();
    await reopened.goto("/");
    await expect(reopened.locator("[data-application].is-unlocked")).toBeVisible();
    await expect(reopened.getByLabel("Wallet password",{exact:true})).toBeHidden();
    // Past the deadline the saved session is deleted, not presented as locked.
    const expired=await context.newPage();
    await expired.addInitScript(()=>sessionStorage.setItem("fixture-clock-offset",String(61*60_000)));
    await expired.goto("/");
    await expect(expired.getByLabel("Wallet password",{exact:true})).toBeVisible();
    expect(await expired.evaluate(()=>localStorage.getItem("arket.v3.mutinynet:arket-local-v1.reload"))).toBeNull();
    expect(await savedSession(expired)).toBe(false);
    await expect(expired.locator("[data-application].is-unlocked")).toHaveCount(0);
  }finally{await context.close();}
});

test("a tab with an in-flight trade command keeps the writer until the command finishes",async({browser})=>{
  test.setTimeout(90000);
  const f=await boardingFixture(),context=await browser.newContext();
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"Create offer",exact:true}).click();
    const draft=f.waitCommand("draft");await prepareOfferReview(page,{role:"buyer"});await confirmOffer(page);await draft;
    await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
    const row=page.locator("[data-owned-offer]").first();await expect(row).toBeVisible();
    let release!:()=>void,entered!:()=>void;
    const held=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
    const stop=f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="command"&&JSON.parse(request.payload).command?.action==="discard"){entered();await held;}});
    await expect.poll(()=>cachedTradesSaved(page)).toBe(true);
    await row.getByRole("button",{name:"Delete draft",exact:true}).click();
    await page.getByRole("dialog",{name:"Delete draft?"}).getByRole("button",{name:"Delete draft",exact:true}).click();
    await started;
    const deleting=row.getByRole("button",{name:"Deleting draft…",exact:true});
    await expect(deleting).toBeFocused();
    await expect(deleting).toBeDisabled();
    // The deletion is an in-flight effect: a second tab cannot take the writer.
    const peer=await context.newPage();await peer.goto(f.url);
    await expect(peer.getByLabel("Wallet password",{exact:true})).toBeVisible({timeout:15000});
    await expect(page.locator("[data-application].is-unlocked")).toBeVisible();
    // Once the command finishes, the idle tab yields to the tab asking for it.
    release();stop();
    await expect(row).toHaveCount(0);
    await peer.bringToFront();
    await peer.evaluate(()=>window.dispatchEvent(new Event("focus")));
    await expect(peer.getByRole("region",{name:"Ark wallet"})).toBeVisible();
    await expect(page.getByRole("heading",{name:"Welcome back."})).toBeVisible();
    await expect(peer.getByRole("dialog")).toHaveCount(0);
    expect(f.calls.submitArk).toBe(0);
  }finally{await context.close();await f.close();}
});

test("a delayed offer reply preserves navigation and an opened trade survives reload",async({browser})=>{
  test.setTimeout(90000);
  const f=await boardingFixture(),context=await browser.newContext();
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  let releaseAuthentication!:()=>void;
  const authenticationHeld=new Promise<void>(resolve=>{releaseAuthentication=resolve;});
  try{
    const page=await context.newPage();
    await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(page,{role:"buyer"});
    const draft=f.waitCommand("draft");
    const stop=f.serviceHook(async(request,phase)=>{
      if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="draft")await held;
    });
    await confirmOffer(page);
    const id=JSON.parse((await draft).payload).command.trade_id;
    const saving=page.getByRole("dialog",{name:"Create an offer",exact:true});
    await expect(saving.getByRole("button",{name:"Saving draft…"})).toBeDisabled();
    await expect(saving.getByRole("status")).toContainText(/Saving your draft|Waiting for the marketplace/);
    expect(f.calls.submitArk).toBe(0);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button",{name:"Open pending offer"})).toBeEnabled();
    await navigate(page,"Market");
    const viewport=page.viewportSize()!;
    await page.setViewportSize({width:320,height:720});
    const pending=page.getByRole("button",{name:"Open pending offer",exact:true});
    await expect(pending).toBeInViewport({ratio:1});
    expect(await pending.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await pending.click();
    await expect(saving.getByRole("button",{name:"Saving draft…"})).toBeDisabled();
    await page.keyboard.press("Escape");
    await page.setViewportSize(viewport);
    await navigate(page,"Home");
    release();stop();
    await expect.poll(()=>cachedTradesSaved(page)).toBe(true);
    const navigation=page.getByRole("navigation",{name:"Main navigation"});
    await expect(navigation.getByRole("button",{name:"Home",exact:true})).toHaveAttribute("aria-current","page");

    await navigate(page,"Trades");

    await page.locator(`[data-owned-offer="${id}"]`).getByRole("button",{name:"Continue",exact:true}).click();
    const room=page.getByRole("complementary",{name:"Trade room"});
    await expect(room).toBeVisible();
    await navigate(page,"Home");await openSavedTrade(page,id);
    await expect(room).toBeVisible();
    await expect.poll(()=>page.evaluate(()=>history.state?.walletDestination?.trade)).toBe(id);
    let authenticationStarted!:()=>void;
    const authentication=new Promise<void>(resolve=>{authenticationStarted=resolve;});
    const stopAuthentication=f.serviceHook(async(request,phase)=>{
      if(phase==="request"&&request.operation==="authenticate"){authenticationStarted();await authenticationHeld;}
    });
    await page.reload();
    await authentication;
    await expect(room).toBeVisible({timeout:15000});
    await expect.poll(()=>page.evaluate(()=>history.state?.walletDestination?.trade)).toBe(id);
    releaseAuthentication();stopAuthentication();
    await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true",{timeout:30000});
    await expect(room).toBeVisible();
  }finally{release();releaseAuthentication();await context.close();await f.close();}
});

test("saved trades render before the coordinator route answers",async({browser})=>{
  test.setTimeout(90000);
  const f=await boardingFixture(),context=await browser.newContext();
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"Create offer",exact:true}).click();
    const draft=f.waitCommand("draft");await prepareOfferReview(page,{role:"buyer"});await confirmOffer(page);
    const id=JSON.parse((await draft).payload).command.trade_id;
    await expect.poll(()=>page.evaluate(()=>history.state?.walletDestination?.trade)).toBe(id);
    await page.getByRole("button",{name:"Back to your trades",exact:true}).click();
    await expect(page.locator(`[data-owned-offer="${id}"]`)).toBeVisible();
    await expect.poll(()=>cachedTradesSaved(page)).toBe(true);
    await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
    // Every authenticated read is held: only the device's encrypted cache can show the offer.
    let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
    const stop=f.serviceHook(async(request,phase)=>{if(phase==="request"&&["authenticate","authorize","configuration","snapshot","changes","trade","challenge"].includes(request.operation))await held;});
    await unlockWallet(page,false);await navigate(page,"Trades");

    await expect(page.locator(`[data-owned-offer="${id}"]`)).toBeVisible({timeout:15000});
    expect(await page.locator("[data-application]").getAttribute("data-coordinator-connected")).not.toBe("true");
    await expect(page.locator(`[data-owned-offer="${id}"]`)).toContainText("Deposit not locked");
    release();stop();
    await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true",{timeout:30000});
    await expect(page.locator(`[data-owned-offer="${id}"]`)).toBeVisible();
  }finally{await context.close();await f.close();}
});

test("phrase viewing authenticates, closes by keyboard and never repeats onboarding",async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext();
  let release!:()=>void,opening=false;
  const held=new Promise<void>(resolve=>{release=resolve;});
  try{
    await context.route("**/v1/info",async route=>{opening=true;await held;await route.continue().catch(()=>{});});
    const page=await context.newPage(),outbound:string[]=[];
    page.on("request",request=>{if(request.postData())outbound.push(request.postData()!);});
    await page.goto(f.url);const phrase=await createWallet(page);
    await openSettingsSection(page,"recovery");
    await expect.poll(()=>opening).toBe(true);
    const open=page.getByRole("button",{name:"View recovery phrase",exact:false});
    await open.click();await page.getByLabel("Wallet password",{exact:true}).fill("incorrect-password");
    await page.getByRole("button",{name:"Reveal recovery phrase",exact:true}).click();
    await expect(page.getByRole("alert")).toContainText("Incorrect password");
    await expect(page.getByRole("region",{name:"View recovery phrase",exact:true})).toHaveCount(0);
    await page.getByRole("button",{name:"Cancel",exact:true}).click();await expect(open).toBeFocused();
    await open.click();await expect(page.getByLabel("Wallet password",{exact:true})).toHaveValue("");
    await page.getByLabel("Wallet password",{exact:true}).fill(password);
    await page.getByRole("button",{name:"Reveal recovery phrase",exact:true}).click();
    const view=page.getByRole("region",{name:"View recovery phrase",exact:true});
    await expect(view).toBeVisible();
    const words=view.locator("[data-phrase-word]");
    // A concealed grid holds neither the words nor their lengths.
    await expect(words).toHaveCount(0);
    expect(await page.getByLabel("I saved my recovery phrase")).toHaveCount(0);
    await page.getByRole("button",{name:"Show phrase",exact:true}).click();
    await expect(words).toHaveCount(12);
    expect((await words.allInnerTexts()).join(" ")===phrase).toBe(true);
    await page.keyboard.press("Escape");await expect(view).toHaveCount(0);await expect(open).toBeFocused();
    expect(await page.evaluate(text=>document.body.innerText.includes(text),phrase)).toBe(false);
    await open.click();await page.getByLabel("Wallet password",{exact:true}).fill(password);
    await page.getByRole("button",{name:"Reveal recovery phrase",exact:true}).click();
    await page.getByRole("button",{name:"Done",exact:true}).click();await expect(open).toBeFocused();
    expect(outbound.some(body=>body.includes(phrase)||body.includes(password))).toBe(false);
  }finally{release();await context.close();await f.close();}
});

test("lock and worker failure clear revealed words; late old callbacks cannot reopen or lock a replacement",async({browser})=>{
  const context=await browser.newContext();try{
    const page=await context.newPage();await page.addInitScript(()=>{
      const Native=Worker,workers:Worker[]=[],states=new Map<Worker,unknown>();
      window.Worker=class extends Native{constructor(url:string|URL,options?:WorkerOptions){super(url,options);workers.push(this);
        this.addEventListener("message",event=>{const state=event.data.state??event.data.result?.state;if(state?.status==="unlocked")states.set(this,state);});}};
      const app=window as unknown as {replayWallet:(index:number)=>void;failWallet:(index:number)=>void};
      app.replayWallet=index=>{const worker=workers[index];worker.onmessage?.call(worker,new MessageEvent("message",{data:{state:states.get(worker)}}));};
      app.failWallet=index=>{const worker=workers[index];worker.onerror?.call(worker,new ErrorEvent("error",{message:"fixture worker stopped"}));};
    });
    await page.goto("/");const phrase=await createWallet(page);
    async function reveal(){await openSettingsSection(page,"recovery");
      await page.getByRole("button",{name:"View recovery phrase",exact:false}).click();
      await page.getByLabel("Wallet password",{exact:true}).fill(password);await page.getByRole("button",{name:"Reveal recovery phrase",exact:true}).click();
      await expect(page.getByRole("region",{name:"View recovery phrase",exact:true})).toBeVisible();}
    await reveal();await page.getByRole("button",{name:"Show phrase",exact:true}).click();
    await page.getByRole("dialog").getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(page.getByRole("heading",{name:"Welcome back."})).toBeVisible();
    // The retained worker is locked: a replayed unlocked snapshot cannot reopen it.
    await page.evaluate(()=>(window as unknown as {replayWallet:(index:number)=>void}).replayWallet(0));
    await expect(page.getByRole("heading",{name:"Welcome back."})).toBeVisible();
    expect(await page.locator("input").evaluateAll((inputs,value)=>inputs.some(input=>(input as HTMLInputElement).value===value),phrase)).toBe(false);
    await unlockWallet(page);await expect(page.getByRole("region",{name:"View recovery phrase",exact:true})).toHaveCount(0);
    await reveal();
    // A failed current worker stops the session and is terminated.
    await page.evaluate(()=>(window as unknown as {failWallet:(index:number)=>void}).failWallet(0));
    await expect(page.getByRole("heading",{name:"Welcome back."})).toBeVisible();
    expect(await page.locator("input").evaluateAll((inputs,value)=>inputs.some(input=>(input as HTMLInputElement).value===value),phrase)).toBe(false);
    await unlockWallet(page);await expect(page.getByRole("region",{name:"View recovery phrase",exact:true})).toHaveCount(0);
    // The terminated worker's late callbacks cannot reopen or lock its replacement.
    await page.evaluate(()=>{(window as unknown as {replayWallet:(index:number)=>void}).replayWallet(0);(window as unknown as {failWallet:(index:number)=>void}).failWallet(0);});
    await expect(page.getByRole("heading",{name:"Settings",exact:true})).toBeVisible();
    await openSettingsSection(page,"recovery");
    await page.getByRole("button",{name:"View recovery phrase",exact:false}).click();
    await expect(page.getByLabel("Wallet password",{exact:true})).toHaveValue("");
  }finally{await context.close();}
});

test("create, encrypted persistence, wrong-password refusal and one active wallet tab", async ({
  browser,
}) => {
  const f=await boardingFixture(),context = await browser.newContext();
  try{
  const page = await context.newPage();
  const leaks: string[] = [];
  page.on("request", (request) => {
    if (request.postData()) leaks.push(request.postData()!);
  });
  await page.goto(f.url);
  await createWallet(page);
  const actor = await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("arket.v3.mutinynet:arket-local-v1.vault");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject();
    });
    const vault = await new Promise<Record<string, unknown>>((resolve) => {
      const req = db.transaction("vault").objectStore("vault").get("current");
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    return {
      accountID: vault.accountID,
      keys: Object.keys(vault),
      ciphertext: vault.ciphertext instanceof ArrayBuffer,
    };
  });
  expect(actor.ciphertext).toBe(true);
  expect(actor.keys.sort()).toEqual(
    [
      "accountID",
      "ciphertext",
      "format",
      "iterations",
      "iv",
      "network",
      "salt",
    ].sort(),
  );
  // A new tab takes the single writer from an idle tab: the first tab locks
  // itself and the second opens the same wallet, never two writers at once.
  const peer = await context.newPage();
  await peer.goto(f.url);
  await expect(peer.locator("[data-application].is-unlocked")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Welcome back." })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("arket.v3.mutinynet:arket-local-v1.reload"))).not.toBeNull();
  await page.bringToFront();
  await expect.poll(()=>page.evaluate(()=>document.visibilityState)).toBe("visible");
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));
  await expect(page.locator("[data-application].is-unlocked")).toBeVisible();
  await expect(peer.getByRole("heading", { name: "Welcome back." })).toBeVisible();
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  await peer.close();
  await page
    .getByLabel("Wallet password", { exact: true })
    .fill("wrong-password");
  await page
    .getByRole("button", { name: "Unlock wallet", exact: true })
    .click();
  await expect(page.getByRole("alert")).toContainText("Incorrect password");
  await unlockWallet(page);
  await page.reload();
  await expect(page.locator("[data-application].is-unlocked")).toBeVisible();
  await expect(page.getByLabel("Wallet password",{exact:true})).toBeHidden();
  expect(leaks.some((body) => body.includes(password))).toBe(false);
  expect(leaks.some((body) => body.includes(String(actor.accountID)))).toBe(
    false,
  );
  }finally{await context.close();await f.close();}
});

test("a fresh browser restores the same identity; plaintext is never sent to a server", async ({
  browser,
}) => {
  const original = await browser.newContext();
  const restored = await browser.newContext();
  const page = await original.newPage();
  await page.goto("/");
  await page
    .getByRole("button", { name: "Create wallet", exact: true })
    .click();
  const phrase = await readRecoveryPhrase(page);
  // Runtime-only random words; no phrase, DOM snapshot or backup is written as an artifact.
  await page.getByLabel("I saved my recovery phrase").check();
  await page.getByRole("button",{name:"Continue",exact:true}).click();
  await page.getByLabel("Choose a wallet password").fill(password);
  await page.getByRole("button",{name:"Save and open wallet",exact:true}).click();
  await expect(page.getByRole("region", { name: "Ark wallet" })).toBeVisible();
  // Wallet opening deliberately leaves the marketplace disconnected.
  await navigate(page,"Market");
  await expect(
    page.locator("[data-application][data-coordinator-connected=true]"),
  ).toBeVisible();
  // The current UI proves a restore by the authenticated vault behind it:
  // the same phrase and password unlock the same wallet, and revealing the
  // phrase re-authenticates against that same vault. (No settings companion
  // card exists any more; identity material never leaves the device.)
  await page
    .getByRole("button", { name: "Lock wallet", exact: true })
    .first()
    .click();
  const peer = await restored.newPage();
  const outbound: string[] = [];
  peer.on("request", (req) => {
    if (req.postData()) outbound.push(req.postData()!);
  });
  await peer.goto("/");
  await peer
    .getByRole("button", { name: "Restore wallet", exact: true })
    .click();
  await enterRestorePhrase(peer, phrase);
  await peer.getByLabel("Choose a wallet password").fill(password);
  await peer.getByRole("button", { name: "Restore my wallet" }).click();
  await expect(peer.getByRole("region", { name: "Ark wallet" })).toBeVisible();
  const revealPeer=async()=>{
    await navigate(peer,"Settings");
    await openSettingsSection(peer,"recovery");
    await peer.getByRole("button",{name:"View recovery phrase",exact:false}).first().click();
    await peer.getByLabel("Wallet password",{exact:true}).fill(password);
    await peer.getByRole("button",{name:"Reveal recovery phrase",exact:true}).click();
    const view=peer.getByRole("region",{name:"View recovery phrase",exact:true});
    await expect(view).toBeVisible();
    await peer.getByRole("button",{name:"Show phrase",exact:true}).click();
    const revealed=(await view.locator("[data-phrase-word]").allInnerTexts()).join(" ");
    await peer.getByRole("button",{name:"Done",exact:true}).click();
    return revealed;
  };
  expect(await revealPeer()).toBe(phrase);
  expect(outbound.some((body) => body.includes(phrase))).toBe(false);
  await peer.reload();
  await unlockWallet(peer);
  expect(await revealPeer()).toBe(phrase);
  await original.close();
  await restored.close();
});

test("wallet lock timing persists and reload does not restart its idle deadline",async({browser})=>{
  const context=await browser.newContext({viewport:{width:390,height:844}});
  try{
    // Keep real navigation timing. Playwright's full clock mock supplies no
    // navigation entries, so it cannot exercise the reload-only handoff.
    await context.addInitScript(()=>{
      const now=Date.now.bind(Date);
      Date.now=()=>now()+Number(sessionStorage.getItem("fixture-clock-offset")??0);
    });
    const page=await context.newPage();
    await page.goto("/");
    await createWallet(page);
    await openSettingsSection(page,"lock");
    const timing=page.getByLabel("Lock after",{exact:true});
    await timing.selectOption("5");
    await page.evaluate(()=>sessionStorage.setItem("fixture-clock-offset",String(4*60_000)));
    await page.reload();
    const shell=page.locator("[data-application].is-unlocked");
    await expect(shell).toBeVisible();
    await page.evaluate(()=>{
      sessionStorage.setItem("fixture-clock-offset",String(301_000));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
    await unlockWallet(page);
    await openSettingsSection(page,"lock");
    await expect(timing).toHaveValue("5");
    await timing.selectOption("0");
    await page.evaluate(()=>{
      sessionStorage.setItem("fixture-clock-offset",String(2*60*60_000));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await expect(shell).toBeVisible();
    await page.getByRole("button",{name:"Lock wallet",exact:true}).first().click();
    await page.reload();
    await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
  }finally{await context.close();}
});
