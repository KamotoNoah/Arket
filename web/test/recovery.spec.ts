import {openDisclosure,openSettingsSection} from "./helpers";
import { expect, test } from "@playwright/test";
import { relayFixture } from "./relay-fixture";
import { password, openSettings,navigate,readRecoveryPhrase} from "./helpers";
import { finalizeEvent } from "nostr-tools/pure";
import { deriveKeys } from "../src/wallet/keys";
import { decodeRecovery, recoveryEvent } from "../src/wallet/recovery";
import {boardingFixture} from "./boarding-fixture";

test("failed recovery audit retains the existing exact backup retry owner",async({browser})=>{
 const {createWallet,configureRecovery}=await import("./helpers");
 const a=await relayFixture(),b=await relayFixture(),f=await boardingFixture({recoveryRelays:[a.url,b.url]}),context=await browser.newContext(),page=await context.newPage();
 try{
  await page.goto(f.url);const phrase=await createWallet(page);await configureRecovery(page,[a.url,b.url]);
  b.disconnectOnRead=true;b.disconnect();
  await openSettingsSection(page,"recovery");
    await openDisclosure(page,"Advanced recovery service addresses");
  await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
  await expect(page.getByText("A recovery service is unavailable",{exact:true}).filter({visible:true})).toBeVisible();b.disconnectOnRead=false;
  const keys=deriveKeys(phrase),entity="fixture:retry-after-audit",payload={fixture:true};
  const event=recoveryEvent(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload});
  keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);
  const {recoveryDigest}=await import("../src/wallet/recovery-store");
  await page.evaluate(async({account,record})=>{
   const db=await new Promise<IDBDatabase>((resolve,reject)=>{const request=indexedDB.open(`arket.v2.recovery.mutinynet:arket-local-v1:${account}`,5);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
   try{await new Promise<void>((resolve,reject)=>{const tx=db.transaction("records","readwrite");tx.objectStore("records").put(record);tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);});}finally{db.close();}
  },{account:keys.accountID,record:{entity,event,digest:recoveryDigest(payload),pending:1,background:1}});
  await page.evaluate(()=>{window.dispatchEvent(new Event("offline"));window.dispatchEvent(new Event("online"));});
  await expect.poll(()=>[a.records.has(event.id),b.records.has(event.id)],{timeout:6000}).toEqual([true,true]);
  expect(a.records.get(event.id)).toEqual(event);expect(b.records.get(event.id)).toEqual(event);
 }finally{await context.close();await f.close();await a.close();await b.close();}
});

test("large archives join stale local heads and restore without accepting a missing replica", async ({
  browser,
}) => {
  // Two encrypted wallets and repeated complete signed-history reads exceed
  // the default single-journey budget under combined acceptance load.
  test.setTimeout(60000);
  const a = await relayFixture();
  const b = await relayFixture();
  const f = await boardingFixture({recoveryRelays:[a.url,b.url]});
  const original = await browser.newContext();
  const restored = await browser.newContext();
  try {
    const page = await original.newPage();
    await page.goto(f.url);
    await page
      .getByRole("button", { name: "Create wallet", exact: true })
      .click();
    const phrase = await readRecoveryPhrase(page);
    await page.getByLabel("I saved my recovery phrase").check();
    await page.getByRole("button",{name:"Continue",exact:true}).click();
    await page.getByLabel("Choose a wallet password").fill(password);
    await page.getByRole("button",{name:"Save and open wallet",exact:true}).click();
    const configure = async (target: typeof page) => {
      await navigate(target,"Settings");
      await openDisclosure(target,"Advanced recovery service addresses");
    await target.getByLabel("Backup service address 1", { exact: true }).fill(a.url);
      await target.getByLabel("Backup service address 2", { exact: true }).fill(b.url);
      await target
        .getByRole("button", { name: "Check recovery backups" })
        .click();
      await expect(
        target.locator('[data-backup-audit="complete"]'),
      ).toBeVisible();
      await openSettings(target);
    };
    await configure(page);
    expect(a.records.size).toBe(0);
    expect(b.records.size).toBe(0);
    const key = deriveKeys(phrase).recovery;
    try {
      const identity = { domain: "arket.recovery.v2" as const, network: "mutinynet" as const,
        entity: "fixture:chain", revision: 1, parent: null, payload: { fixture: true } };
      let previous = recoveryEvent(key, identity);
      a.records.set(previous.id, previous); b.records.set(previous.id, previous);
      await openSettingsSection(page,"recovery");
    await openDisclosure(page,"Advanced recovery service addresses");
      await page.getByRole("button", { name: "Check recovery backups" }).click();
      await expect(page.getByRole("button", { name: "Check recovery backups" })).toBeEnabled();
      for (let revision = 2; revision <= 4; revision++) {
        const event = recoveryEvent(key, {
          ...identity,
          revision,
          parent: previous.id,
        });
        a.records.set(event.id, event);
        b.records.set(event.id, event);
        previous = event;
      }
      for (let i = 0; i < 210; i++) {
        const event = finalizeEvent(
          {
            ...recoveryEvent(key, {
              ...identity,
              entity: `item:${i}`,
              payload: { fixture: i },
            }),
            created_at: 1_700_000_000 + Math.floor(i / 5),
          },
          key,
        );
        a.records.set(event.id, event);
        b.records.set(event.id, event);
      }
    } finally {
      key.fill(0);
    }
    // The local revision 1 is an ancestor of revision 4, not a competing head.
    const writesBefore = [a.writes.length, b.writes.length];
    await page.getByRole("button", { name: "Check recovery backups" }).click();
    await expect(
      page.getByRole("button", { name: "Check recovery backups" }),
    ).toBeEnabled();
    await expect(
      page.locator('[data-backup-audit="complete"]'),
    ).toBeVisible();
    expect(a.records.size).toBe(214);
    expect(b.records.size).toBe(214);
    expect([a.writes.length, b.writes.length]).toEqual(writesBefore);
    await page
      .getByRole("button", { name: "Lock wallet", exact: true })
      .click();
    const peer = await restored.newPage();
    await peer.goto(f.url);
    await peer
      .getByRole("button", { name: "Restore wallet", exact: true })
      .click();
    await peer.getByLabel("What are you restoring?",{exact:true}).selectOption("ordinary");
    await peer.getByRole("checkbox",{name:/Arket trade recovery is not included/}).check();
    await peer.getByLabel("Recovery phrase", { exact: true }).fill(phrase);
    await peer.getByLabel("Choose a wallet password").fill(password);
    await peer.getByRole("button", { name: "Restore my wallet" }).click();
    await expect(
      peer.getByRole("region", { name: "Ark wallet" }),
    ).toBeVisible();
    await configure(peer);
    expect(a.records.size).toBe(214);
    expect(b.records.size).toBe(214);
    expect([a.writes.length, b.writes.length]).toEqual(writesBefore);
    expect(
      a.reads.filter((filter) => filter.authors).length,
    ).toBeGreaterThanOrEqual(5);
    b.hideRecords = true;
    await openDisclosure(peer,"Advanced recovery service addresses");
    await peer.getByRole("button", { name: "Check recovery backups" }).click();
    await expect(peer.getByRole("alert")).toContainText(
      "Recovery records are incomplete",
    );
    await expect(
      peer.locator('[data-backup-audit="complete"]'),
    ).toHaveCount(0);
    expect(a.connections).toBeLessThanOrEqual(2);
    expect(b.connections).toBeLessThanOrEqual(2);
  } finally {
    await original.close();
    await restored.close();
    await f.close();
    await a.close();
    await b.close();
  }
});

test("live remote changes invalidate verification without downloading history or publishing unchanged records", async ({ browser }) => {
  const a = await relayFixture(); const b = await relayFixture();
  const context = await browser.newContext();
  try {
    const { createWallet, configureRecovery } = await import("./helpers");
    const page = await context.newPage();
    await page.goto("/");
    const phrase = await createWallet(page);
    await configureRecovery(page, [a.url, b.url]);
    await expect.poll(() => a.reads.some(filter => filter.since !== undefined)).toBe(true);
    await expect.poll(() => b.reads.some(filter => filter.since !== undefined)).toBe(true);
    const archives = () => [a, b].map(relay => relay.reads.filter(filter => filter.authors && filter.since === undefined).length);
    const before = archives();
    const publications = [a.writes.length, b.writes.length];
    const key = deriveKeys(phrase).recovery;
    try {
      const event = recoveryEvent(key, { domain: "arket.recovery.v2", network: "mutinynet",
        entity: "external:essential", revision: 1, parent: null, payload: { fixture: "remote" } });
      a.publish(event); b.publish(event);
    } finally { key.fill(0); }
    await openSettingsSection(page,"recovery");
    await openDisclosure(page,"Advanced recovery service addresses");
    await expect(page.locator('[data-backup-audit="complete"]')).toHaveCount(0);
    expect(archives()).toEqual(before);
    expect([a.writes.length, b.writes.length]).toEqual(publications);
    await page.getByRole("button", { name: "Check recovery backups" }).click();
    await expect(page.getByRole("button", { name: "Check recovery backups" })).toBeEnabled();
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    expect([a.writes.length, b.writes.length]).toEqual(publications);
    expect(a.connections).toBe(1); expect(b.connections).toBe(1);
  } finally { await context.close(); await a.close(); await b.close(); }
});

for(const width of [1440,390])test(`unavailable recovery service replaces through complete exact history without resetting the wallet: ${width}`,async({browser})=>{
  const {createWallet,configureRecovery,navigate,openDisclosure,unlockWallet}=await import("./helpers");
  const {boardingFixture}=await import("./boarding-fixture"),{uiCapture,uiReflow}=await import("./ui-review");
  const a=await relayFixture(),b=await relayFixture(),c=await relayFixture();
  const f=await boardingFixture({recoveryRelays:[a.url,b.url]});
  const context=await browser.newContext({viewport:{width,height:width===390?844:900}});
  const violations:string[]=[];
  try{
    const page=await context.newPage();
    await page.addInitScript(()=>{(window as any).cspSources=[];document.addEventListener("securitypolicyviolation",event=>{
      (window as any).cspSources.push({source:event.sourceFile,directive:event.effectiveDirective});
    });});
    await page.goto(f.url);const phrase=await createWallet(page);await configureRecovery(page,[a.url,b.url]);
    const keys=deriveKeys(phrase);
    const root=recoveryEvent(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:"fixture:replacement",revision:1,parent:null,payload:{fixture:true}});
    const head=recoveryEvent(keys.recovery,{...decodeRecovery(keys.recovery,root),revision:2,parent:root.id,payload:{fixture:"head"}});keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);
    for(const relay of [a,b]){relay.records.set(root.id,root);relay.records.set(head.id,head);}
    await openSettingsSection(page,"recovery");
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    b.disconnectOnRead=true;b.disconnect();
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
    await expect(page.getByText("A recovery service is unavailable",{exact:true}).filter({visible:true})).toBeVisible();
    await openDisclosure(page,"Service details");
    await expect(page.getByText("Service: 127.0.0.1",{exact:true}).filter({visible:true})).toBeVisible();
    await uiCapture(page,`recovery-service/${width}`,"unavailable-settings");
    await navigate(page,"Home");
    // Optional market backup failure does not become an ordinary-wallet blocker.
    await expect(page.getByText("A recovery service is unavailable",{exact:true}).filter({visible:true})).toHaveCount(0);
    await uiCapture(page,`recovery-service/${width}`,"unavailable-home");
    expect(f.calls.bitcoin).toBe(0);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    await expect(page.getByRole("dialog",{name:"Receive Bitcoin",exact:true}).locator("[data-receive-code]")).toBeVisible();
    await page.keyboard.press("Escape");await navigate(page,"Settings");
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByLabel("Backup service address 2",{exact:true}).fill(c.url);
    if(width===1440)c.rejectWrites=true;
    else c.disconnectOnReadNumber=2; // Archive succeeds; complete readback is interrupted after ACKs.
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
    await expect(page.getByRole("button",{name:"Check recovery backups",exact:true})).toBeEnabled();
    expect(await page.evaluate(async()=>{
      const db=await new Promise<IDBDatabase>(resolve=>{const open=indexedDB.open("arket.v2.vault:mutinynet:arket-local-v1");open.onsuccess=()=>resolve(open.result);});
      const values=await new Promise(resolve=>{const read=db.transaction("vault").objectStore("vault").get("replicas");read.onsuccess=()=>resolve(read.result);});db.close();return values;
    })).toEqual([a.url+"/",b.url+"/"]);
    await expect(page.getByLabel("Backup service address 2",{exact:true})).toHaveValue(c.url);
    c.rejectWrites=false;c.disconnectOnReadNumber=0;
    if(width===390){
      await page.reload();await unlockWallet(page);await navigate(page,"Settings");
      // Opening does not run another archive audit. The saved locations remain.
      await openDisclosure(page,"Advanced recovery service addresses");
      await expect(page.getByLabel("Backup service address 2",{exact:true})).toHaveValue(b.url+"/");
      await page.getByLabel("Backup service address 2",{exact:true}).fill(c.url);
    }
    await page.getByRole("button",{name:"Check recovery backups",exact:true}).click();
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    for(const relay of [a,c])for(const event of [root,head])expect(relay.records.get(event.id)).toEqual(event);
    expect(b.records.get(head.id)).toEqual(head);
    await openDisclosure(page,"Previous recovery locations");await expect(page.getByText(b.url+"/",{exact:true})).toBeVisible();
    await uiCapture(page,`recovery-service/${width}`,"replacement-complete");await uiReflow(page,`recovery-service/${width}`,"replacement-complete");
    expect(await page.evaluate(()=>(window as any).cspSources)).toEqual(violations);
    expect(f.calls.register+f.calls.submitArk+f.calls.finalizeArk+f.calls.bitcoinBroadcast).toBe(0);
    // Unified Receive watches its boarding address while the wallet is open.
    for(const request of f.bitcoinRequests)expect(request).toMatch(/^GET \/api\/(blocks|address\/[a-z0-9]+\/utxo)$/);
    console.info(JSON.stringify({fixture:"recovery service replacement",width,rejectedUpload:width===1440,interruptedReadbackAndReload:width===390,
      selectedRecordCount:2,publications:[a.writes.length,b.writes.length,c.writes.length],reads:[a.reads.length,b.reads.length,c.reads.length],
      exactBytesPerCopy:[root,head].reduce((sum,event)=>sum+Buffer.byteLength(JSON.stringify(event)),0),routineBitcoinReads:0,effects:0,liveNetwork:false}));
  }finally{await context.close();await f.close();await Promise.all([a.close(),b.close(),c.close()]);}
});
