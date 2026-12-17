import {expect,type Page} from "@playwright/test";
import {test} from "./module-test";
import {uiCapture} from "./ui-review";


async function expectArketTypeface(page:Page){
 const result=await page.evaluate(async()=>{
  const faces=await document.fonts.load('500 16px "Arket Sans"', "1234567890");
  const number=document.createElement("span");
  number.style.cssText="position:absolute;visibility:hidden;font-size:32px;white-space:nowrap";
  document.body.append(number);
  const widths=(variant:string)=>new Set([... "0123456789"].map(digit=>{
   number.style.fontVariantNumeric=variant;
   number.textContent=digit;
   return number.getBoundingClientRect().width;
  })).size;
  const data={loaded:faces.some(face=>face.status==="loaded"),
   family:getComputedStyle(number).fontFamily.split(",")[0].trim().replaceAll('"',""),
   tabular:widths("lining-nums tabular-nums"),
   proportional:widths("lining-nums proportional-nums")};
  number.remove();
  return data;
 });
 expect(result).toMatchObject({loaded:true,family:"Arket Sans",tabular:1});
 expect(result.proportional).toBeGreaterThan(1);
}

async function openPresetManager(page:Page){
 await page.getByRole("button",{name:"Manage templates",exact:true}).click();
 return page.getByRole("dialog",{name:"Offer presets",exact:true});
}

async function fixture(page:Page,moduleURL:string,name:"templateFixture"|"pendingActivityFixture"){
 await page.goto(moduleURL);
 await page.evaluate(async name=>{const module=await import(/* @vite-ignore */ "/test/"+"pending-activity-browser.tsx");(window as any).review=await module[name]();},name);
 return ()=>page.evaluate(()=>(window as any).review.close());
}
for(const width of [1440,390])test(`pending exact trade observation leaves ordinary activity interactive at ${width}px`,async({page,moduleURL})=>{
 await page.setViewportSize({width,height:844});const close=await fixture(page,moduleURL,"pendingActivityFixture");
 try{
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toBeVisible();
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toBeInViewport({ratio:1});
  await expect.poll(()=>page.evaluate(()=>(window as any).review.stats.provider)).toBe(1);
  await page.getByRole("button",{name:"View receipt",exact:true}).click();await expect(page.getByRole("dialog")).toContainText("1,234 sats");await page.keyboard.press("Escape");
  for(let i=0;i<20;i++)await page.evaluate(()=>(window as any).review.hint());
  expect(await page.evaluate(()=>(window as any).review.stats)).toMatchObject({storage:1,provider:1,financial:0});
  await expectArketTypeface(page);
  await uiCapture(page,`activity-pending/${width}`,"ordinary-visible-while-trade-held",true);
  await page.evaluate(()=>(window as any).review.release(true));
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toBeVisible();
  await page.evaluate(()=>(window as any).review.settle());await expect.poll(()=>page.evaluate(()=>(window as any).review.stats.notices)).toBe(1);
  await page.evaluate(()=>(window as any).review.replace());await expect(page.getByText("Ark transfer · 4,321 sats",{exact:true})).toBeVisible();
  await expect(page.getByText("Ark transfer · 1,234 sats",{exact:true})).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
 }finally{await close();}
});

test("offer menus load artwork as options appear on scroll or search",async({page,moduleURL})=>{
 const close=await fixture(page,moduleURL,"templateFixture"),dialog=page.getByRole("dialog");
 try{
  await page.evaluate(()=>(window as any).review.show());
  await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  await dialog.getByRole("button",{name:/Currency USD/}).click();
  const flags=dialog.getByRole("listbox",{name:"Currencies"}).locator("img");
  await expect.poll(()=>flags.first().evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBeGreaterThan(0);
  await expect(flags.last()).not.toHaveAttribute("src");
  await flags.last().scrollIntoViewIfNeeded();
  await expect.poll(()=>flags.last().evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button",{name:"Payment methods",exact:true}).click();
  const last=dialog.getByRole("option").filter({has:page.locator("img")}).last();
  const method=(await last.innerText()).trim();
  await expect(last.locator("img")).not.toHaveAttribute("src");
  await dialog.getByLabel("Search payment methods").fill(method);
  const result=dialog.getByRole("option",{name:method,exact:true}).locator("img");
  await expect.poll(()=>result.evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBeGreaterThan(0);
 }finally{await close();}
});

test("template reads, writes, reopen and accounts keep one current collection",async({page,moduleURL})=>{
 test.setTimeout(60000);const close=await fixture(page,moduleURL,"templateFixture"),dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 try{
  await page.evaluate(async()=>{(window as any).review.failRead();await (window as any).review.show();});
  await expect(dialog.getByRole("button",{name:"Retry templates",exact:true})).toBeVisible();
  await expect(dialog.getByLabel("Offer template",{exact:true})).toHaveCount(0);
  const advance=dialog.getByRole("button",{name:"Continue",exact:true});
  await advance.click();
  const methods=dialog.getByRole("button",{name:"Payment methods",exact:true});
  await methods.click();
  await dialog.getByRole("option",{name:"ACH transfer",exact:true}).click();
  await dialog.getByLabel("Amount (USD)",{exact:true}).fill("100.00");
  await advance.click();
  await advance.click();
  await advance.click();
  await expect(dialog.getByRole("button",{name:"Save this order as preset",exact:true})).toBeDisabled();
  expect(await page.evaluate(()=>(window as any).review.stats.writes)).toBe(0);
  await dialog.getByRole("button",{name:"Retry templates",exact:true}).click();await expect(dialog.getByLabel("Offer template")).toBeEnabled();
  await dialog.getByLabel("Offer template").selectOption("A");let manager=await openPresetManager(page);await manager.getByLabel("Template name").fill("Renamed A");
  await page.evaluate(()=>{(window as any).heldWrite=(window as any).review.holdWrite();});await manager.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldWrite.entered)).toBe(true);
  await page.evaluate(async()=>{await (window as any).review.show("A",false);await (window as any).review.show("A",true);});
  await expect(dialog.getByLabel("Offer template")).toHaveCount(0);
  await page.evaluate(()=>(window as any).heldWrite.resolve());await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:"Renamed A"})).toHaveCount(1);
  await page.evaluate(async()=>{await (window as any).review.show("A",false);(window as any).heldRead=(window as any).review.holdRead();await (window as any).review.show("A",true);});
  await expect.poll(()=>page.evaluate(()=>(window as any).heldRead.entered)).toBe(true);
  await page.evaluate(()=>(window as any).review.show("B",true));await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:"Original B"})).toHaveCount(1);
  await page.evaluate(()=>(window as any).heldRead.resolve());await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:"Renamed A"})).toHaveCount(0);
  await dialog.getByLabel("Offer template").selectOption("B");manager=await openPresetManager(page);await manager.getByLabel("Template name").fill("Renamed B");
  await page.evaluate(()=>{(window as any).heldB=(window as any).review.holdWrite();});await manager.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldB.entered)).toBe(true);
  await page.evaluate(()=>(window as any).review.show("A",true));await expect(dialog.getByLabel("Offer template")).toBeEnabled();
  await dialog.getByLabel("Offer template").selectOption("A");manager=await openPresetManager(page);await manager.getByLabel("Template name").fill("Latest A");await manager.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option:checked")).toHaveText("Latest A");
  await page.evaluate(()=>(window as any).heldB.resolve());await expect(dialog.getByLabel("Offer template").locator("option:checked")).toHaveText("Latest A");
  expect(await page.evaluate(()=>(window as any).review.stats)).toMatchObject({writes:3,offers:0});
  await expectArketTypeface(page);
  await uiCapture(page,"templates-lifecycle","current-account",true);
 }finally{await close();}
});
test("a refused template edit reloads the collection without replacing the offer draft",async({page,moduleURL})=>{
 await page.setViewportSize({width:390,height:844});
 const close=await fixture(page,moduleURL,"templateFixture"),dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 try{
  await page.evaluate(()=>(window as any).review.show());
  await dialog.getByLabel("Offer template").selectOption("A");
  for(let i=0;i<4;i++)await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  const review=dialog.getByRole("button",{name:"Create offer draft",exact:true});
  await expect(review).toBeEnabled();
  const manager=await openPresetManager(page);
  await manager.getByLabel("Template name").fill("Refused rename");
  await page.evaluate(()=>{(window as any).heldWrite=(window as any).review.holdWrite(true);});
  await manager.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldWrite.entered)).toBe(true);
  await page.evaluate(()=>(window as any).heldWrite.resolve());
  await expect(manager.getByRole("status")).toContainText("Could not save your templates");
  await manager.getByRole("button",{name:"Retry templates",exact:true}).click();
  await manager.getByRole("button",{name:"Close Offer presets",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option")).toHaveText(["Custom offer","Original A"]);
  await expect(review).toBeEnabled();
  expect(await page.evaluate(()=>(window as any).review.stats)).toMatchObject({writes:1,offers:0});
 }finally{await close();}
});

for(const failed of [false,true])test(`template settings retain ordering across draft-created wizard remount: ${failed?"refused save":"saved"}`,async({page,moduleURL})=>{
 const close=await fixture(page,moduleURL,"templateFixture"),dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 try{
  await page.evaluate(()=>(window as any).review.show());
  await dialog.getByLabel("Offer template").selectOption("A");
  for(let i=0;i<4;i++)await dialog.getByRole("button",{name:"Continue",exact:true}).click();
  let manager=await openPresetManager(page);await manager.getByLabel("Template name").fill("First save");
  await page.evaluate(failed=>{(window as any).heldWrite=(window as any).review.holdWrite(failed);},failed);
  await manager.getByRole("button",{name:"Rename",exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).heldWrite.entered)).toBe(true);
  await manager.getByRole("button",{name:"Close Offer presets",exact:true}).click();
  await dialog.getByRole("button",{name:"Create offer draft",exact:true}).click();await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).review.stats.offers)).toBe(1);
  await page.evaluate(()=>(window as any).review.show());await expect(dialog.getByLabel("Offer template")).toHaveCount(0);
  await page.evaluate(()=>(window as any).heldWrite.resolve());
  await expect(dialog.getByLabel("Offer template").locator("option").filter({hasText:failed?"Original A":"First save"})).toHaveCount(1);
  await dialog.getByLabel("Offer template").selectOption("A");manager=await openPresetManager(page);
  await manager.getByLabel("Template name").fill("Newer save");await manager.getByRole("button",{name:"Rename",exact:true}).click();
  await expect(dialog.getByLabel("Offer template").locator("option:checked")).toHaveText("Newer save");
  expect(await page.evaluate(async()=>(await (window as any).review.saved("A"))[0].name)).toBe("Newer save");
  expect(await page.evaluate(()=>(window as any).review.stats.writes)).toBe(2);
  await uiCapture(page,"templates-remount",failed?"failed-save-recovered":"newest-save-durable",true);
 }finally{await close();}
});
