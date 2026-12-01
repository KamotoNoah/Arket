import {test,expect} from "@playwright/test";
import {createServer} from "vite";
import {realpathSync} from "node:fs";
import {uiCapture} from "./ui-review";
import {openDisclosure} from "./helpers";

async function fixture(page:import("@playwright/test").Page,name:"templateFixture"|"pendingActivityFixture"){
 const server=await createServer({configFile:"web/vite.config.ts",server:{host:"127.0.0.1",port:0,strictPort:false,hmr:false,fs:{allow:[process.cwd(),realpathSync("node_modules")]}}});
 await server.listen();const address=server.httpServer!.address();if(!address||typeof address==="string")throw Error("No fixture address");
 await page.goto(`http://127.0.0.1:${address.port}/wasm_exec.js`);
 await page.evaluate(async name=>{const module=await import(/* @vite-ignore */ "/test/"+"pending-activity-browser.tsx");(window as any).review=await module[name]();},name);
 return {close:async()=>{await page.evaluate(()=>(window as any).review.close());await server.close();}};
}
for(const width of [1440,390])test(`pending exact trade observation leaves ordinary activity interactive at ${width}px`,async({page})=>{
 await page.setViewportSize({width,height:844});const f=await fixture(page,"pendingActivityFixture");
 try{
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toBeVisible();
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toBeInViewport({ratio:1});
  await expect.poll(()=>page.evaluate(()=>(window as any).review.stats.provider)).toBe(1);
  await page.getByRole("button",{name:"View receipt",exact:true}).click();await expect(page.getByRole("dialog")).toContainText("1,234 sats");await page.keyboard.press("Escape");
  for(let i=0;i<20;i++)await page.evaluate(()=>(window as any).review.hint());
  expect(await page.evaluate(()=>(window as any).review.stats)).toMatchObject({storage:1,provider:1,financial:0});
  await page.evaluate(()=>document.fonts.ready);expect(await page.evaluate(()=>document.fonts.check("14px 'Geist Variable'"))).toBe(true);
  await uiCapture(page,`activity-pending/${width}`,"ordinary-visible-while-trade-held",true);
  await page.evaluate(()=>(window as any).review.release(true));
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toBeVisible();
  await page.evaluate(()=>(window as any).review.settle());await expect.poll(()=>page.evaluate(()=>(window as any).review.stats.notices)).toBe(1);
  await page.evaluate(()=>(window as any).review.replace());await expect(page.getByText("Ark transfer · 4,321 sats",{exact:true})).toBeVisible();
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
 }finally{await f.close();}
});

test("template reads, writes, reopen and accounts keep one current collection",async({page})=>{
 test.setTimeout(60000);const f=await fixture(page,"templateFixture"),dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 try{
  await page.evaluate(async()=>{(window as any).review.failRead();await (window as any).review.show();});
  await expect(dialog.getByRole("button",{name:"Retry templates",exact:true})).toBeVisible();
  await expect(dialog.getByLabel("Offer template",{exact:true})).toBeDisabled();
  const advance=dialog.getByRole("button",{name:"Continue",exact:true});
  await advance.click();
  const methods=dialog.getByRole("button",{name:"Payment methods",exact:true});
  await methods.click();
  await dialog.getByRole("option",{name:"ACH transfer",exact:true}).click();
  await methods.click();
  await advance.click();
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("100.00");
  await advance.click();
  await advance.click();
  await openDisclosure(page,"Manage templates");await dialog.getByLabel("Template name").fill("Cannot overwrite unread list");
  await expect(dialog.getByRole("button",{name:"Save preset",exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>(window as any).review.stats.writes)).toBe(0);
  await dialog.getByRole("button",{name:"Retry templates",exact:true}).click();await expect(dialog.getByLabel("Offer template")).toBeEnabled();
  await dialog.getByLabel("Offer template").selectOption("A");await openDisclosure(page,"Manage templates");await dialog.getByLabel("Template name").fill("Renamed A");
  await page.evaluate(()=>{(window as any).heldWrite=(window as any).review.holdWrite();});await dialog.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldWrite.entered)).toBe(true);
  await page.evaluate(async()=>{await (window as any).review.show("A",false);await (window as any).review.show("A",true);});
  await expect(dialog.getByLabel("Offer template")).toBeDisabled();
  await page.evaluate(()=>(window as any).heldWrite.resolve());await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:"Renamed A"})).toHaveCount(1);
  await page.evaluate(async()=>{await (window as any).review.show("A",false);(window as any).heldRead=(window as any).review.holdRead();await (window as any).review.show("A",true);});
  await expect.poll(()=>page.evaluate(()=>(window as any).heldRead.entered)).toBe(true);
  await page.evaluate(()=>(window as any).review.show("B",true));await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:"Original B"})).toHaveCount(1);
  await page.evaluate(()=>(window as any).heldRead.resolve());await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:"Renamed A"})).toHaveCount(0);
  await dialog.getByLabel("Offer template").selectOption("B");await openDisclosure(page,"Manage templates");await dialog.getByLabel("Template name").fill("Renamed B");
  await page.evaluate(()=>{(window as any).heldB=(window as any).review.holdWrite();});await dialog.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldB.entered)).toBe(true);
  await page.evaluate(()=>(window as any).review.show("A",true));await expect(dialog.getByLabel("Offer template")).toBeEnabled();
  await dialog.getByLabel("Offer template").selectOption("A");await openDisclosure(page,"Manage templates");await dialog.getByLabel("Template name").fill("Latest A");await dialog.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option:checked")).toHaveText("Latest A");
  await page.evaluate(()=>(window as any).heldB.resolve());await expect(dialog.getByLabel("Offer template").locator("option:checked")).toHaveText("Latest A");
  expect(await page.evaluate(()=>(window as any).review.stats)).toMatchObject({writes:3,offers:0});
  await page.evaluate(()=>document.fonts.ready);expect(await page.evaluate(()=>document.fonts.check("14px 'Geist Variable'"))).toBe(true);
  await uiCapture(page,"templates-lifecycle","current-account",true);
 }finally{await f.close();}
});
test("a refused template edit reloads the collection without replacing the offer draft",async({page})=>{
 await page.setViewportSize({width:390,height:844});
 const f=await fixture(page,"templateFixture"),dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 try{
  await page.evaluate(()=>(window as any).review.show());
  await dialog.getByLabel("Offer template").selectOption("A");
  for(let i=0;i<4;i++)await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  const review=dialog.getByRole("button",{name:"Confirm offer terms",exact:true});
  await expect(review).toBeEnabled();
  await openDisclosure(page,"Manage templates");
  await dialog.getByLabel("Template name").fill("Refused rename");
  await page.evaluate(()=>{(window as any).heldWrite=(window as any).review.holdWrite(true);});
  await dialog.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldWrite.entered)).toBe(true);
  await page.evaluate(()=>(window as any).heldWrite.resolve());
  await expect(dialog.getByRole("status")).toContainText("Could not save your templates");
  await dialog.getByRole("button",{name:"Retry templates",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option")).toHaveText(["Custom offer","Original A"]);
  await expect(review).toBeEnabled();
  expect(await page.evaluate(()=>(window as any).review.stats)).toMatchObject({writes:1,offers:0});
 }finally{await f.close();}
});

for(const failed of [false,true])test(`template settings retain ordering across draft-created wizard remount: ${failed?"refused save":"saved"}`,async({page})=>{
 const f=await fixture(page,"templateFixture"),dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 try{
  await page.evaluate(()=>(window as any).review.show());
  await dialog.getByLabel("Offer template").selectOption("A");
  for(let i=0;i<4;i++)await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await openDisclosure(page,"Manage templates");await dialog.getByLabel("Template name").fill("First save");
  await page.evaluate(failed=>{(window as any).heldWrite=(window as any).review.holdWrite(failed);},failed);
  await dialog.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldWrite.entered)).toBe(true);
  await dialog.getByRole("button",{name:"Confirm offer terms",exact:true}).click();
  await dialog.getByRole("button",{name:"Create offer draft",exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).review.stats.offers)).toBe(1);
  await page.evaluate(()=>(window as any).review.show());await expect(dialog.getByLabel("Offer template")).toBeDisabled();
  await page.evaluate(()=>(window as any).heldWrite.resolve());
  await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:failed?"Original A":"First save"})).toHaveCount(1);
  await dialog.getByLabel("Offer template").selectOption("A");await openDisclosure(page,"Manage templates");
  await dialog.getByLabel("Template name").fill("Newer save");await dialog.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option:checked")).toHaveText("Newer save");
  expect(await page.evaluate(async()=>(await (window as any).review.saved("A"))[0].name)).toBe("Newer save");
  expect(await page.evaluate(()=>(window as any).review.stats.writes)).toBe(2);
  await uiCapture(page,"templates-remount",failed?"failed-save-recovered":"newest-save-durable",true);
 }finally{await f.close();}
});
