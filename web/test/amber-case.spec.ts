import {installSubmittedCase} from "./admin-case-fixture";
import {loginFixtureAdmin} from "./amber-fixture";
import { test, expect } from "@playwright/test";
import { SingleKey } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { tradeCryptoFixture } from "./trade-fixture";

test("Amber case endpoints bind a ruling retry to the original decision", async ({ browser }) => {
  test.setTimeout(90000);
  const network = await boardingFixture();
  const f = await tradeCryptoFixture("buyer", undefined, undefined, SingleKey.fromPrivateKey(network.arbiterKey.slice()));
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const page = await context.newPage(), errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  try {
    const evidence=await installSubmittedCase(network,f);
    await page.goto(network.url + "/#admin");
    await expect(page.getByRole("heading", { name: "Administration", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Sign in with Amber" })).toBeVisible();

    await loginFixtureAdmin(page,network.arbiterKey);
    const call=async(path:string,body:unknown)=>context.request.post(network.url+"/api/admin/"+path,{headers:{Origin:network.url},data:body});
    const review=await call("review",{trade:f.trade.id});
    expect(review.status(),await review.text()).toBe(200);
    const result=await review.json();
    expect(result.evidence[0].value.statement).toContain("I sent the agreed payment.");
    const decision={trade:f.trade.id,revision:result.trade.revision,generation:f.data.generation,evidenceIDs:[evidence.command.command_id],allocation:["principal","maker_bond","taker_bond"].map(role=>({role,buyerBps:0,sellerBps:9000,arbiterBps:1000})),approvers:"either"};
    expect((await call("ruling",{...decision,revision:"0"})).status()).toBe(409);
    const first=await call("ruling",decision);
    expect(first.status(),await first.text()).toBe(200);
    const receipt=await first.json();
    expect((await (await call("ruling",decision)).json()).command_id).toBe(receipt.command_id);
    expect((await call("ruling",{...decision,approvers:"seller"})).status()).toBe(409);
    expect(network.calls.submitArk+network.calls.finalizeArk+network.calls.bitcoin).toBe(0);
  } finally { await context.close(); f.close(); await network.close(); }
});
