import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {receiveArkAddress,createWallet} from "./helpers";
import {navigate,openPayment} from "../../scripts/live-browser";

// New ordinary payments have SDK durability; relay/writer failure is no longer
// an authorization gate. Exact retained journals are exercised by SDK fixtures.
test("ordinary amount review remains actionable and spends nothing on validation failure",async({browser})=>{
  const a=await relayFixture(),b=await relayFixture(),f=await boardingFixture({recoveryRelays:[a.url,b.url]}),context=await browser.newContext();
  let releaseGraphs!:()=>void;
  const graphs=new Promise<void>(resolve=>{releaseGraphs=resolve;});
  await context.route("**/bitcoin/api/tx/*/hex",async route=>{await graphs;await route.continue().catch(()=>{});});
  const effects:string[]=[];
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&(request.operation==="writer"||request.operation==="execute")){effects.push("writer");return false;}});
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await page.keyboard.press("Escape");
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    a.rejectWrites=true;b.rejectWrites=true;
    await openPayment(page,"ark");await page.getByLabel("Recipient").fill(address);
    await page.getByLabel("Amount in sats").fill("12");
    await expect(page.getByRole("button",{name:"Review payment",exact:true})).toBeDisabled();
    await expect(page.getByText(/at least 330 sats/).first()).toBeVisible();
    await page.getByLabel("Amount in sats").fill("100000");
    await expect(page.getByText("58,000 sats short",{exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Review payment",exact:true}).click();
    await expect(page.getByText("58,000 sats short",{exact:true})).toBeVisible();
    await page.getByRole("button",{name:"Send 100000 sats",exact:true}).click();
    await expect(page.getByRole("alert")).toContainText("available, unreserved Ark funds");
    expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
    expect(a.writes).toEqual([]);expect(b.writes).toEqual([]);expect(effects).toEqual([]);expect(f.calls.bitcoinBroadcast).toBe(0);
    const edit=page.getByRole("button",{name:"Edit payment",exact:true});
    if(await edit.isVisible())await edit.click(); // HD receive rotation can already invalidate the review.
    await expect(page.getByLabel("Recipient")).toHaveValue(address);
    await expect(page.getByLabel("Amount in sats")).toHaveValue("100000");
  }finally{releaseGraphs();await context.unrouteAll({behavior:"ignoreErrors"});await context.close();await f.close();await a.close();await b.close();}
});
