import {expect, test} from "@playwright/test";
import {boardingFixture} from "./boarding-fixture";
import {createWallet,unlockWallet} from "./helpers";
import {navigate} from "../../scripts/live-browser";

test("a trade button in an empty browser offers the app without requesting wallet secrets",async({page})=>{
  const tag="ab".repeat(32);
  await page.goto("/#trade/"+tag);
  const link=page.getByRole("link",{name:"Open in Arket app"});
  await expect(link).toHaveAttribute("href","arket-trade://open/"+tag);
  await expect(page.getByRole("button",{name:"Restore wallet"})).toHaveCount(0);
  expect(page.workers()).toHaveLength(0);
  await page.getByRole("button",{name:"Dismiss",exact:true}).click();
  await expect(page.getByRole("button",{name:"Create wallet"})).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  for(const bad of [tag+"?to=other",tag.toUpperCase(),tag.slice(1)]){
    await page.goto("/#trade/"+bad);
    await expect(link).toHaveCount(0);
  }
});

test("Telegram pairing and independent offer filters survive closing the wallet",async({browser})=>{
  test.setTimeout(120000);
  const f=await boardingFixture({telegram:true}),context=await browser.newContext({viewport:{width:390,height:844}});
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage();
    const button=(name:string)=>page.getByRole("button",{name,exact:true});
    await page.goto(f.url);
    await createWallet(page);
    await button("Telegram alerts").click();
    const trades=page.getByRole("switch",{name:"Trade updates"});
    const offers=page.getByRole("switch",{name:"New offers"});
    await expect(trades).toBeChecked({timeout:30000});
    await offers.click();
    await button("Add offer filter").click();
    await button("Buy").click();
    await page.getByLabel("Currency",{exact:true}).selectOption("USD");
    const methods=page.getByLabel("Payment method",{exact:true});
    await expect(methods.locator("option").nth(1)).toHaveText("Zelle");
    await expect(methods.locator('option[value="cash"]')).toHaveCount(0);
    await methods.selectOption("wise");
    await expect(page.locator(".method-filter-control img")).toHaveAttribute("src","/assets/payment-methods/wise.svg");
    await page.getByLabel("Minimum amount").fill("50.25");
    await page.getByLabel("Maximum amount").fill("90");
    await page.getByLabel("Min premium (%)").fill("-1.5");
    await page.getByLabel("Max premium (%)").fill("2");
    await button("Add filter").click();
    await button("Connect Telegram").click();
    const link=await page.getByRole("link",{name:"Open Telegram"}).getAttribute("href");
    expect(link).toMatch(/^https:\/\/t\.me\/ArketFixtureBot\?start=[\w-]{43}$/);
    const token=new URL(link!).searchParams.get("start")!;
    await page.close();

    // No client is running during the private /start exchange.
    const message=await f.startTelegram(token);
    const code=message.match(/\b[0-9]{6}\b/)![0];
    const wallet=await context.newPage();
    await wallet.goto(f.url);
    await unlockWallet(wallet,false);
    await navigate(wallet,"Settings");
    const click=(name:string)=>wallet.getByRole("button",{name,exact:true}).click({timeout:20000});
    await click("Telegram alerts");
    await expect(wallet.getByText("Buy · USD · Wise")).toBeVisible({timeout:20000});
    await expect(wallet.getByText(/50\.25.*90\.00 USD.*-1\.5% to \+2%/)).toBeVisible();
    await wallet.getByLabel("Confirmation code").fill(code);
    await click("Enable alerts");
    await expect(wallet.getByText("Connected to @ArketFixtureBot")).toBeVisible({timeout:20000});
    await wallet.getByRole("switch",{name:"Trade updates"}).click();
    await click("Save changes");
    await expect(wallet.getByText("Alert settings saved.")).toBeVisible();
    await navigate(wallet,"Settings");
    await f.expireSessions();
    await click("Telegram alerts");
    await expect(wallet.getByRole("switch",{name:"Trade updates"})).not.toBeChecked();
    await expect(wallet.getByRole("switch",{name:"New offers"})).toBeChecked({timeout:20000});
    await click("Send test");
    await expect(wallet.getByText(/Test alert queued/)).toBeVisible();
    await click("Disconnect Telegram");
    await click("Disconnect");
    await expect(wallet.getByText("Telegram disconnected.")).toBeVisible();
  }finally{await context.close();await f.close();}
});

test("Telegram settings stay disabled when the coordinator has no bot",async({browser})=>{
  const f=await boardingFixture(),context=await browser.newContext();
  await context.route("https://**",route=>route.abort());
  try{
    const page=await context.newPage();
    await page.goto(f.url);
    await createWallet(page);
    await page.getByRole("button",{name:"Telegram alerts",exact:true}).click();
    await expect(page.getByText(/Telegram alerts are unavailable on this platform/)).toBeVisible({timeout:20000});
    await expect(page.getByRole("button",{name:"Connect Telegram"})).toHaveCount(0);
  }finally{await context.close();await f.close();}
});
