import {installSubmittedCase} from "./admin-case-fixture";
import {loginFixtureAdmin} from "./amber-fixture";
import { test, expect } from "@playwright/test";
import { SingleKey } from "@arkade-os/sdk";
import { details, verifyRuling } from "../src/trade/model";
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
    const evidenceIDs=await installSubmittedCase(network,f);
    await page.goto(network.adminURL);
    await expect(page.getByRole("heading", { name: "Administration", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Sign in with Amber" })).toBeVisible();

    await loginFixtureAdmin(page,network.arbiterKey);
    // Cookies on a loopback host can reach both ports. Only the admin origin
    // may use the session or sign it out.
    expect((await context.request.get(network.url+"/api/admin/session")).status()).toBe(404);
    expect((await context.request.post(network.adminURL+"/api/admin/logout",{headers:{Origin:network.url}})).status()).toBe(403);
    const call=async(path:string,body:unknown)=>context.request.post(network.adminURL+"/api/admin/"+path,{headers:{Origin:network.adminURL},data:body});
    const review=await call("review",{trade:f.trade.id});
    expect(review.status(),await review.text()).toBe(200);
    const result=await review.json();
    expect(result.evidence).toHaveLength(2);
    expect(result.evidence).toContainEqual(expect.objectContaining({
      actor: f.buyerMember.actor, value: expect.objectContaining({statement: expect.stringContaining("I sent the agreed payment.")}),
    }));
    const decision={trade:f.trade.id,revision:result.trade.revision,generation:f.data.generation,evidenceIDs,allocation:["principal","maker_bond","taker_bond"].map(role=>({role,buyerBps:0,sellerBps:9000,arbiterBps:1000})),approvers:"either"};
    expect((await call("ruling",{...decision,revision:"0"})).status()).toBe(409);
    const first=await call("ruling",decision);
    expect(first.status(),await first.text()).toBe(200);
    const receipt=await first.json();
    expect((await (await call("ruling",decision)).json()).command_id).toBe(receipt.command_id);
    expect((await call("ruling",{...decision,approvers:"seller"})).status()).toBe(409);
    expect(network.calls.submitArk+network.calls.finalizeArk+network.calls.bitcoin).toBe(0);
  } finally { await context.close(); f.close(); await network.close(); }
});

test("Amber can confirm an empty review only after the statement deadline, signing its exact cutoff", async ({page}) => {
  test.setTimeout(90_000);
  const network = await boardingFixture();
  const f = await tradeCryptoFixture("buyer", undefined, undefined, SingleKey.fromPrivateKey(network.arbiterKey.slice()));
  try {
    await installSubmittedCase(network, f, "expired-empty");
    await page.goto(network.adminURL);
    await loginFixtureAdmin(page, network.arbiterKey);
    await page.getByLabel("Trade ID", {exact: true}).fill(f.trade.id);
    await page.getByRole("button", {name: "Review submissions", exact: true}).click();
    await expect(page.locator(".statement-time")).toContainText("Passed");
    await expect(page.getByText("Deadline missed", {exact: true})).toHaveCount(2);
    const review = page.getByRole("button", {name: "Review ruling", exact: true});
    await expect(review).toBeDisabled();
    await page.getByRole("checkbox", {name: /Neither trader submitted a statement/}).check();
    await review.click();
    const response = page.waitForResponse("**/api/admin/ruling");
    await page.getByRole("dialog", {name: "Confirm ruling"}).getByRole("button", {name: "Confirm ruling", exact: true}).click();
    const ruling = await response;
    expect(ruling.status(), await ruling.text()).toBe(200);
    await expect(page.getByRole("heading", {name: "Exact ruling saved."})).toBeVisible();
    const saved = await network.trade(f.trade.id);
    verifyRuling(saved);
    expect(JSON.parse(details(saved).ruling!.command.payload)).toMatchObject({
      evidenceIDs: [], noStatementsAt: f.data.statementDeadline,
    });
    expect(network.calls.submitArk + network.calls.finalizeArk + network.calls.bitcoin).toBe(0);
  } finally { f.close(); await network.close(); }
});
