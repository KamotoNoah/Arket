import {observeWallet,walletState} from "../../scripts/live-lightning";
import {chooseReceiveFormat,confirmOffer,prepareOfferReview,openSettingsSection,openDisclosure,navigate} from "../../scripts/live-browser";
import {receiveArkAddress,createWallet,restoreWallet,unlockWallet,configureRecovery,password} from "./helpers";
import { test, expect } from "@playwright/test";
import { ArkAddress, DefaultVtxo, HDDescriptorProvider, InMemoryWalletRepository, deriveDescriptorLeafPubKey } from "@arkade-os/sdk";
import {deriveKeys} from "../src/wallet/keys";
import { boardingFixture } from "./boarding-fixture";
import { relayFixture } from "./relay-fixture";
import { uiCapture } from "./ui-review";
import {recoveryBundle} from "../src/wallet/recovery";

test("welcome and locked views do not load the wallet worker before authorization",async({browser})=>{
  const context=await browser.newContext();
  try{
    const page=await context.newPage();let starts=0;
    page.on("worker",()=>{starts++;});
    await page.goto("/");
    await expect(page.getByRole("heading",{name:"Trade bitcoin. Keep your keys."})).toBeVisible();
    expect(starts).toBe(0);
    // Count uncompressed JS so this also catches regressions behind a proxy.
    const scripts=await page.evaluate(()=>performance.getEntriesByType("resource")
      .filter(entry=>entry.name.endsWith(".js"))
      .reduce((total,entry)=>total+(entry as PerformanceResourceTiming).decodedBodySize,0));
    expect(scripts).toBeGreaterThan(0);
    expect(scripts).toBeLessThan(400*1024);
    await createWallet(page);
    expect(starts).toBe(1);
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await page.reload();
    await expect(page.getByRole("heading",{name:"Welcome back."})).toBeVisible();
    expect(starts).toBe(1);
    await unlockWallet(page);
    expect(starts).toBe(2);
  }finally{await context.close();}
});

test("offer review prepares trading in place without optional recovery services",async({browser})=>{
  const a=await relayFixture(),b=await relayFixture(),f=await boardingFixture({recoveryRelays:[a.url,b.url]}),context=await browser.newContext();
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await page.keyboard.press("Escape");
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    b.disconnectOnRead=true;
    await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
    await expect(dialog.getByRole("button",{name:"Prepare trading",exact:true})).toHaveCount(0);
    await prepareOfferReview(page);await confirmOffer(page);
    await expect(page.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true})).toBeVisible();
    expect(f.calls.submitArk+f.calls.register).toBe(0);
    await uiCapture(page,"trade-setup","review-prepared-in-place");
  }finally{await context.close();await f.close();await a.close();await b.close();}
});

for (const width of [1440, 390]) test(`wallet opens automatically with usable receiving and no setup dashboard: ${width}`, async ({ browser }) => {
  const a = await relayFixture(), b = await relayFixture();
  const f = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const context = await browser.newContext({ viewport: { width, height: width === 1440 ? 900 : 844 } });
  const claims: string[] = [];
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer"&&JSON.parse(request.payload).command.action==="claim")claims.push(request.payload);});
  try {
    const page = await context.newPage(); await page.goto(f.url); await createWallet(page); await navigate(page, "Home");
    await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await expect(page.locator("[data-wallet-balance]")).toContainText("0");
    await expect(page.getByRole("button", { name: "Connect to Mutinynet", exact: true })).toHaveCount(0);
    expect(claims).toHaveLength(0);
    expect(f.calls.bitcoin).toBe(0);
    await uiCapture(page, `automatic/${width}`, "wallet-ready");
    await page.getByRole("button", { name: "Receive", exact: true }).click();
    const receive = page.getByRole("dialog", { name: "Receive Bitcoin", exact: true });
    const address = receiveArkAddress((await receive.locator("[data-receive-code]").textContent())!);
    await expect(receive.getByRole("button", { name: "Copy payment request", exact: true })).toBeInViewport({ ratio: 1 });
    await f.fundVirtual(ArkAddress.decode(address).pkScript, 42000);
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await chooseReceiveFormat(receive,"Bitcoin");
    await expect(receive.locator("[data-receive-code]")).toContainText("bitcoin:tb1");
    await expect(receive.getByRole("button", { name: "Check backups again", exact: true })).toHaveCount(0);
    await uiCapture(page, `automatic/${width}`, "bitcoin-receiving");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
    expect(claims).toHaveLength(0);
    expect(f.calls.register).toBe(0); expect(f.calls.submitArk).toBe(0);
  } finally { await context.close(); await f.close(); await a.close(); await b.close(); }
});

test("optional backup failure preserves wallet navigation and service drafts", async ({ browser }) => {
  const a=await relayFixture(),b=await relayFixture(),f=await boardingFixture({recoveryRelays:[a.url,b.url]});
  const context=await browser.newContext({viewport:{width:390,height:844}});
  try {
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    await configureRecovery(page,[a.url,b.url]);
    b.disconnectOnRead=true;b.disconnect();
    await openSettingsSection(page,"recovery");
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
    await expect(page.getByText("A recovery service is unavailable",{exact:true}).filter({visible:true})).toBeVisible();
    const draft=page.getByLabel("Backup service address 1",{exact:true});await draft.fill("wss://draft.example");
    await navigate(page,"Home");
    await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await expect(page.getByText("A recovery service is unavailable",{exact:true}).filter({visible:true})).toHaveCount(0);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    await expect(page.getByRole("dialog").locator("[data-receive-code]")).toBeVisible();
    await page.keyboard.press("Escape");await navigate(page,"Settings");await openSettingsSection(page,"recovery");await openDisclosure(page,"Advanced recovery service addresses");await expect(draft).toHaveValue("wss://draft.example");
    b.disconnectOnRead=false;await draft.fill(a.url);
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    expect(f.calls.register+f.calls.submitArk+f.calls.bitcoinBroadcast).toBe(0);
    for(const request of f.bitcoinRequests)expect(request).toMatch(/^GET \/api\/(blocks|address\/[a-z0-9]+\/utxo)$/);
  } finally {await context.close();await f.close();await a.close();await b.close();}
});

test("phrase restoration discovers HD funds independently of unavailable replicas", async ({browser}) => {
  test.setTimeout(60000);
  const a = await relayFixture(), b = await relayFixture();
  const f = await boardingFixture({recoveryRelays: [a.url, b.url]});
  const original = await browser.newContext(), restored = await browser.newContext({viewport: {width: 390, height: 844}});
  let claims = 0;
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer"&&JSON.parse(request.payload).command.action==="claim")claims++;});
  try {
    const page = await original.newPage(); await page.goto(f.url);
    const phrase = await createWallet(page); await navigate(page, "Home");
    await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    const keys = deriveKeys(phrase);
    try {
      const hd = await HDDescriptorProvider.create(keys.bitcoin, new InMemoryWalletRepository());
      const script = new DefaultVtxo.Script({pubKey: deriveDescriptorLeafPubKey(hd.materializeDescriptorAt(3)),
        serverPubKey: Uint8Array.from(Buffer.from(f.info.signerPubkey.slice(2), "hex")), csvTimelock: {type: "seconds", value: 2048n}});
      await f.fundVirtual(script.pkScript, 42000);
    } finally { keys.recovery.fill(0); keys.lifecycles.fill(0); keys.coordination.fill(0); }
    b.disconnectOnRead = true; b.disconnect();
    const peer = await restored.newPage(); await peer.goto(f.url); await restoreWallet(peer, phrase,true); await navigate(peer, "Home");
    // Automatic discovery completion is the marker commit: the balance caption
    // changes only after the read-only pass finished. Reopening mid-scan would
    // resume an interrupted pass, not duplicate a finished one, so wait for
    // completion before measuring whether the reopen repeats Bitcoin reads.
    await expect(peer.getByText("Available balance",{exact:true})).toBeVisible({timeout:30000});
    await expect(peer.locator("[data-wallet-balance]")).toContainText("42,000", {timeout: 30000});
    await expect(peer.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await expect(peer.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    await expect(peer.getByText("A recovery service is unavailable",{exact:true}).filter({visible:true})).toHaveCount(0);
    // Optional background copies may query a relay; neither is awaited for discovery.
    await uiCapture(peer,"automatic/restore","funds-found-replica-unavailable",true);
    const scans=f.calls.boardingProbes;
    await peer.reload();await unlockWallet(peer);await navigate(peer,"Home");
    await expect(peer.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await expect(peer.locator("[data-wallet-balance]")).toContainText("42,000");
    expect(f.calls.boardingProbes).toBe(scans);
    expect(claims).toBe(0);
    expect(f.calls.register).toBe(0); expect(f.calls.submitArk).toBe(0);
  } finally { await original.close(); await restored.close(); await f.close(); await a.close(); await b.close(); }
});

test("Home excludes small change until the wallet combines it in one automatic renewal", async ({browser}) => {
  const a = await relayFixture(), b = await relayFixture(), f = await boardingFixture({recoveryRelays: [a.url, b.url]});
  const context = await browser.newContext({viewport: {width: 390, height: 844}});
  await observeWallet(context);
  // Hold exit capture and the renewal tip read until Home has shown the initial balance.
  let releaseReads!:()=>void;
  const reads=new Promise<void>(resolve=>{releaseReads=resolve;});
  await context.route(/\/api\/(?:blocks|tx\/[^/]+\/hex)$/,async route=>{await reads;await route.continue().catch(()=>{});});
  try {
    const page = await context.newPage(); await page.goto(f.url); await createWallet(page); await navigate(page, "Home");
    await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    const address=(await walletState(page)).address!;
    const script = ArkAddress.decode(address).pkScript;
    f.quietHints(true);
    await f.fundVirtual(script, 134793);
    const small = await f.fundVirtual(script, 277);
    const old = await f.fundVirtual(script, 28017);
    f.coins.find(coin => coin.outpoint.txid === small)!.isSwept = true;
    f.coins.find(coin => coin.outpoint.txid === old)!.isSwept = true;
    f.quietHints(false);f.hint();
    await expect.poll(()=>walletState(page)).toMatchObject({availableSats:"134793",recoverableSats:"28294",renewalSats:"28017"});
    await expect(page.locator(".amount-large[data-wallet-balance]")).toHaveText(/^134,793\s*sats$/);
    const details=page.locator(".balance-details > div");
    await expect(details.locator("dt")).toHaveText(["Needs renewal"]);
    await expect(details.locator("dd")).toHaveText(["28,017 sats"]);
    await expect(page.getByRole("button", {name: "Send", exact: true})).toBeEnabled();
    await uiCapture(page, "automatic/renewal", "funds-awaiting-renewal", true);
    expect(f.bitcoinRequests).toHaveLength(0);
    expect(f.calls.register).toBe(0); expect(f.calls.submitArk).toBe(0);
    releaseReads();
    await expect(page.locator("[data-wallet-balance]")).toHaveText(/^163,087\s*sats$/,{timeout:30000});
    await expect(details).toHaveCount(0);
    expect(f.calls.register).toBe(1); expect(f.calls.submitArk).toBe(0);
  } finally { releaseReads();await context.unrouteAll({behavior:"ignoreErrors"});await context.close(); await f.close(); await a.close(); await b.close(); }
});

test("phrase restore discovers funds automatically, survives reopen, and never takes another device", async ({ browser }) => {
  test.setTimeout(120000);
  const a = await relayFixture(), b = await relayFixture(), f = await boardingFixture({ recoveryRelays: [a.url, b.url] });
  const original = await browser.newContext(), restored = await browser.newContext();
  let peerClaims = 0, key = "";
  // Opening Receive starts periodic Bitcoin checks on the original wallet.
  // Fund its Ark address directly so only the restored wallet probes Bitcoin.
  await observeWallet(original);
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer"){const command=JSON.parse(request.payload).command;key=command.key;if(command.action==="claim")peerClaims++;}});
  try {
    const page = await original.newPage(); await page.goto(f.url); const phrase = await createWallet(page); await navigate(page, "Home");
    await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    const address = (await walletState(page)).address!;
    await f.fundVirtual(ArkAddress.decode(address).pkScript, 42000);
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    const peer = await restored.newPage(); await peer.goto(f.url); await restoreWallet(peer, phrase,true); await navigate(peer, "Home");
    await expect(peer.getByText("Available balance",{exact:true})).toBeVisible({timeout:30000});
    await expect(peer.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await expect(peer.locator("[data-wallet-balance]")).toContainText("42,000");
    expect(peerClaims).toBe(0);expect(key).toBe("");expect(f.calls.boardingProbes).toBeGreaterThan(0);
    const probes=f.calls.boardingProbes;
    await peer.evaluate(()=>dispatchEvent(new Event("online")));
    await expect(peer.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await peer.reload();await unlockWallet(peer);await navigate(peer,"Home");
    await expect(peer.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    await expect(peer.locator("[data-wallet-balance]")).toContainText("42,000");
    expect(f.calls.boardingProbes).toBe(probes);
    expect(peerClaims).toBe(0); expect(f.calls.register).toBe(0); expect(f.calls.submitArk).toBe(0);
  } finally { await original.close(); await restored.close(); await f.close(); await a.close(); await b.close(); }
});

test("locking during a held optional audit rejects stale work; unlock needs no audit or scan", async ({ browser }) => {
  const a = await relayFixture(), b = await relayFixture();
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  b.beforeRead = async () => { entered(); await gate; };
  const f = await boardingFixture({ recoveryRelays: [a.url, b.url] }), context = await browser.newContext();
  let claims = 0;
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer"&&JSON.parse(request.payload).command.action==="claim")claims++;});
  try {
    const page = await context.newPage(); await page.goto(f.url); await createWallet(page);
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();await started;
    await page.getByRole("button", { name: "Lock wallet", exact: true }).click();
    b.beforeRead = undefined; release();
    await expect(page.getByRole("button", { name: "Unlock wallet", exact: true })).toBeVisible();
    expect(claims).toBe(0);
    await unlockWallet(page); await navigate(page, "Home");
    await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);
    expect(claims).toBe(0);
    expect(f.calls.boardingProbes).toBe(0); expect(f.calls.submitArk).toBe(0); expect(f.calls.register).toBe(0);
  } finally { release(); await context.close(); await f.close(); await a.close(); await b.close(); }
});

test("adding a third backup copies exact history and retains all three locations after reload",async({browser})=>{
  const relays=await Promise.all([1,2,3].map(()=>relayFixture()));
  const f=await boardingFixture({recoveryRelays:relays.slice(0,2).map(relay=>relay.url)});
  const context=await browser.newContext({viewport:{width:390,height:844}}),page=await context.newPage();
  let key:Uint8Array|undefined;
  try{
    await page.goto(f.url);const phrase=await createWallet(page);key=deriveKeys(phrase).recovery;
    const event=recoveryBundle(key,{domain:"arket.recovery.v2",network:"mutinynet",entity:"fixture:three",revision:1,parent:null,payload:{fixture:true}}).event;
    for(const relay of relays.slice(0,2))relay.publish(event);
    await configureRecovery(page,relays.slice(0,2).map(relay=>relay.url));
    const originals=[...relays[0].records.keys()];expect(originals.length).toBeGreaterThan(0);
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByLabel("Backup service address 3 (optional)",{exact:true}).fill(relays[2].url);
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    await expect(page.getByRole("button",{name:"Check recovery backups",exact:true})).toBeEnabled();
    for(const id of originals)for(const relay of relays)expect(relay.records.has(id)).toBe(true);
    await uiCapture(page,"three-relay-backup","verified");
    await page.reload();await unlockWallet(page);await navigate(page,"Settings");
    await openDisclosure(page,"Advanced recovery service addresses");
    for(let index=0;index<3;index++)await expect(page.getByLabel(`Backup service address ${index+1}${index===2?" (optional)":""}`,{exact:true})).toHaveValue(relays[index].url+"/");
    await uiCapture(page,"three-relay-backup","reopened");
    expect(f.calls.register+f.calls.submitArk+f.calls.bitcoinBroadcast).toBe(0);
  }finally{key?.fill(0);await context.close();await f.close();await Promise.all(relays.map(relay=>relay.close()));}
});

test("a storage failure offers retry without guessing whether the browser has a wallet", async ({page})=>{
  let workers=0;
  page.on("worker",()=>{workers++;});
  await page.addInitScript(()=>{
    if(sessionStorage.getItem("retry-storage"))return;
    IDBFactory.prototype.open=()=>{throw new DOMException("Storage disabled","SecurityError");};
  });
  await page.goto("/");
  await expect(page.getByRole("heading",{name:"Wallet storage unavailable"})).toBeVisible({timeout:4000});
  await expect(page.getByText(/allow.*site.*data/i)).toBeVisible();
  await expect(page.getByRole("button",{name:/Unlock wallet|Create wallet|Restore wallet/})).toHaveCount(0);
  expect(workers).toBe(0);
  await page.evaluate(()=>sessionStorage.setItem("retry-storage","yes"));
  await page.getByRole("button",{name:"Retry",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Trade bitcoin. Keep your keys."})).toBeVisible();
  expect(workers).toBe(0);
});

test("retrying storage returns to the original locked wallet",async({page})=>{
  await page.goto("/");
  await createWallet(page);
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  await page.addInitScript(()=>{
    if(sessionStorage.getItem("retry-existing"))return;
    IDBFactory.prototype.open=()=>{throw new DOMException("fixture","QuotaExceededError");};
  });
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("Free up space");
  await expect(page.getByRole("button",{name:"Unlock wallet",exact:true})).toHaveCount(0);
  await page.evaluate(()=>sessionStorage.setItem("retry-existing","yes"));
  await page.getByRole("button",{name:"Retry",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Welcome back."})).toBeVisible();
  await unlockWallet(page);
  await expect(page.getByRole("button",{name:"Lock wallet",exact:true})).toBeVisible();
});

test("a missing session script locks the wallet and offers a clean reload",async({page})=>{
  const errors:string[]=[];
  page.on("pageerror",error=>errors.push(error.message));
  await page.goto("/");
  await createWallet(page);
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  const script="**/assets/main-*.js";
  await page.route(script,route=>route.abort());
  await page.reload();
  await page.getByLabel("Wallet password",{exact:true}).fill(password);
  await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Wallet unavailable"})).toBeVisible({timeout:5000});
  await expect(page.getByRole("alert")).toContainText("locked");
  await page.unroute(script);
  await page.getByRole("button",{name:"Retry",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Welcome back."})).toBeVisible();
  await unlockWallet(page,false);
  expect(errors).toEqual([]);
});
