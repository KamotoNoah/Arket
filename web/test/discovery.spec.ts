import {gunzipSync} from "node:zlib";
import {openDisclosure,openSettingsSection} from "./helpers";
import { test,expect } from "@playwright/test";
import { createWallet,configureRecovery,restoreWallet,navigate,connectWallet} from "./helpers";
import { relayFixture } from "./relay-fixture";
import { arkFixture } from "./ark-fixture";

for (const delegated of [false, true]) test(`browser HD ${delegated ? "delegated" : "ordinary"} discovery and verified exit packages survive phrase restore without spending`, async ({browser}) => {
  test.setTimeout(60000);
  const a=await relayFixture(),b=await relayFixture();
  const original=await browser.newContext(),restored=await browser.newContext(),offline=await browser.newContext();
  try {
    const page=await original.newPage();
    await page.goto("/");
    const phrase=await createWallet(page);
    // This journey measures read-only recovery, independently of the enabled
    // default's signed background renewal authorizations.
    await openSettingsSection(page,"wallet");
    const delegation=page.getByRole("checkbox",{name:"Allow offline renewal",exact:true});
    await delegation.uncheck();await expect(delegation).toBeEnabled();
    const fixture=await arkFixture(original,phrase,3,delegated);
    // Capture can start during relay configuration. Keep its root read held
    // until the outage is installed, so this actually tests a pending backup.
    const capture=fixture.holdRoots();
    try{await configureRecovery(page,[a.url,b.url]);b.rejectWrites=true;}
    finally{capture.release();}
    await navigate(page,"Settings");await openDisclosure(page,"Device and saved-operation details");await page.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();
    const discoveryStarted=performance.now();
    await openDisclosure(page,"Payment recovery details");await page.getByRole("button",{name:"Discover existing funds"}).click();
    await expect(page.getByRole("button",{name:"Check wallet discovery"})).toBeVisible({timeout:30000});
    await expect(page.getByRole("button",{name:"Check wallet discovery"})).toBeEnabled({timeout:30000});
    expect(fixture.calls.unexpected).toEqual([]);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    const discoveryMs=performance.now()-discoveryStarted;
    expect(fixture.calls.bitcoin).toBeGreaterThan(0);
    const boardingProbes=fixture.calls.boardingProbes;
    expect(boardingProbes).toBeGreaterThan(0);
    await expect(page.getByText("Saved for unilateral exit · 1 output · backup pending",{exact:true})).toBeVisible({timeout:30000});
    const before=fixture.calls.bitcoin;
    await connectWallet(page);
    await navigate(page,"Home");await expect(page.locator(".sidebar-footnote .connection-dot")).toHaveClass(/is-connected/);await navigate(page,"Settings");
    expect(fixture.calls.bitcoin).toBe(before);
    await openDisclosure(page,"Payment recovery details");await page.getByRole("button",{name:"Prepare unilateral exit"}).click();
    await expect(page.getByRole("alert")).toContainText("Recovery exit preparation did not finish");
    expect(fixture.calls.boardingProbes).toBe(boardingProbes);
    await expect(page.getByRole("button",{name:"Check wallet discovery"})).toBeVisible();
    expect(a.records.size).toBe(1);expect(b.records.size).toBe(0);
    const saved=[...a.records.keys()];
    const rootDownloads=fixture.calls.roots;
    b.rejectWrites=false;
    await navigate(page,"Settings");await openDisclosure(page,"Advanced recovery service addresses");await page.getByRole("button",{name:"Check recovery backups"}).click();
    await expect(page.getByRole("button",{name:"Check recovery backups"})).toBeEnabled();
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    expect([...b.records.keys()]).toEqual(saved);
    const prepareStarted=performance.now();
    const prepareReads={vtxos:fixture.calls.vtxos,bitcoin:fixture.calls.bitcoin};
    await openDisclosure(page,"Payment recovery details");await page.getByRole("button",{name:"Prepare unilateral exit"}).click();
    await expect(page.getByText("Backed up for unilateral exit · 1 output")).toBeVisible({timeout:30000});
    const prepareMs=performance.now()-prepareStarted;
    const prepareRequests={vtxos:fixture.calls.vtxos-prepareReads.vtxos,bitcoin:fixture.calls.bitcoin-prepareReads.bitcoin};
    expect(fixture.calls.boardingProbes).toBe(boardingProbes);
    expect(fixture.calls.roots).toBe(rootDownloads);
    expect(a.records.size).toBe(1);expect(b.records.size).toBe(1);
    const ids=[...a.records.keys()].sort();
    const reads=fixture.calls.roots;
    await openDisclosure(page,"Payment recovery details");await page.getByRole("button",{name:"Prepare unilateral exit"}).click();
    await expect(page.getByRole("button",{name:"Prepare unilateral exit"})).toBeEnabled({timeout:30000});
    expect([...a.records.keys()].sort()).toEqual(ids);
    expect(fixture.calls.roots).toBe(reads);
    expect(fixture.calls.boardingProbes).toBe(boardingProbes);
    expect(fixture.calls.effects).toBe(0);
    await navigate(page,"Settings");await openDisclosure(page,"Device and saved-operation details");await page.getByRole("button",{name:"Disable saved-operation access",exact:true}).click();
    await expect(page.getByRole("button",{name:"Enable saved-operation access",exact:true})).toBeEnabled();
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    const peer=await restored.newPage();await peer.goto("/");await restoreWallet(peer,phrase,true);
    await navigate(peer,"Settings");
    await openSettingsSection(peer,"wallet");
    const restoredDelegation=peer.getByRole("checkbox",{name:"Allow offline renewal",exact:true});
    await restoredDelegation.uncheck();await expect(restoredDelegation).toBeEnabled();
    // Background capture remains enabled during restore. A failed early root
    // request is not a download or evidence that preparation needed the provider.
    // Make every raw-root read unavailable to prove the replicas supply bytes.
    const fresh=await arkFixture(restored,phrase,3,delegated,{rawRootsUnavailable:true});
    await configureRecovery(peer,[a.url,b.url]);
    await navigate(peer,"Settings");await openDisclosure(peer,"Device and saved-operation details");await peer.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();
    await openDisclosure(peer,"Payment recovery details");await peer.getByRole("button",{name:/Discover existing funds|Check wallet discovery/}).click();
    await expect(peer.getByRole("button",{name:"Check wallet discovery"})).toBeEnabled({timeout:30000});
    const restoredProbes=fresh.calls.boardingProbes;
    await openDisclosure(peer,"Payment recovery details");await peer.getByRole("button",{name:"Prepare unilateral exit"}).click();
    await expect(peer.getByText("Backed up for unilateral exit · 1 output")).toBeVisible({timeout:30000});
    expect(fresh.rootDownloads).toBe(0);
    expect(fresh.calls.boardingProbes).toBe(restoredProbes);
    expect(fresh.calls.effects).toBe(0);
    await expect(peer.getByRole("button",{name:"Send",exact:true,includeHidden:true})).toBeEnabled(); // Observation and ordinary payment eligibility do not require a market writer.
    const recovery=await offline.newPage();await recovery.goto("/");await restoreWallet(recovery,phrase,true);
    await navigate(recovery,"Settings");
    await openDisclosure(recovery,"Advanced recovery service addresses");
    await recovery.getByLabel("Backup service address 1",{exact:true}).fill(a.url);
    await recovery.getByLabel("Backup service address 2",{exact:true}).fill(b.url);
    let externalCalls=0,verifierLoads=0;
    await offline.route(/(?:\/api\/|mutinynet\.arkade\.sh)/, async route => { externalCalls++;await route.abort(); });
    await offline.route(/\/(?:exit-verify\.wasm|wasm_exec\.js)$/, async route => { verifierLoads++;await route.abort(); });
    b.disconnectOnRead=true;
    const publications=[a.writes.length,b.writes.length];
    const downloaded=recovery.waitForEvent("download");
    await recovery.getByRole("button",{name:"Download unilateral exit records"}).click();
    const stream=await (await downloaded).createReadStream();
    const chunks:Buffer[]=[];for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    const packages=JSON.parse(gunzipSync(Buffer.concat(chunks)).toString("utf8"));
    expect(packages).toHaveLength(1);expect(packages[0].outpoint).toBe(`${fixture.coin.outpoint.txid}:0`);
    expect(externalCalls).toBe(0);expect([a.writes.length,b.writes.length]).toEqual(publications);
    expect(verifierLoads).toBe(0);
    await expect(recovery.locator('[data-backup-audit="complete"]')).toHaveCount(0);
    console.info(JSON.stringify({fixture:"browser HD discovery and independent exit recovery",samples:1,
      hdIndex:3,availableSats:42000,discoveryMs:+discoveryMs.toFixed(2),prepareAfterAuditMs:+prepareMs.toFixed(2),
      discoveryBoardingProbes:boardingProbes,prepareBoardingProbes:fixture.calls.boardingProbes-boardingProbes,prepareRequests,
      interruptedBackupExactBytes:true,unchangedPublications:0,restoredRawRootDownloads:fresh.rootDownloads,restoredRootAttempts:fresh.calls.roots,rawRootProviderUnavailable:true,
      independentDownloadExternalRequests:externalCalls,independentDownloadVerifierLoads:verifierLoads,availableReplicas:1,financialEffects:0}));
  } finally { await original.close();await restored.close();await offline.close();await a.close();await b.close(); }
});
