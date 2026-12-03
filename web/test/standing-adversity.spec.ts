import {takeOffer} from "./helpers";
import { test, expect, type Page } from "@playwright/test";
import {deriveKeys,tradeIdentity} from "../src/wallet/keys";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { confirmOffer,prepareOfferReview, confirmTradeAction } from "../../scripts/live-browser";
import { workerFaultScript, createWallet, connectWallet, navigate, unlockWallet } from "./helpers";
import {writeFile,rm} from "node:fs/promises";

// The remaining reputation adversity, through the real browser → worker →
// Go coordinator stack: a crash between the coordinator's issuance and the
// local encrypted commit, a reload/unlock interrupting a pending claim, and
// two accounts in one browser while one claim stays pending. Exact signed
// bytes are preserved, accounts stay isolated, a second issuance is
// impossible, and ordinary payments never wait on reputation.

type StandingCall = { account: number; path: string; status?: number; commandId?: string; payload?: string; actor?: string; signature?: string };

const vaultRows = (page: Page, prefix: string) => page.evaluate(async prefix => {
  const names: string[] = [];
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("arket.v2.vault:mutinynet:arket-local-v1", 1);
    req.onsuccess = () => {
      const db = req.result;
      const cursor = db.transaction("vault").objectStore("vault").openCursor(IDBKeyRange.bound(prefix, prefix + "\uffff"));
      cursor.onsuccess = () => {
        if (cursor.result) { names.push(String(cursor.result.key)); cursor.result.continue(); }
        else { db.close(); resolve(); }
      };
      cursor.onerror = () => { db.close(); reject(cursor.error); };
    };
    req.onerror = () => reject(req.error);
  });
  return names;
}, prefix);

const putVaultRow = (page: Page, key: string, value: number[]) => page.evaluate(async ([key, value]: [string, number[]]) => {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("arket.v2.vault:mutinynet:arket-local-v1", 1);
    req.onsuccess = () => {
      const db = req.result, tx = db.transaction("vault", "readwrite");
      tx.objectStore("vault").put(Uint8Array.from(value), key);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = tx.onerror = () => { db.close(); reject(tx.error); };
    };
    req.onerror = () => reject(req.error);
  });
}, [key, value] as [string, number[]]);

const readVaultRow = (page: Page, key: string) => page.evaluate(async key => {
  return await new Promise<number[] | undefined>((resolve, reject) => {
    const req = indexedDB.open("arket.v2.vault:mutinynet:arket-local-v1", 1);
    req.onsuccess = () => {
      const db = req.result, get = db.transaction("vault").objectStore("vault").get(key);
      get.onsuccess = () => { const value = get.result as Uint8Array | undefined; db.close(); resolve(value ? Array.from(value) : undefined); };
      get.onerror = () => { db.close(); reject(get.error); };
    };
    req.onerror = () => reject(req.error);
  });
}, key);

const accountKeys=new WeakMap<Page,ReturnType<typeof deriveKeys>>();
const owns=(page:Page,command:{actor:string;trade_id:string})=>{const keys=accountKeys.get(page);return !!keys&&tradeIdentity(keys,command.trade_id).actor===command.actor;};
function standingMonitor(f:Awaited<ReturnType<typeof boardingFixture>>,page:Page,account:number){
 const calls:StandingCall[]=[],byID=new Map<string,StandingCall>();
 f.serviceHook(async(request,phase)=>{
  if(!["command","receipt"].includes(request.operation))return;
  const command=JSON.parse(request.payload).command;if(command?.action!=="standing"||!owns(page,command))return;
  let call=byID.get(request.id);
  if(phase==="request"&&!call){call={account,path:request.operation,commandId:command.command_id,payload:command.payload,actor:command.actor};byID.set(request.id,call);calls.push(call);}
  if(phase==="delivered"&&call){const result=await f.commandResult(command);call.status=200;call.signature=result.standing?.signature;}
 });return calls;
}

const badge = (page: Page) => page.locator("[data-standing]");

async function recoverStanding(page: Page, text: string) {
  // A terminal trade observed after unlock routes to the same claim owner;
  // the explicit retry is the visible fallback, not a second mechanism.
  await expect(badge(page)).toHaveText(text, { timeout: 45000 }).catch(async () => {
    await page.getByRole("button", { name: "Retry reputation", exact: true }).click();
    await expect(badge(page)).toHaveText(text, { timeout: 45000 });
  });
}

async function openFunded(page: Page, f: Awaited<ReturnType<typeof boardingFixture>>) {
  await page.goto(f.url);
  const keys=deriveKeys(await createWallet(page));accountKeys.set(page,keys);page.context().once("close",()=>{keys.coordination.fill(0);keys.recovery.fill(0);keys.lifecycles.fill(0);});
  await connectWallet(page);
  await page.getByRole("button", { name: "Receive", exact: true }).click();
  const address = (await page.locator("[data-receive-panel] [data-receive-code]").textContent())!;
  await f.fundVirtual(ArkAddress.decode(address).pkScript, 400000, 1200);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-wallet-balance]")).toContainText("400,000");
  await navigate(page, "Market");
  await expect(badge(page)).toHaveText("Reputation New");
}

async function runTrade(maker: Page, taker: Page) {
  await navigate(maker, "Market");
  await maker.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
  await prepareOfferReview(maker, { role: "seller" });
  await confirmOffer(maker);
  const room = maker.locator("[data-trade-id]");
  await expect(room).toHaveAttribute("data-trade-state", "draft");
  const id = (await room.getAttribute("data-trade-id"))!;
  await maker.getByRole("button", { name: "Lock 5,000 sats and publish offer", exact: true }).click();
  await maker.getByRole("dialog").getByRole("button", { name: /^Lock [\d,]+ sats to escrow$/, exact: true }).click();
  await expect(room).toHaveAttribute("data-trade-state", "listed", { timeout: 30000 });
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await takeOffer(taker);
  await expect(taker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", /^(matched|funded)$/);
  await expect(room).toHaveAttribute("data-locked-outputs", "2", { timeout: 30000 });
  await confirmTradeAction(maker,"Lock 100,000 sats");
  await expect(maker.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
  await taker.getByRole("button", { name: /^I've sent / }).click();
    await taker.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
  await expect(maker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", "payment_sent");
  await confirmTradeAction(maker, "Release Bitcoin");
  await expect(maker.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", "completed", { timeout: 30000 });
  return id;
}

// The storage-commit interruption for a claim: the coordinator issued the
// replacement, but the browser died before persisting anything — first
// without the command receipt, then with only that receipt landed. Both
// windows recover through the same durable owner: the exact signed command,
// one issuance, no second grant.
for(const scenario of ["before the receipt write","after the receipt write","same session before pending write","same session after receipt write"] as const)
test(`standing: recovery state ${scenario} restores the one issuance without a second command`, async ({ browser }) => {
  test.setTimeout(300000);
  const f = await boardingFixture();
  const viewport = { width: 1440, height: 900 };
  const makerContext = await browser.newContext({ viewport }), takerContext = await browser.newContext({ viewport });
  const errors: string[] = [];
  const faultFile=new URL("../dist/worker-standing-interruption.js",import.meta.url);
  try {
    const maker = await makerContext.newPage(), taker = await takerContext.newPage();
    for (const page of [maker, taker]) page.on("pageerror", error => errors.push(error.message));
    const uninterrupted=scenario.startsWith("same session");
    if(scenario !== "before the receipt write"){
      // Abort the real encrypted commit, after sendReceipt has persisted the
      // coordinator receipt. No rows are fabricated or rolled back by the test.
      const fault=`const originalPut=IDBObjectStore.prototype.put;let failed=false;
IDBObjectStore.prototype.put=function(value,key){
 if(this.name==="vault"&&typeof key==="string"&&key.startsWith("secret:standing:${scenario==="same session before pending write"?"pending":"pass"}:")&&(${!uninterrupted}||!failed)){
  failed=true;self.postMessage({standingCommitAborted:true});
  this.transaction.abort();throw new DOMException("Fixture standing commit interruption","AbortError");
 }
 return originalPut.call(this,value,key);
};\n`;
      await writeFile(faultFile,workerFaultScript(fault));
      // Serve a real local worker, preserving Chromium's local-network checks.
      // Only this profile's first worker receives the storage fault.
      await makerContext.addInitScript(()=>{
        const Original=Worker;
        window.Worker=class extends Original{constructor(url:string|URL,options?:WorkerOptions){
          const inject=!sessionStorage.getItem("fixture-standing-interruption");
          sessionStorage.setItem("fixture-standing-interruption","1");
          const script=new URL("/worker-standing-interruption.js",location.origin);
          script.searchParams.set("entry",new URL(String(url),location.href).href);
          super(inject?script:url,options);
          this.addEventListener("message",event=>{if(event.data?.standingCommitAborted)(window as unknown as {standingCommitAborted:number}).standingCommitAborted=((window as unknown as {standingCommitAborted?:number}).standingCommitAborted??0)+1;});
        }};
      });
    }
    await openFunded(maker, f); await openFunded(taker, f);
    const calls = standingMonitor(f,maker,0);
    let committed: Record<string, unknown> | undefined, first = true, hold = false;
    f.serviceHook(async(request,phase)=>{
      if(!["command","receipt"].includes(request.operation))return;
      const command=JSON.parse(request.payload).command;if(command?.action!=="standing"||!owns(maker,command))return;
      if(hold)return false;
      if(request.operation==="command"&&phase==="reply"&&first){first=false;committed=await f.commandResult(command);if(scenario==="before the receipt write"){hold=true;return false;}}
    });
    const trade = await runTrade(maker, taker);
    await navigate(maker, "Market");
    if(uninterrupted){
      await expect(badge(maker)).toHaveText("Reputation New · 1",{timeout:30000});
      expect(await maker.evaluate(()=>(window as unknown as {standingCommitAborted?:number}).standingCommitAborted)).toBe(1);
      expect(calls).toHaveLength(1);
      expect(await vaultRows(maker,`secret:standing:pending:${trade}:`)).toEqual([]);
      expect(await vaultRows(maker,`secret:standing:redeemed:${trade}:`)).toEqual([]);
      expect(await vaultRows(maker,`secret:standing:done:${trade}:`)).toHaveLength(1);
      expect(errors).toEqual([]);
      return;
    }
    await expect(maker.getByRole("button", { name: "Retry reputation", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(badge(maker)).toHaveText(`Reputation pending · trade ${trade.slice(-6)}`);
    await expect.poll(()=>calls.length).toBe(1);
    expect(await vaultRows(maker,`secret:standing:pending:${trade}:`)).toHaveLength(1);
    expect(await vaultRows(maker,`secret:standing:redeemed:${trade}:`)).toHaveLength(1);
    expect(await vaultRows(maker,`secret:standing:done:${trade}:`)).toHaveLength(0);
    await maker.reload();
    if (scenario === "before the receipt write") {
      await unlockWallet(maker); await navigate(maker, "Market");
      hold = false;
      await recoverStanding(maker, "Reputation New · 1");
      expect(calls.filter(call => call.path === "command")).toHaveLength(1);
      const delivered = calls.filter(call => call.path === "receipt" && call.status === 200);
      expect(delivered).toHaveLength(1);
      expect(delivered[0]!.commandId).toBe(calls[0]!.commandId);
      expect(delivered[0]!.payload).toBe(calls[0]!.payload);
      expect(delivered[0]!.signature).toBe((committed as { standing?: { signature?: string } })?.standing?.signature);
    } else {
      await unlockWallet(maker); await navigate(maker, "Market");
      await recoverStanding(maker, "Reputation New · 1");
      // The persisted receipt alone restores the pass: no standing request
      // left the browser, and no second issuance can exist.
      expect(calls).toHaveLength(1);
    }
    // The durable working rows resolved to the one disposition.
    expect(await vaultRows(maker, `secret:standing:pending:${trade}:`)).toEqual([]);
    expect(await vaultRows(maker, `secret:standing:redeemed:${trade}:`)).toEqual([]);
    expect((await vaultRows(maker, `secret:standing:done:${trade}:`)).length).toBe(1);
    await expect(badge(taker)).toHaveText("Reputation New · 1", { timeout: 30000 });
    expect(errors).toEqual([]);
  } finally {
    await makerContext.close(); await takerContext.close(); await f.close();await rm(faultFile,{force:true});
  }
});

test("standing: reload and unlock during a pending claim keep the exact request and ordinary payments independent", async ({ browser }) => {
  test.setTimeout(300000);
  const f = await boardingFixture();
  const viewport = { width: 1440, height: 900 };
  const makerContext = await browser.newContext({ viewport }), takerContext = await browser.newContext({ viewport });
  const errors: string[] = [];
  try {
    const maker = await makerContext.newPage(), taker = await takerContext.newPage();
    for (const page of [maker, taker]) page.on("pageerror", error => errors.push(error.message));
    await openFunded(maker, f); await openFunded(taker, f);
    const calls = standingMonitor(f,maker,0);
    let committed: string | undefined, delivered = false;
    f.serviceHook(async(request,phase)=>{if(phase!=="reply"||request.operation!=="command")return;const command=JSON.parse(request.payload).command;if(command?.action!=="standing"||!owns(maker,command)||delivered)return;delivered=true;committed=(await f.commandResult(command)).standing?.signature;return false;});
    const trade = await runTrade(maker, taker);
    await navigate(maker, "Market");
    await expect(maker.getByRole("button", { name: "Retry reputation", exact: true })).toBeVisible({ timeout: 30000 });
    await expect(badge(maker)).toHaveText(`Reputation pending · trade ${trade.slice(-6)}`);
    await expect.poll(()=>calls.length).toBe(1);
    const original = calls[0]!;

    // Ordinary payments do not wait on marketplace reputation: a plain Ark
    // send completes while the claim stays pending.
    await navigate(maker, "Home");
    await navigate(taker, "Home");
    await taker.getByRole("button", { name: "Receive", exact: true }).click();
    const takerAddress = (await taker.locator("[data-receive-panel] [data-receive-code]").textContent())!;
    await taker.keyboard.press("Escape");
    const sent = f.calls.submitArk;
    await maker.getByRole("button", { name: "Send", exact: false }).click();
    await maker.getByLabel("Recipient").fill(takerAddress);
    await maker.getByLabel("Amount in sats").fill("1000");
    await maker.getByRole("button", { name: "Review payment", exact: true }).click();
    await maker.getByRole("button", { name: "Send 1000 sats", exact: true }).click();
    await expect(maker.getByRole("heading", { name: "Bitcoin sent", exact: true })).toBeVisible({ timeout: 30000 });
    expect(f.calls.submitArk).toBeGreaterThan(sent);
    await navigate(maker, "Market");
    await expect(maker.getByRole("button", { name: "Retry reputation", exact: true })).toBeVisible();

    // Reload and unlock interrupt the pending claim; the saved blind and the
    // exact signed command survive and replay once, to the same issuance.
    await maker.reload();
    await unlockWallet(maker); await navigate(maker, "Market");
    await recoverStanding(maker, "Reputation New · 1");
    expect(calls).toHaveLength(2);
    const replay = calls[1]!;
    expect(replay.commandId).toBe(original.commandId);
    expect(replay.payload).toBe(original.payload);
    expect(replay.actor).toBe(original.actor);
    expect(replay.status).toBe(200);
    expect(replay.signature).toBe(committed);
    expect(await vaultRows(maker, `secret:standing:pending:${trade}:`)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await makerContext.close(); await takerContext.close(); await f.close();
  }
});

test("standing: a pending claim stays isolated across browser contexts and foreign stored rows", async ({ browser }) => {
  test.setTimeout(420000);
  const f = await boardingFixture();
  const viewport = { width: 1440, height: 900 };
  const contexts = [await browser.newContext({ viewport }), await browser.newContext({ viewport }), await browser.newContext({ viewport })];
  const errors: string[] = [];
  try {
    const [a, b, c] = await Promise.all(contexts.map(context => context.newPage())) as [Page, Page, Page];
    for (const page of [a, b, c]) page.on("pageerror", error => errors.push(error.message));
    await openFunded(a, f); await openFunded(b, f); await openFunded(c, f);
    const aCalls = standingMonitor(f,a,0), bCalls = standingMonitor(f,b,1), cCalls = standingMonitor(f,c,2);
    let holdClaim = true;
    // Keep this account's reply unavailable for the whole isolation check.
    // Dropping only the first reply lets the normal automatic retry complete
    // during B/C's trade, turning the pending-state assertion into a race.
    f.serviceHook(async(request,phase)=>{if(phase!=="reply"||!["command","receipt"].includes(request.operation)||!holdClaim)return;const command=JSON.parse(request.payload).command;if(command?.action==="standing"&&owns(a,command))return false;});
    const first = await runTrade(a, b);
    await expect(badge(a)).toHaveText(`Reputation pending · trade ${first.slice(-6)}`,{timeout:30000});
    await expect(badge(b)).toHaveText("Reputation New · 1", { timeout: 30000 });
    await expect.poll(()=>aCalls.length).toBe(1);
    const aAccount = (await vaultRows(a, "secret:standing:pending:"))[0]!.split(":").at(-1)!;
    const aPending = await readVaultRow(a, `secret:standing:pending:${first}:${aAccount}`);
    expect(aPending).toBeTruthy();

    // While account A's claim stays unresolved, account B presents its earned
    // pass as maker and fresh account C admits as New — the same mandatory
    // path, never blocked by another account's pending update.
    await runTrade(b, c);
    await expect(badge(b)).toHaveText("Reputation New · 2", { timeout: 30000 });
    await expect(badge(c)).toHaveText("Reputation New · 1", { timeout: 30000 });
    await expect(badge(a)).toHaveText(`Reputation pending · trade ${first.slice(-6)}`);

    // Every standing request stays actor-bound: A's blind travels only under
    // A's actor, and each actor under one account only.
    const aBlinded = JSON.parse(aCalls[0]!.payload!).blinded as string;
    for (const calls of [bCalls, cCalls])
      expect(calls.some(call => JSON.parse(call.payload!).blinded === aBlinded)).toBe(false);
    const actorAccounts = new Map<string, Set<number>>();
    for (const call of [...aCalls, ...bCalls, ...cCalls]) {
      const accounts = actorAccounts.get(call.actor!) ?? new Set<number>();
      accounts.add(call.account); actorAccounts.set(call.actor!, accounts);
    }
    for (const [actor, accounts] of actorAccounts)
      expect(accounts.size, `actor ${actor} served multiple accounts`).toBe(1);

    // Coexisting account rows in one profile are invisible to this account's
    // owner and survive its recovery untouched.
    const foreign = `not-this-account-${aAccount.slice(0, 8)}`;
    await putVaultRow(a, `secret:standing:pending:${first}:${foreign}`, aPending!);
    await a.reload();
    await unlockWallet(a); await navigate(a, "Market");
    holdClaim = false;
    await recoverStanding(a, "Reputation New · 1");
    expect(aCalls.length).toBeGreaterThanOrEqual(2);
    for (const retry of aCalls.slice(1)) {
      expect(retry.commandId).toBe(aCalls[0]!.commandId);
      expect(retry.payload).toBe(aCalls[0]!.payload);
    }
    expect(await readVaultRow(a, `secret:standing:pending:${first}:${foreign}`)).toEqual(aPending);
    expect(await vaultRows(a, `secret:standing:pending:${first}:`)).toEqual([
      `secret:standing:pending:${first}:${foreign}`,
    ]);
    // Each profile holds only its own account's standing rows.
    for (const [page, account] of [[a, aAccount], [b, undefined], [c, undefined]] as Array<[Page, string | undefined]>) {
      const rows = await vaultRows(page, "secret:standing:");
      const suffixes = new Set(rows.map(row => row.split(":").at(-1)!).filter(suffix => !suffix.startsWith("not-this-account")));
      expect(suffixes.size).toBeLessThanOrEqual(1);
      if (account) expect(suffixes.has(account)).toBe(true);
    }
    expect(errors).toEqual([]);
  } finally {
    for (const context of contexts) await context.close();
    await f.close();
  }
});
