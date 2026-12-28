import {receiveArkAddress,createWallet,connectWallet,restoreWallet,configureRecovery} from "./helpers";
import {confirmOffer,prepareOfferReview,confirmTradeAction,navigate,openSavedTrade} from "../../scripts/live-browser";
import {test,expect} from '@playwright/test';
import {ArkAddress} from '@arkade-os/sdk';
import {boardingFixture} from './boarding-fixture';
import {relayFixture} from './relay-fixture';

for(const dispatched of [false,true])test(`stale authenticated backups cannot admit a newer ${dispatched?'accepted':'unsent'} deposit during coordinator outage`,async({browser})=>{
 test.setTimeout(90000);
 const a=await relayFixture(),b=await relayFixture(),f=await boardingFixture({recoveryRelays:[a.url,b.url]});
 const original=await browser.newContext(),fresh=await browser.newContext();
 let release!:()=>void,entered!:()=>void;const held=new Promise<void>(r=>release=r),waiting=new Promise<void>(r=>entered=r);
 try{
  for(const context of [original,fresh])await context.route('https://mempool.mutinynet.arkade.sh/api/**',async route=>{
   const response=await fetch(f.url+'/bitcoin'+new URL(route.request().url()).pathname);
   await route.fulfill({status:response.status,contentType:response.headers.get('content-type')??'text/plain',body:await response.text()});
  });
  const page=await original.newPage();await page.goto(f.url);const phrase=await createWallet(page);await connectWallet(page);
  await page.getByRole('button',{name:'Receive',exact:true}).click();const address=receiveArkAddress((await page.locator('[data-receive-code]').textContent())!);
  await f.fundVirtual(ArkAddress.decode(address).pkScript,25000);const reserved=await f.fundVirtual(ArkAddress.decode(address).pkScript,5000);
  await expect(page.locator('[data-wallet-balance]')).toContainText('30,000');
  await navigate(page,'Market');await page.locator('header.page-title').getByRole('button',{name:'Create offer',exact:true}).click();await prepareOfferReview(page);await confirmOffer(page);
  const id=(await page.locator('[data-trade-id]').getAttribute('data-trade-id'))!;
  await configureRecovery(page,[a.url,b.url]);
  expect(a.records.size).toBeGreaterThan(0);expect(b.records.size).toBeGreaterThan(0);
  a.rejectWrites=b.rejectWrites=true;
  const counts=[a.records.size,b.records.size];
  await openSavedTrade(page,id);await page.locator(`[data-trade-id="${id}"]`).waitFor();
  // Interrupt after the durable reservation, either side of the Ark effect.
  // A request that never reached the coordinator has no remote reservation.
  if(!dispatched)await f.arkPreflightOutage(true);
  const stopExecution=f.serviceHook(async(request,phase)=>{if(request.operation!=="execute"||phase!=="reply")return;entered();await held;return false;});
  await confirmTradeAction(page,"Lock 5,000 sats and publish offer");await waiting;
  expect(f.calls.submitArk).toBe(dispatched?1:0);expect(f.calls.finalizeArk).toBe(0);expect([a.records.size,b.records.size]).toEqual(counts);
  const trade=await f.trade(id);
  expect(JSON.parse(trade.details!).funding[trade.maker].operation).toBeTruthy();
  await original.close();release();stopExecution();await f.arkPreflightOutage(false);
  a.rejectWrites=b.rejectWrites=false; // The stale replicas are available during restore.
  let outage=true;
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer"&&outage&&JSON.parse(request.payload).command.action==="archive"){await f.fulfillService(request,503,{code:"unavailable",message:"review outage"});return false;}});
  const restored=await fresh.newPage();await restored.goto(f.url);await restoreWallet(restored,phrase);await navigate(restored,'Home');
  await expect(restored.locator('[data-wallet-total]')).toContainText('30,000');
  await restored.getByRole('button',{name:'Send',exact:true}).click();
  await expect(restored.getByLabel('Recipient',{exact:true})).toBeVisible({timeout:25000});
  await restored.getByLabel('Recipient',{exact:true}).fill(address);await restored.getByLabel('Amount in sats',{exact:true}).fill('6000');
  await expect(restored.getByRole('dialog')).toContainText('Account recovery needs attention');
  await restored.getByRole('button',{name:'Review payment',exact:true}).click();
  await expect(restored.getByRole('button',{name:'Send 6000 sats',exact:true})).toBeDisabled();
  await restored.getByRole('button',{name:'Edit payment',exact:true}).click();
  expect(f.coins.find(c=>c.outpoint.txid===reserved)?.isSpent).toBe(false);
  expect(f.calls.submitArk).toBe(dispatched?1:0);
  // Resume the existing completeness boundary; the draft remains untouched.
  outage=false;await restored.getByRole('button',{name:'Retry account recovery',exact:true}).click();
  await expect(restored.getByRole('dialog')).not.toContainText('Account recovery needs attention',{timeout:30000});
  await expect(restored.getByLabel('Recipient',{exact:true})).toHaveValue(address);
  await expect(restored.getByLabel('Amount in sats',{exact:true})).toHaveValue('6000');
  // Recovered newer reservations leave only the unrelated 25,000 sats available.
  await expect(restored.locator('[data-wallet-balance]')).toContainText('25,000');
  await restored.getByLabel('Amount in sats',{exact:true}).fill('1000');
  await restored.getByRole('button',{name:'Review payment',exact:true}).click();
  await restored.getByRole('button',{name:'Send 1000 sats',exact:true}).click();
  await expect(restored.getByRole('heading',{name:'Bitcoin sent',exact:true})).toBeVisible();
  expect(f.coins.find(c=>c.outpoint.txid===reserved)?.isSpent).toBe(false);

 }finally{release();await original.close();await fresh.close();await f.close();await a.close();await b.close();}
});
