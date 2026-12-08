import {writerAction,openSettingsSection,openDisclosure} from "./helpers";
import { expect, test } from "@playwright/test";
import { createWallet, configureRecovery, restoreWallet,navigate} from "./helpers";
import { offchainFixture } from "./offchain-fixture";
import { relayFixture } from "./relay-fixture";
import { deriveKeys } from "../src/wallet/keys";
import { recoveryEvent } from "../src/wallet/recovery";
import { recoveryDigest } from "../src/wallet/recovery-store";
import { arkFixture } from "./ark-fixture";

test("phrase restore retains an uncertain SDK submission and exit targets without enabling spending", async ({
  browser,
}) => {
  const a = await relayFixture();
  const b = await relayFixture();
  const original = await browser.newContext();
  const restored = await browser.newContext();
  try {
    const page = await original.newPage();
    await page.goto("/");
    const phrase = await createWallet(page);
    await configureRecovery(page, [a.url, b.url]);
    const fixture = await offchainFixture();
    const key = deriveKeys(phrase).recovery;
    try {
      const event = recoveryEvent(key, {
        domain: "arket.recovery.v2",
        network: "mutinynet",
        entity: `financial:${fixture.built.arkTx.id}:submit`,
        revision: 1,
        parent: null,
        payload: { stage: "submit", request: fixture.request },
      });
      a.records.set(event.id, event);
      b.records.set(event.id, event);
    } finally {
      key.fill(0);
    }
    await page
      .getByRole("button", { name: "Lock wallet", exact: true })
      .click();
    const peer = await restored.newPage();
    await peer.goto("/");
    await restoreWallet(peer, phrase);
    await configureRecovery(peer, [a.url, b.url]);
    await expect(
      peer.getByText(
        `1 unresolved operations · ${fixture.built.arkTx.outputsLength} exit collection targets`,
        { exact: true },
      ),
    ).toBeVisible();
    await expect(peer.getByRole("button", { name: "Send", exact:true, includeHidden:true })).toBeDisabled();
    // Neither the coordinator nor Ark receives any financial transaction here.
    expect(a.records.size).toBe(1);
    expect(b.records.size).toBe(1);
  } finally {
    await original.close();
    await restored.close();
    await a.close();
    await b.close();
  }
});

test("worker audits retain local unsent evidence independently of replica acknowledgement", async ({ browser }) => {
  const a = await relayFixture();
  const b = await relayFixture();
  const original = await browser.newContext();
  const restored = await browser.newContext();
  try {
    const page = await original.newPage();
    await page.goto("/");
    const phrase = await createWallet(page);
    await configureRecovery(page, [a.url, b.url]);
    const fixture = await offchainFixture();
    const keys = deriveKeys(phrase);
    const payload = { stage: "submit", request: fixture.request };
    const entity = `financial:${fixture.built.arkTx.id}:submit`;
    const event = recoveryEvent(keys.recovery, {
      domain: "arket.recovery.v2", network: "mutinynet", entity,
      revision: 1, parent: null, payload,
    });
    keys.recovery.fill(0);
    keys.lifecycles.fill(0);
    keys.coordination.fill(0);
    // The first relay retained the event, while readback/authorization never
    // finished. The unit SDK journey exercises this failure and its exact retry.
    a.records.set(event.id, event);
    const database = `arket.v2.recovery.mutinynet:arket-local-v1:${keys.accountID}`;
    await page.evaluate(async ({ database, record }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(database);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(new Error("fixture storage failed"));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction("records", "readwrite");
          tx.objectStore("records").put(record);
          tx.oncomplete = () => resolve();
          tx.onabort = tx.onerror = () => reject(new Error("fixture storage failed"));
        });
      } finally { db.close(); }
    }, { database, record: { entity, event, digest: recoveryDigest(payload), pending: 1,
      dispatch: { state: "prepared" } } });
    const read = (target: typeof page) => target.evaluate(async ({ database, entity }) => {
      const db = await new Promise<IDBDatabase>(resolve => {
        const request = indexedDB.open(database);
        request.onsuccess = () => resolve(request.result);
      });
      try {
        return await new Promise<{ pending: number; dispatch?: { state: string } }>(resolve => {
          const request = db.transaction("records").objectStore("records").get(entity);
          request.onsuccess = () => resolve(request.result);
        });
      } finally { db.close(); }
    }, { database, entity });
    await openSettingsSection(page,"recovery");
    await openDisclosure(page,"Advanced recovery service addresses");
    await page.getByRole("button", { name: "Check recovery backups" }).click();
    await expect(page.getByRole("button", { name: "Check recovery backups" })).toBeEnabled();
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    expect(await read(page)).toMatchObject({ pending: 0, dispatch: { state: "prepared" } });
    expect(b.records.has(event.id)).toBe(true);
    await page.getByRole("button", { name: "Lock wallet", exact: true }).click();
    const peer = await restored.newPage();
    await peer.goto("/");
    await restoreWallet(peer, phrase);
    await configureRecovery(peer, [a.url, b.url]);
    const remote = await read(peer);
    expect(remote.pending).toBe(0);
    expect(remote.dispatch).toBeUndefined();
    await expect(peer.getByRole("button", { name: "Send", exact:true, includeHidden:true })).toBeDisabled();
  } finally {
    await original.close(); await restored.close(); await a.close(); await b.close();
  }
});

test("browser resumption blocks missing exact input exits without Bitcoin scans or SDK transport",async({browser})=>{
  const a=await relayFixture(),b=await relayFixture(),context=await browser.newContext();
  try {
    const page=await context.newPage();await page.goto("/");
    const phrase=await createWallet(page);
    // This refusal concerns the saved operation's unrelated synthetic inputs;
    // no known ordinary output should start an independent background capture.
    const ark=await arkFixture(context,phrase,100);
    const keys=deriveKeys(phrase),sdk=await offchainFixture();
    const response=await sdk.transport.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
    const final=await Promise.all(response.signedCheckpointTxs.map(async encoded=>{
      const {decodePSBT,encodePSBT}=await import("./offchain-fixture");
      return encodePSBT(await sdk.identity.sign(decodePSBT(encoded)));
    }));
    const stages=[{stage:"submit",request:sdk.request},
      {stage:"finalize",request:{arkTxid:sdk.built.arkTx.id,finalCheckpointTxs:final},response}];
    const records=stages.map(payload=>{
      const entity=`financial:${sdk.built.arkTx.id}:${payload.stage}`;
      const event=recoveryEvent(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity,revision:1,parent:null,payload});
      a.records.set(event.id,event);b.records.set(event.id,event);
      return {entity,event,digest:recoveryDigest(payload),pending:0,dispatch:{state:"prepared"}};
    });
    keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);
    // These are exact local requests whose replica barrier succeeded but whose
    // transport never ran. The production worker/audit preserves that evidence.
    await configureRecovery(page,[a.url,b.url]);
    await page.evaluate(async({name,records})=>{
      const db=await new Promise<IDBDatabase>((resolve,reject)=>{
        const open=indexedDB.open(name);open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(new Error("fixture storage failed"));
      });
      try {await new Promise<void>((resolve,reject)=>{
        const tx=db.transaction("records","readwrite");for(const record of records) tx.objectStore("records").put(record);
        tx.oncomplete=()=>resolve();tx.onabort=()=>reject(new Error("fixture storage failed"));
      });}finally{db.close();}
    },{name:`arket.v2.recovery.mutinynet:arket-local-v1:${keys.accountID}`,records});
    let executionCalls=0;
    ark.serviceHook(async(request,phase)=>{if(phase!=="request")return;
      if(request.operation==="execute"){executionCalls++;return false;}
      if(request.operation==="writer"){const command=JSON.parse(request.payload).command;await ark.fulfillService(request,200,{fence:command.action==="resume"?"2":"1",device:command.device,expires_at:new Date(Date.now()+120000).toISOString(),active_operation:sdk.built.arkTx.id});return false;}
    });
    await navigate(page,"Settings");await openSettingsSection(page,"advanced");await writerAction(page,"Check device status");
    const before={bitcoin:ark.calls.bitcoin,archives:a.reads.filter(filter=>!filter.ids && !filter.since).length};
    await writerAction(page,"Resume on this browser");
    await expect(page.getByRole("region",{name:"Payment recovery",exact:true}).getByRole("alert")).toContainText("Recovery exit coverage is missing");
    expect(executionCalls).toBe(0);expect(ark.calls.effects).toBe(0);expect(ark.calls.bitcoin).toBe(before.bitcoin);
    expect(a.reads.filter(filter=>!filter.ids && !filter.since)).toHaveLength(before.archives);
    await expect(page.getByRole("button",{name:"Send",exact:true,includeHidden:true})).toBeDisabled();
  }finally{await context.close();await a.close();await b.close();}
});
