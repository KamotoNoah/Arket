import {expect,type Locator,type Page} from "@playwright/test";
import {fiatForSats} from "../web/src/trade/catalog";

// Activity retains hidden progress space to preserve scroll. Only visible
// progress blocks a runner; this helper never retries a financial command.
export const walletIdle=(page:Page,timeout=120000)=>expect(page.locator(".loading-status:visible")).toHaveCount(0,{timeout});

export async function enterRestorePhrase(page: Page, phrase: string, ordinary = false) {
  await page.getByRole("button", { name: ordinary ? "Import an ordinary wallet" : "Restore an Arket account", exact: true }).click();
  if (ordinary) {
    const confirm = page.getByRole("button", { name: "Continue with import", exact: true });
    await expect(confirm).toBeDisabled();
    await page.getByRole("checkbox", { name: /Arket trade recovery is not included/ }).check();
    await confirm.click();
  }
  await page.getByLabel("Word 1", { exact: true }).fill(phrase);
  await page.getByRole("button", { name: "Continue", exact: true }).click();
}

export async function chooseReceiveFormat(scope:Page|Locator,name:"Ark"|"Bitcoin"|"Lightning"|"Unified"){
 const formats=scope.locator("details:has([aria-label='Receive method'])");
 await formats.waitFor();
 if(await formats.getAttribute("open")===null)await formats.locator("summary").click();
 await formats.getByRole("tab",{name,exact:true}).click();
}

export async function chooseOfferCurrency(dialog:Locator,code:string){
 await dialog.getByRole("button",{name:/^Currency /}).click();
 await dialog.getByRole("listbox",{name:"Currencies",exact:true}).getByRole("option",{name:new RegExp(`^${code} `)}).click();
}

export async function replaceOfferMethod(dialog:Locator,method:string){
 const trigger=dialog.getByRole("button",{name:"Payment methods",exact:true});
 const selected=dialog.getByRole("listbox",{name:"Payment methods",exact:true}).getByRole("option",{selected:true});
 await trigger.click();
 while(await selected.count()){
  await selected.first().click();
  await trigger.click();
 }
 await dialog.getByLabel("Search payment methods").fill(method);
 await dialog.getByRole("option",{name:method,exact:true}).click();
}

// Drive the same draft-only steps as a user. Funding still needs its own exact
// confirmation through confirmTradeAction; this helper never locks funds.
export async function prepareOfferReview(page:Page,options:{role?:"buyer"|"seller";minimum?:string;maximum?:string;currency?:string;method?:string;contractDescription?:string}={}){
 const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 await expect(dialog).toBeVisible();
 const side=dialog.getByRole("radio",{name:options.role==="seller"?/^Sell Bitcoin\b/:/^Buy Bitcoin\b/});
 if(!await side.isChecked())await side.check();
 await expect(side).toBeChecked();
 await dialog.getByRole("button",{name:"Continue",exact:true}).click();
 if(options.currency)await chooseOfferCurrency(dialog,options.currency);
 const trigger=dialog.getByRole("button",{name:"Payment methods",exact:true});
 if(options.method)await replaceOfferMethod(dialog,options.method);
 else if((await trigger.textContent())?.includes("Select payment methods"))await replaceOfferMethod(dialog,options.currency==="EUR"?"SEPA transfer":"ACH transfer");
 await expect(dialog.getByRole("button",{name:"Continue",exact:true})).toBeEnabled();
 const currency=options.currency??"USD";
 if(options.maximum)await dialog.getByRole("button",{name:"Amount range",exact:true}).click();
 const minimum=dialog.getByLabel(`${options.maximum?"Minimum amount":"Amount"} (${currency})`,{exact:true});
 if(options.minimum!==undefined)await minimum.fill(options.minimum);
 else if(!await minimum.inputValue()){
  const quote=await dialog.getByText(/^1 BTC [=≈] [\d,.]+ /).textContent();
  const rate=quote?.match(/^1 BTC [=≈] ([\d,.]+) /)?.[1].replaceAll(",","");
  if(!rate)throw new Error("Could not read the offer rate to enter the trade amount.");
  await minimum.fill(fiatForSats("100000",{currency,rate}));
 }
 if(options.maximum)await dialog.getByLabel(`Maximum amount (${currency})`,{exact:true}).fill(options.maximum);
 await dialog.getByRole("button",{name:"Continue",exact:true}).click();
 await dialog.getByRole("button",{name:"Continue",exact:true}).click();
 if(options.contractDescription!==undefined){
  await dialog.getByText("Instructions for the taker (optional)",{exact:true}).click();
  await dialog.getByLabel("Public instructions",{exact:true}).fill(options.contractDescription);
 }
 await dialog.getByRole("button",{name:"Continue",exact:true}).click();
 await expect(dialog.getByRole("button",{name:"Save draft",exact:true})).toBeVisible();
}

// Persona confirmation creates only the unfunded draft. The separate exact
// deposit approval remains confirmTradeAction's responsibility.
export async function confirmOffer(page:Page){
 const dialog=page.getByRole("dialog",{name:"Create an offer",exact:true});
 await dialog.getByRole("button",{name:"Save draft",exact:true}).click();
}

export async function navigate(page:Page,name:"Home"|"Market"|"Trades"|"Activity"|"Settings"){
  const dialog=page.getByRole("dialog");
  if(await dialog.isVisible())await page.keyboard.press("Escape");
  const navigation=page.getByRole("navigation",{name:"Main navigation"});
  const link=navigation.getByRole("button",{name:name==="Trades"?"Your trades":name,exact:true});
  if(name==="Trades"&&!await link.isVisible()){
    const screen=page.getByRole("main",{name:"Your trades",exact:true});
    if(await screen.isVisible())return;
    await navigate(page,"Market");
    await page.getByRole("button",{name:"Your offers",exact:true}).or(link).first().click();
    await expect(screen).toBeVisible();
    return;
  }
  await link.click();
  await expect(link).toHaveAttribute("aria-current","page");
}

export async function openSavedTrade(page:Page,id:string,history=false){
  if(!history&&await page.locator(`[data-trade-id="${id}"][data-trade-state]:visible`).isVisible())return;
  await navigate(page,history?"Activity":"Trades");
  const screen=page.getByRole("main",{name:history?"Activity":"Your trades",exact:true});
  const open=screen.locator(`[data-activity-trade="${id}"]:visible`).or(
    screen.locator(`[data-owned-offer="${id}"]:visible`).getByRole("button",{name:/^(Continue|View progress|Open offer)$/}),
  );
  const back=screen.getByRole("button",{name:"Back to your trades",exact:true});
  if(history)await screen.getByRole("tab",{name:"Trade history",exact:true}).click();
  if(!await open.isVisible()&&await back.isVisible()){await back.click();await walletIdle(page);}
  await open.click();
}

const settingsLabels={advanced:"Advanced tools",wallet:"Wallet settings",recovery:"Backup & recovery",lock:"Wallet lock"} as const;
type SettingsPage = keyof typeof settingsLabels;
const disclosureSections:Record<string,SettingsPage>={
  "Service address":"wallet",
  "Payment recovery details":"advanced","Escrow-preserving packages":"advanced",
  "Advanced recovery service addresses":"recovery","Previous recovery locations":"recovery",
  "Exit access details":"advanced",
};
export async function openSettingsSection(page:Page,section:SettingsPage){
  const name=settingsLabels[section];
  const heading=page.getByRole("heading",{level:1,name,exact:true});
  if(await heading.isVisible())return;
  const menu=page.getByRole("navigation",{name:"Settings sections"});
  if(!await menu.isVisible())await navigate(page,"Settings");
  await menu.getByRole("button",{name,exact:true}).click();
  await expect(heading).toBeVisible();
}
export async function openDisclosure(page:Page,title:string|RegExp){
  const section=typeof title==="string"?disclosureSections[title]:undefined;
  if(section)await openSettingsSection(page,section);
  const summary=page.locator("summary").filter({hasText:title,visible:true});
  if(await summary.locator("..").getAttribute("open")===null)await summary.click();
}

// Opening a saved receipt never dispatches or repeats its financial operation.
export async function openPayment(page:Page,rail:"ark"|"bitcoin"|"lightning"){
  await navigate(page,"Home");
  const saved=page.getByRole("button",{name:rail==="bitcoin"?"View withdrawal":rail==="lightning"?"View Lightning payment":"View payment",exact:true});
  if(await saved.isVisible())await saved.click();
  else await page.getByRole("button",{name:"Send",exact:true}).click();

}

export async function selectManualPairing(page:Page){
  await openDisclosure(page,"Advanced");
  const manual=page.getByRole("dialog").getByRole("checkbox",{name:/^Manual (pairing|funding)$/});
  if(!await manual.isChecked())await manual.check();
}

// Financial confirmation stays in the normal UI. Reopen only an explicitly
// invalidated, still-disabled review; never retry a dispatched financial action.
export async function confirmTradeAction(page:Page,name:string|RegExp,{manualPairing=false}={}){
  for(let attempt=0;attempt<2;attempt++){
    if(typeof name==="string"&&["Ask to cancel","Open dispute"].includes(name))
      await openDisclosure(page,/Resolve this trade|More trade options/);
    const action=page.getByRole("button",{name,exact:typeof name==="string"});
    if(name==="Open dispute")await expect(action).toBeEnabled({timeout:65000});
    await action.click();
    const dialog=page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    if(manualPairing)await selectManualPairing(page);
    const confirm=dialog.getByRole("button",{name:/^(Lock [\d,]+ sats to escrow|Ask to cancel|Confirm payment and release|Close offer|Agree and return funds|Open dispute|Confirm and secure trade)$/});
    try{await confirm.click();await expect(dialog).not.toBeVisible();return;}
    catch(error){
      if(attempt||!await dialog.getByText("This trade changed. Close this review and check the updated terms.",{exact:true}).isVisible()||!await confirm.isDisabled())throw error;
      await page.keyboard.press("Escape");
    }
  }
}

export async function reviewFundedTake(taker:Page){
  await taker.getByRole("button",{name:/^Lock [\d,]+ sats and accept offer$/}).click();
}
export async function confirmFundedTake(taker:Page){
  await taker.getByRole("dialog").getByRole("button",{name:/^Lock [\d,]+ sats to escrow$/}).click();
}

export async function takeOffer(taker:Page){
  await reviewFundedTake(taker);
  await confirmFundedTake(taker);
}

export async function reviewRuling(page:Page,shares:{buyer:number;seller:number;arbiter:number},approvers:"buyer"|"seller"|"either"="either"){
 for(const role of ["principal","maker_bond","taker_bond"])for(const [recipient,value]of Object.entries(shares))
  await page.locator(`fieldset[data-contribution="${role}"]`).getByLabel(`${recipient==="buyer"?"Buyer":recipient==="seller"?"Seller":"Platform"} (%)`,{exact:true}).fill(String(value));
 await page.getByLabel("Who may approve",{exact:true}).selectOption(approvers);
 const acknowledgement=page.getByRole("checkbox",{name:/I reviewed every submitted statement/});
 if(!await acknowledgement.isChecked()){await acknowledgement.focus();await acknowledgement.press("Space");}
 await expect(acknowledgement).toBeChecked();
 await page.getByRole("button",{name:"Review ruling",exact:true}).click();
}
