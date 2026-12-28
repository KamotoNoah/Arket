import {test,expect,type Page} from '@playwright/test';
import {ArkAddress} from '@arkade-os/sdk';
import {boardingFixture} from './boarding-fixture';
import {receiveArkAddress,createWallet,restoreWallet} from "./helpers";
import {navigate,prepareOfferReview,confirmOffer,confirmTradeAction,openSavedTrade} from "../../scripts/live-browser";
import {uiCapture} from './ui-review';

async function retained(page:Page){
 return page.evaluate(async()=>{
  const open=(name:string)=>new Promise<IDBDatabase>((resolve,reject)=>{const r=indexedDB.open(name);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  const read=(db:IDBDatabase,key:string)=>new Promise<any>((resolve,reject)=>{const r=db.transaction('vault').objectStore('vault').get(key);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
  const vault=await open('arket.v3.mutinynet:arket-local-v1.vault');let account:string|undefined,device:string|undefined;
  try{account=(await read(vault,'current'))?.accountID;const stored=(window as any).logoutAccount??account;(window as any).logoutAccount=stored;device=await read(vault,`device:${stored}`);}finally{vault.close();}
  const name=(await indexedDB.databases()).find(db=>db.name?.startsWith('arket.v3.mutinynet:arket-local-v1.recovery:'))?.name;
  const heads:{entity:string;id:string}[]=[];
  if(name){const db=await open(name);try{const rows=await new Promise<any[]>((resolve,reject)=>{const r=db.transaction('records').objectStore('records').getAll();r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});for(const row of rows)if(row.entity.startsWith('financial:'))heads.push({entity:row.entity,id:row.event.id});}finally{db.close();}}
  return {account,device,heads:heads.sort((a,b)=>a.entity.localeCompare(b.entity))};
 });
}

test('logout checks phrase backup, stops the session and preserves exact contribution recovery',async({browser})=>{
 test.setTimeout(120000);const f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage();let lost=false;
 try{
  await page.goto(f.url);const phrase=await createWallet(page);await navigate(page,'Home');
  await page.getByRole('button',{name:'Receive',exact:true}).click();const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);await page.keyboard.press('Escape');await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);await expect(page.locator('[data-wallet-balance]')).toContainText('300,000');
  await page.locator('.splash-layer').waitFor({state:'hidden'});await navigate(page,'Settings');
  await page.getByRole('navigation',{name:'Settings sections'}).getByRole('button',{name:'Wallet lock'}).click();
  const logout=page.getByRole('region',{name:'Wallet session'}).getByRole('button',{name:'Remove saved sign-in',exact:true});
  await logout.click();const dialog=page.getByRole('dialog',{name:'Remove saved sign-in',exact:true}),confirm=dialog.getByRole('button',{name:'Remove saved sign-in',exact:true}),backup=dialog.getByRole('checkbox',{name:'My recovery phrase is safely backed up.'});
  await expect(confirm).toBeDisabled();await backup.check();await page.keyboard.press('Escape');await expect(logout).toBeFocused();
  await logout.click();await expect(backup).not.toBeChecked();await expect(confirm).toBeDisabled();await uiCapture(page,'logout','confirmation',true);
  await dialog.getByRole('button',{name:'Cancel',exact:true}).click();await expect(logout).toBeFocused();
  await page.setViewportSize({width:390,height:844});await logout.click();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await uiCapture(page,'logout','confirmation-phone',true);await page.keyboard.press('Escape');await page.setViewportSize({width:1280,height:720});
  await navigate(page,'Market');await page.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();await prepareOfferReview(page);await confirmOffer(page);const id=(await page.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
  const stop=f.serviceHook(async(request,phase)=>{if(request.operation==='execute'&&JSON.parse(request.payload).preparation?.command.action==='funding'&&phase==='reply'){lost=true;return false;}});
  await confirmTradeAction(page,'Lock 5,000 sats and publish offer');await expect.poll(()=>lost).toBe(true);expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(0);
  await navigate(page,'Settings');await page.getByRole('button',{name:'Wallet lock',exact:true}).click();const before=await retained(page);expect(before.heads.length).toBeGreaterThan(0);
  await logout.click();await backup.check();await confirm.click();await expect(page.getByRole('heading',{name:'Trade bitcoin. Keep your keys.',exact:true})).toBeVisible();
  const after=await retained(page);expect(after.account).toBeUndefined();expect(after.device).toBe(before.device);expect(after.heads).toEqual(before.heads);expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(0);stop();
  await page.reload();await expect(page.getByRole('heading',{name:'Trade bitcoin. Keep your keys.',exact:true})).toBeVisible();
  await restoreWallet(page,phrase,false);await openSavedTrade(page,id);await expect(page.locator('[data-trade-state]')).toHaveAttribute('data-trade-state','listed',{timeout:30000});
  expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
  console.info(JSON.stringify({fixture:'logout and original contribution restore',savedSignInRemoved:true,deviceIdentityRetained:true,financialHeadsRetained:before.heads.length,submits:1,finalizes:1}));
 }finally{await context.close();await f.close();}
});
