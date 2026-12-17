import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {observeWallet,walletState} from "../../scripts/live-lightning";
import {createWallet,connectWallet,unlockWallet,waitForExitCoverage} from "./helpers";
import {navigate,openDisclosure} from "../../scripts/live-browser";

for(const mode of ["replica failure","locked session","device status"] as const)
test(`background exit capture needs no writer or audit and survives ${mode}`,async({browser})=>{
  test.setTimeout(60000);
  const a=await relayFixture(),b=await relayFixture(),f=await boardingFixture({recoveryRelays:[a.url,b.url]});
  const context=await browser.newContext();
  await observeWallet(context);
  const page=await context.newPage();
  let release!:()=>void,entered!:()=>void,reads=0,writers=0;
  const byPath=new Map<string,number>();
  const gate=new Promise<void>(resolve=>{release=resolve;}),reading=new Promise<void>(resolve=>{entered=resolve;});
  f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer")writers++;});
  await context.route("**/bitcoin/api/tx/*/hex",async route=>{
    const path=new URL(route.request().url()).pathname;
    byPath.set(path,(byPath.get(path)??0)+1);
    reads++;entered();await gate;await route.continue().catch(()=>{});
  });
  try{
    await page.goto(f.url);await createWallet(page);await connectWallet(page);
    // Exercise exit capture without starting the independent Bitcoin deposit monitor.
    const address=(await walletState(page)).address!;
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    await reading;
    await expect(page.locator("[data-wallet-balance]")).toContainText("42,000");
    await expect(page.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    expect(a.records.size+b.records.size).toBe(0);expect(writers).toBe(0);
    const originalPath=[...byPath.keys()][0];
    if(mode==="device status"){
      await navigate(page,"Settings");await openDisclosure(page,"Exit access details");
      const status=page.getByRole("button",{name:"Check device status",exact:true});
      await status.click();await expect(status).toBeEnabled();
      expect(writers).toBe(1);
      release();
    }else if(mode==="locked session"){
      await page.getByRole("button",{name:"Lock wallet",exact:true}).click();release();
      await expect(page.getByRole("button",{name:"Unlock wallet",exact:true})).toBeVisible();
      expect(a.records.size+b.records.size).toBe(0);
      await unlockWallet(page);await navigate(page,"Home");await connectWallet(page);
    }else{
      b.rejectWrites=true;release();
      await navigate(page,"Settings");await openDisclosure(page,"Payment recovery details");
      await expect(page.getByText("Saved for unilateral exit · 1 output · backup pending",{exact:true})).toBeVisible({timeout:30000});
      expect(a.records.size).toBe(1);expect(b.records.size).toBe(0);
      b.rejectWrites=false;
    }
    await waitForExitCoverage(page,1);
    expect([...a.records.keys()]).toEqual([...b.records.keys()]);
    if(mode==="device status")expect(byPath.get(originalPath)).toBe(1);
    const before={reads,writes:a.writes.length+b.writes.length,bitcoin:f.calls.bitcoin};
    for(let i=0;i<20;i++)f.hint();
    await connectWallet(page);
    expect(reads).toBe(before.reads);expect(a.writes.length+b.writes.length).toBe(before.writes);
    expect(f.bitcoinRequests.slice(before.bitcoin)).toEqual([]);expect(writers).toBe(mode==="device status"?1:0);
    expect(f.calls.submitArk+f.calls.finalizeArk+f.calls.register).toBe(0);
  }finally{release();await context.close();await f.close();await a.close();await b.close();}
});
