import {gunzipSync} from "node:zlib";
import { test,expect } from "@playwright/test";
import { SingleKey, OnchainWallet, Transaction } from "@arkade-os/sdk";
import { createWallet,configureRecovery,restoreWallet,navigate,openDisclosure,openSettingsSection} from "./helpers";
import { deriveKeys,escrowKey } from "../src/wallet/keys";
import { arkFixture } from "./ark-fixture";
import { escrowExitFixture,escrowExitRoutes } from "./escrow-exit-fixture";
import { relayFixture } from "./relay-fixture";
import { offchainFixture,encodePSBT,decodePSBT } from "./offchain-fixture";
import { arkOnly } from "../src/wallet/ark";
import {assembleEscrowExit} from "../src/wallet/escrow-exit";
import {escrowContract} from "../src/wallet/contracts";
import { recoveryEvent } from "../src/wallet/recovery";
import { hex } from "../src/protocol";

test("escrow-preserving recovery verifies ancestors, retries exact backups and restores without a principal refund",async({browser})=>{
  const a=await relayFixture(),b=await relayFixture(),context=await browser.newContext(),restored=await browser.newContext();
  try {
    const page=await context.newPage();await page.goto("/");
    const phrase=await createWallet(page),keys=deriveKeys(phrase),tradeID=crypto.randomUUID(),generation=crypto.randomUUID();
    const child=escrowKey(keys,tradeID,generation);
    const fixture=await escrowExitFixture(SingleKey.fromPrivateKey(child),{tradeID,generation});
    child.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);
    const ark=await arkFixture(context,phrase,100),routes=await escrowExitRoutes(context,fixture);
    await configureRecovery(page,[a.url,b.url]);
    await navigate(page,"Settings");await openSettingsSection(page,"advanced");await page.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();
    await openDisclosure(page,"Payment recovery details");
    await openDisclosure(page,"Escrow-preserving packages");
    const upload=page.getByLabel("Prepare escrow recovery from saved trade terms",{exact:true});
    const file=(request=fixture.request)=>({name:"escrow.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(request))});
    await upload.setInputFiles(file({...fixture.request,binding:{...fixture.request.binding,generation:crypto.randomUUID()}}));
    await expect(page.getByRole("alert")).toContainText("not bound to this wallet and funding generation");
    expect(routes.calls).toEqual({vtxos:0,chains:0,virtual:0,bitcoin:0});
    const original=fixture.transactions.get(fixture.request.txid)!;
    fixture.transactions.delete(fixture.request.txid);
    await upload.setInputFiles(file());
    await expect(page.getByRole("alert")).toContainText("Recovery exit is missing signed ancestors");
    expect(a.records.size+b.records.size).toBe(0);
    fixture.transactions.set(fixture.request.txid,original);
    b.rejectWrites=true;
    const start={...routes.calls};
    await upload.setInputFiles(file());
    await expect(page.getByRole("alert")).toContainText("Recovery exit backup did not finish");
    expect(a.records.size).toBe(1);expect(b.records.size).toBe(0);
    const captureRequests=Object.fromEntries(Object.entries(routes.calls).map(([key,value])=>[key,value-start[key as keyof typeof start]]));
    expect(captureRequests).toEqual({vtxos:1,chains:1,virtual:1,bitcoin:2});
    expect(routes.bitcoinKinds).toEqual({raw:1,status:1,full:0});
    const id=[...a.records.keys()][0],before={...routes.calls};
    routes.setOffline(true);b.rejectWrites=false;
    // The outbox retries exact material on its existing route deadline;
    // reimport must not bypass a refusal's backoff or recollect ancestors.
    await expect.poll(()=>[...b.records.keys()],{timeout:10000}).toEqual([id]);
    await upload.setInputFiles(file());
    await expect(page.getByText("Escrow-preserving recovery saved on both backups.",{exact:true})).toBeVisible();
    expect([...b.records.keys()]).toEqual([id]);expect(routes.calls).toEqual(before);
    const unchanged=[a.writes.length,b.writes.length];
    await upload.setInputFiles(file());
    await expect(upload).toBeEnabled();
    expect([a.writes.length,b.writes.length]).toEqual(unchanged);expect(routes.calls).toEqual(before);
    await navigate(page,"Settings");await openSettingsSection(page,"advanced");await page.getByRole("button",{name:"Disable saved-operation access",exact:true}).click();
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    const peer=await restored.newPage();await peer.goto("/");await restoreWallet(peer,phrase,true);
    const fresh=await escrowExitRoutes(restored,fixture);
    await configureRecovery(peer,[a.url,b.url]);
    expect(fresh.calls).toEqual({vtxos:0,chains:0,virtual:0,bitcoin:1}); // Audit checks roots; no Ark restore/scan.
    expect(fresh.bitcoinKinds).toEqual({raw:0,status:1,full:0});
    fresh.setOffline(true);
    let arkRequests=0;
    await restored.route("https://mutinynet.arkade.sh/**",async route=>{arkRequests++;await route.abort();});
    await navigate(peer,"Settings");await openSettingsSection(peer,"advanced");await peer.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();
    // Saved material needs no SDK session, even after a fresh phrase restore.
    await openDisclosure(peer,"Payment recovery details");
    await openDisclosure(peer,"Escrow-preserving packages");
    await peer.getByLabel("Prepare escrow recovery from saved trade terms",{exact:true}).setInputFiles(file());
    await expect(peer.getByText("Escrow-preserving recovery saved on both backups.",{exact:true})).toBeVisible();
    expect(arkRequests).toBe(0);
    let verifierLoads=0;
    await restored.route(/\/(?:exit-verify\.wasm|wasm_exec\.js)$/,async route=>{verifierLoads++;await route.abort();});
    b.disconnectOnRead=true;
    await openSettingsSection(peer,"recovery");
    const download=peer.waitForEvent("download");
    await peer.getByRole("button",{name:"Download unilateral exit records"}).click();
    const stream=await (await download).createReadStream(),chunks:Buffer[]=[];
    for await(const chunk of stream!) chunks.push(Buffer.from(chunk));
    const [saved]=JSON.parse(gunzipSync(Buffer.concat(chunks)).toString("utf8")),pkg=JSON.parse(saved.package);
    expect(saved.kind).toBe("escrow");expect(saved.outpoint).toBe(`${fixture.request.txid}:0`);
    expect(pkg.steps).toHaveLength(2);expect(pkg.steps.every((step:{kind:string})=>step.kind==="bump")).toBe(true);
    expect(pkg.totals.recoveredSats).toBe(0);expect(verifierLoads).toBe(0);
    expect(fresh.calls).toEqual({vtxos:0,chains:0,virtual:0,bitcoin:1});
    expect(ark.calls.effects).toBe(0);await expect(peer.getByRole("button",{name:"Send",exact:true,includeHidden:true})).toBeDisabled();
    console.info(JSON.stringify({fixture:"browser escrow preservation",ancestors:2,principalSweeps:0,participantSigningRequests:0,
      successfulCaptureRequests:captureRequests,exactReplicaRetry:true,retryArkBitcoinRequests:0,restoredRetryArkRequests:arkRequests,
      unchangedPublications:0,downloadExternalRequests:0,financialEffects:0}));
  }finally{await context.close();await restored.close();await a.close();await b.close();}
});

test("phrase recovery verifies and independently downloads the escrow saved inside finalize",async({browser})=>{
  const a=await relayFixture(),b=await relayFixture(),context=await browser.newContext();
  try {
    const page=await context.newPage();await page.goto("/");
    const phrase=await createWallet(page),keys=deriveKeys(phrase),tradeID=crypto.randomUUID(),generation=crypto.randomUUID();
    const child=escrowKey(keys,tradeID,generation);
    const {request:{binding}}=await escrowExitFixture(SingleKey.fromPrivateKey(child),{tradeID,generation});child.fill(0);
    const sdk=await offchainFixture(()=>escrowContract(binding).pkScript,true);
    // SDK transport here is RAM-only. No actual coordinator or Ark effect occurs.
    const response=await sdk.transport.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
    const finalCheckpointTxs=await Promise.all(response.signedCheckpointTxs.map(async cp=>encodePSBT(await sdk.identity.sign(decodePSBT(cp)))));
    const destination=(await OnchainWallet.create(keys.bitcoin,"mutinynet",arkOnly)).address,id=sdk.built.arkTx.id;
    const transactions=new Map<string,Transaction>([[sdk.root.id,sdk.root],
      ...[response.finalArkTx,...finalCheckpointTxs].map(encoded=>{const tx=decodePSBT(encoded);return [tx.id,tx] as [string,Transaction];})]);
    const exit=assembleEscrowExit({txid:id,vout:0,value:149000,binding},destination,transactions,{[sdk.anchor!.id]:sdk.anchor!.hex});
    const records=[{stage:"submit",request:sdk.request,funding:{destination,targets:[{vout:0,value:149000,binding}]}},
      {stage:"finalize",request:{arkTxid:id,finalCheckpointTxs},response,exits:[exit]}];
    for(const payload of records) {
      const event=recoveryEvent(keys.recovery,{domain:"arket.recovery.v2",network:"mutinynet",entity:`financial:${id}:${payload.stage}`,revision:1,parent:null,payload});
      a.records.set(event.id,event);b.records.set(event.id,event);
    }
    keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);
    let bitcoin=0,ark=0;
    await context.route("https://mutinynet.arkade.sh/**",async route=>{ark++;await route.abort();});
    await context.route("https://mempool.mutinynet.arkade.sh/**",async route=>{
      bitcoin++;expect(route.request().url()).toContain(sdk.anchor!.id);
      await route.fulfill({json:{txid:sdk.anchor!.id,status:{confirmed:true,block_height:1,block_time:1},confirmed:true,block_height:1,block_time:1}});
    });
    await configureRecovery(page,[a.url,b.url]);
    expect(bitcoin).toBeGreaterThan(0);expect(ark).toBe(0);
    const auditReads=bitcoin;
    await expect(page.getByRole("button",{name:"Send",exact:true,includeHidden:true})).toBeDisabled();
    // The finalize event is the only escrow backup. Export must not fetch a
    // post-finalization graph, re-verify scripts or need either participant.
    b.disconnectOnRead=true;
    await context.route("https://mempool.mutinynet.arkade.sh/**",async()=>{throw new Error("download must stay independent");});
    await openSettingsSection(page,"recovery");
    const download=page.waitForEvent("download");
    await page.getByRole("button",{name:"Download unilateral exit records"}).click();
    const stream=await(await download).createReadStream(),chunks:Buffer[]=[];
    for await(const chunk of stream!) chunks.push(Buffer.from(chunk));
    const [saved]=JSON.parse(gunzipSync(Buffer.concat(chunks)).toString("utf8"));
    expect(saved).toEqual(exit);expect(JSON.parse(saved.package).steps).toHaveLength(3);
    expect(hex(escrowContract(saved.escrow).pkScript)).toBe(exit.script);
    expect(ark).toBe(0);expect(bitcoin).toBe(auditReads);
    expect(a.writes).toHaveLength(0);expect(b.writes).toHaveLength(0);
  }finally{await context.close();await a.close();await b.close();}
});
