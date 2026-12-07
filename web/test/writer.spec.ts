import { expect, test } from "@playwright/test";
import { createWallet, restoreWallet, configureRecovery, writerAction ,openSettingsSection} from "./helpers";
import {releaseWriter} from "../../scripts/live-browser";
import assert from "node:assert/strict";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";

test('live cleanup checks coordinator authority instead of stale idle UI',async({page})=>{
  const f=await boardingFixture(),one=await relayFixture(),two=await relayFixture();
  try{
    await page.context().route('https://**',route=>route.abort());
    await page.goto(f.url);await createWallet(page);await configureRecovery(page,[one.url,two.url]);
    await openSettingsSection(page,"advanced");
    await page.getByRole('button',{name:"Enable saved-operation access",exact:true}).click();
    await expect(page.getByText("This device can continue saved operations and Bitcoin recovery.",{exact:true})).toBeVisible();
    let releases=0;
    const stop=f.serviceHook(async(request,phase)=>{
      if(request.operation!=="writer"||phase!=="request")return;
      const command=JSON.parse(request.payload).command;
      if(command.action==="release")releases++;
      if(command.action!=="status")return;
      await f.fulfillService(request,200,{fence:"1",device:command.device,expires_at:new Date(Date.now()+120000).toISOString(),active_operation:'ab'.repeat(32)});return false;
    });
    await assert.rejects(releaseWriter(page),/remains fenced/);
    expect(releases).toBe(0);
    await expect(page.getByRole('button',{name:'Check completion',exact:true})).toBeVisible();
    stop();await releaseWriter(page);
  }finally{await f.close();await one.close();await two.close();}
});

test("two browser profiles coordinate one writer, retry a lost claim exactly and hand over authority", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const original = await browser.newContext();
  const restored = await browser.newContext();
  const f=await boardingFixture(),one=await relayFixture(),two=await relayFixture();
  try {
    for(const context of [original,restored])await context.route('https://**',route=>route.abort());
    const a = await original.newPage();
    const b = await restored.newPage();
    await a.goto(f.url);
    const phrase = await createWallet(a);
    await configureRecovery(a,[one.url,two.url]);
    await b.goto(f.url);
    await restoreWallet(b, phrase,true);
    const claims: string[] = [];
    let lose=true;
    f.serviceHook(async(request,phase)=>{
      if(request.operation!=="writer")return;
      const command=JSON.parse(request.payload).command;
      if(command.action!=="claim")return;
      if(phase==="request")claims.push(request.payload);
      if(phase==="reply"&&lose){lose=false;return false;}
    });
    await openSettingsSection(a,"advanced");
    await a.getByRole("button", { name: "Enable saved-operation access" }).click();
    await expect(
      a.getByText("This device can continue saved operations and Bitcoin recovery.", { exact: true }),
    ).toBeVisible({timeout:30000});
    expect(claims.length).toBe(2);
    expect(claims[0]).toBe(claims[1]);
    let peerClaims=0;
    const stopClaims=f.serviceHook(async(request,phase)=>{if(phase==='request'&&request.operation==='writer'&&JSON.parse(request.payload).command.action==='claim')peerClaims++;});
    await configureRecovery(b,[one.url,two.url]);
    await openSettingsSection(b,"advanced");
    await expect(b.getByRole('button',{name:"Enable saved-operation access",exact:true})).toHaveCount(0);
    await b.getByRole('button',{name:'Check again',exact:true}).click();
    expect(peerClaims).toBe(0); // Checking an active peer never takes control.
    await releaseWriter(a);
    await expect(
      a.getByRole("button", { name: "Enable saved-operation access" }),
    ).toBeEnabled();
    await b.getByRole('button',{name:'Check again',exact:true}).click();
    await b.getByRole("button", { name: "Enable saved-operation access" }).click();
    await expect.poll(()=>peerClaims).toBe(1);stopClaims();
    await expect(
      b.getByText("This device can continue saved operations and Bitcoin recovery.", { exact: true }),
    ).toBeVisible();
    await openSettingsSection(a,"advanced");
    await writerAction(a,"Check device status");
    await expect(
      a.getByText("This device can continue saved operations and Bitcoin recovery.", { exact: true }),
    ).toHaveCount(0);
    await expect(a.getByRole("button", { name: "Send", exact:true, includeHidden:true })).toBeDisabled();
    await expect(b.getByRole("button", { name: "Send", exact:true, includeHidden:true })).toBeDisabled();
    await b
      .getByRole("button", { name: "Disable saved-operation access", exact: true })
      .click();
  } finally {
    await original.close();
    await restored.close();
    await f.close();await one.close();await two.close();
  }
});
