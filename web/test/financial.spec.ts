import { expect, test } from "@playwright/test";
import { observeWallet, walletState } from "../../scripts/live-lightning";
import { ArkAddress } from "@arkade-os/sdk";
import { boardingFixture } from "./boarding-fixture";
import { relayFixture } from "./relay-fixture";
import {connectWallet,configureRecovery,createWallet,interruptPublication,receiveArkAddress,restoreWallet,waitForExitCoverage} from "./helpers";
import {navigate} from "../../scripts/live-browser";

for(const audit of [false,true])test(audit
  ? "worker audits retain an interrupted dispatch independently of replica acknowledgement"
  : "phrase restore retains an uncertain trade and exit targets without enabling spending", async ({browser})=>{
  test.setTimeout(60_000);
  const f=await boardingFixture(),a=await relayFixture(),b=await relayFixture();
  const original=await browser.newContext(),restored=await browser.newContext();
  try{
    const page=await original.newPage();
    await page.goto(f.url);
    const phrase=await createWallet(page);
    await configureRecovery(page,[a.url,b.url]);await connectWallet(page);
    await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);
    await waitForExitCoverage(page,1);
    b.rejectWrites=audit;
    const {entity,event,outputs,account}=await interruptPublication(page,f,a,phrase);
    const database=`arket.v3.mutinynet:arket-local-v1.recovery:${account}`;
    const read = (target: typeof page) => target.evaluate(async ({ database, entity }) => {
      const db = await new Promise<IDBDatabase>(resolve => {
        const request = indexedDB.open(database);
        request.onsuccess = () => resolve(request.result);
      });
      try {
        return await new Promise<{ pending: number; dispatch?: { state: string } }>(resolve => {
          const request = db.transaction("records").objectStore("records").get(entity);
          request.onsuccess = () => resolve(request.result);
        });
      } finally { db.close(); }
    }, { database, entity });
    if(audit){
      expect(b.records.has(event.id)).toBe(false);
      // The reservation and submission left the wallet together. A missing
      // coordinator receipt cannot be read as proof that no bytes were sent.
      expect(await read(page)).toMatchObject({pending:1,dispatch:{state:"attempted"}});
      b.rejectWrites=false;
      await configureRecovery(page,[a.url,b.url]);
      expect(await read(page)).toMatchObject({pending:0,dispatch:{state:"attempted"}});
    }
    await expect.poll(()=>b.records.has(event.id)).toBe(true);
    await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await observeWallet(restored);
    if(!audit)await restored.addInitScript(()=>{
      // Reproduce opening Settings while the SDK connection is still pending.
      // Both orders must import into the current journal, never a replaced one.
      const WorkerBase=Worker;
      window.Worker=class extends WorkerBase{
        private held?:()=>void;
        private checking=false;
        override postMessage(message:any,...args:any[]){
          const post=()=>super.postMessage(message,...args as [any]);
          if(message?.command?.method==="restoreReservations"&&!this.checking){this.held=post;return;}
          post();
          if(message?.command?.method==="recovery"){
            this.checking=true;this.held?.();this.held=undefined;
          }
        }
      };
    });
    const peer=await restored.newPage();await peer.goto(f.url);
    await restoreWallet(peer,phrase);
    await configureRecovery(peer,[a.url,b.url]);
    const remote=await read(peer);
    expect(remote.pending).toBe(0);
    expect(remote.dispatch).toBeUndefined();
    await expect(peer.getByText(`1 unresolved operations · ${outputs} exit collection targets`,{exact:true})).toBeVisible();
    await expect.poll(async()=>{
      const {marketRecoveryRequired,availableSats,reservedSats}=await walletState(peer);
      return {marketRecoveryRequired,availableSats,reservedSats};
    },{timeout:15000}).toEqual({marketRecoveryRequired:false,availableSats:"0",reservedSats:"42000"});
    await expect(peer.getByRole("button",{name:"Send",exact:true,includeHidden:true})).toBeDisabled();
    expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
  }finally{
    await original.close();await restored.close();await f.close();await a.close();await b.close();
  }
});
