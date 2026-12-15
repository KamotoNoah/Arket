import {openDisclosure} from "./helpers";
import {chooseReceiveFormat} from "../../scripts/live-browser";
import {test,expect} from "@playwright/test";
import {ArkAddress,OnchainWallet,SingleKey} from "@arkade-os/sdk";
import {arkOnly} from "../src/wallet/ark";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {receiveArkAddress, createWallet,navigate,waitForExitCoverage,configureRecovery,openSettingsSection} from "./helpers";
import {uiCapture,uiReflow} from "./ui-review";
import {fixtureInvoice} from "./lightning-fixture";
import type {WalletState} from "../src/wallet/types";
type ReviewWindow=Window&{
  updateWalletProjection:(patch:Partial<WalletState>)=>void;
  currentWalletProjection:()=>WalletState;
  holdDestination:()=>void;releaseDestination:()=>void;heldDestinations:()=>number;
};

for(const width of [1440,390])test(`wallet maintenance and simple payment entry: ${width}`,async({browser})=>{
  test.setTimeout(60000);
  const a=await relayFixture(),b=await relayFixture();
  const f=await boardingFixture({recoveryRelays:[a.url,b.url]});
  const context=await browser.newContext({viewport:{width,height:width===390?844:900}});
  let receivingScan=f.holdBoardingReads();
  try{
    // Exercise the normal component/client during SDK address and session
    // updates. Only display replies are controlled; transport stays real.
    await context.addInitScript(()=>{
      Object.defineProperty(navigator,"clipboard",{configurable:true,value:{readText:async()=>{throw new DOMException("Denied","NotAllowedError");}}});
      Object.defineProperty(window,"BarcodeDetector",{configurable:true,value:class {
        static async getSupportedFormats(){return ["qr_code"];}
        async detect(){return [];}
      }});
      Object.defineProperty(navigator.mediaDevices,"getUserMedia",{configurable:true,value:async()=>{throw new DOMException("Denied","NotAllowedError");}});
      const app=window as unknown as ReviewWindow,Native=Worker;
      let worker:Worker,last:WalletState,patch:Partial<WalletState>={},hold=false;
      const destinationIDs=new Set<string>(),held:unknown[]=[];
      window.Worker=class extends Native{
        constructor(url:string|URL,options?:WorkerOptions){
          super(url,options);worker=this;
          this.addEventListener("message",event=>{
            const container=event.data.state?event.data:event.data.result;
            if(container?.state){last={...container.state,...patch};container.state=last;}
            if(hold&&destinationIDs.has(event.data.id)){held.push(event.data);event.stopImmediatePropagation();}
          });
        }
        override postMessage(message:{id:string;command:{method:string}},transfer?:any){
          if(message.command.method==="destination")destinationIDs.add(message.id);
          super.postMessage(message,transfer);
        }
      };
      app.updateWalletProjection=next=>{patch={...patch,...next};worker.dispatchEvent(new MessageEvent("message",{data:{state:{...last,...patch}}}));};
      app.currentWalletProjection=()=>last;
      app.holdDestination=()=>{hold=true;};app.heldDestinations=()=>held.length;
      app.releaseDestination=()=>{hold=false;for(const data of held.splice(0))worker.dispatchEvent(new MessageEvent("message",{data}));};
    });
    await context.route("https://**",route=>route.abort());
    await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
      const response=await fetch(f.bitcoinURL+new URL(route.request().url()).pathname.replace(/^\/api/,""));
      await route.fulfill({status:response.status,body:await response.text(),contentType:response.headers.get("content-type")??"text/plain"});
    });
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    await configureRecovery(page,[a.url,b.url]);
    await openSettingsSection(page,"advanced");
    await page.getByRole("button",{name:"Enable saved-operation access",exact:true}).click();
    await openSettingsSection(page,"recovery");
    await expect(page.locator('[data-backup-audit="complete"]')).toBeVisible();
    await expect(page.getByLabel("Backup service address 1",{exact:true})).not.toBeVisible();
    await page.getByRole("button",{name:"About Trade & payment backups",exact:true}).click();
    await expect(page.getByRole("tooltip")).toContainText("does not mean that a full account restore has finished");
    await uiCapture(page,"usability/settings","backup-help",true);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await uiCapture(page,"usability/settings","healthy",true);
    await openSettingsSection(page,"advanced");
    await openDisclosure(page,"Device and saved-operation details");
    await page.getByRole("button",{name:"Disable saved-operation access",exact:true}).click();
    await expect(page.getByRole("button",{name:"Enable saved-operation access",exact:true})).toBeEnabled();
    await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
    const receive=page.getByRole("dialog",{name:"Receive Bitcoin",exact:true});
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await chooseReceiveFormat(receive,"Lightning");
    await receive.getByText("Set an amount",{exact:true}).click();
    await receive.getByLabel("Lightning amount in sats",{exact:true}).fill("1200");
    await expect(receive.getByRole("button",{name:"Create Lightning invoice",exact:true})).toBeEnabled();
    await expect(receive.getByText("Allow receiving on this device",{exact:true})).toHaveCount(0);
    await expect(receive.getByRole("button",{name:"Use this device",exact:true})).toHaveCount(0);
    await expect(receive.getByLabel("Lightning amount in sats",{exact:true})).toHaveValue("1200");
    await uiCapture(page,"usability/receive","ready",true);await page.keyboard.press("Escape");
    await f.fundVirtual(ArkAddress.decode(address).pkScript,42000);await waitForExitCoverage(page,1);
    // Receive starts its own SDK poll. Keep that read in flight so any extra
    // boarding request during payment review is counted independently.
    await receivingScan.entered;
    const beforeSendScans=f.calls.boardingProbes;
    // The balance badge is gone: the number and its split rows stand alone.
    await expect(page.locator("[data-wallet-total]")).toContainText("42,000");
    await expect(page.locator(".balance-heading .help-trigger")).toHaveCount(0);
    await uiCapture(page,"usability/home","balance-no-badge",true);
    await page.getByRole("button",{name:"Send",exact:true}).click();
    const send=page.getByRole("dialog",{name:"Send Bitcoin",exact:true}),destination=send.getByLabel("Recipient",{exact:true});
    await expect(destination).toBeFocused();await expect(send.getByRole("tablist")).toHaveCount(0);
    await expect(send.getByLabel("Amount in sats",{exact:true})).not.toBeVisible();
    await uiCapture(page,"usability/send","empty",true);
    await send.getByRole("button",{name:"Paste",exact:true}).click();
    await expect(send.getByRole("alert")).toContainText("Clipboard access is unavailable");
    await send.getByRole("button",{name:"Scan",exact:true}).click();
    await expect(send.getByRole("alert")).toContainText("Camera access or QR scanning is unavailable");
    await expect(destination).toHaveValue("");
    await page.evaluate(text=>Object.defineProperty(navigator,"clipboard",{configurable:true,value:{readText:async()=>text}}),address);
    await send.getByRole("button",{name:"Paste",exact:true}).click();
    await expect(destination).toHaveValue(address);
    await expect(destination).toBeFocused();
    await send.getByLabel("Amount in sats",{exact:true}).fill("12");
    await expect(send.getByRole("alert")).toHaveText("Enter a whole number of at least 330 sats.");
    await expect(send.getByRole("button",{name:"Review payment",exact:true})).toBeDisabled();
    await expect(send.getByRole("button",{name:"Send 12 sats",exact:true})).toHaveCount(0);
    expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
    await uiCapture(page,"recovery/validation","subdust",true);
    await send.getByLabel("Amount in sats",{exact:true}).fill("1000");
    await expect(send.getByRole("alert")).toHaveCount(0);
    await send.getByRole("button",{name:"Review payment",exact:true}).click();
    await expect(send.getByRole("button",{name:"Send 1000 sats",exact:true})).toBeVisible();
    await uiCapture(page,"usability/send","ark-review",true);
    const decoded=ArkAddress.decode(address);
    const sessionActor=await page.evaluate(()=>(window as unknown as ReviewWindow).currentWalletProjection().sessionActor);
    const rotated=new ArkAddress(decoded.serverPubKey,new Uint8Array(32).fill(1),decoded.hrp).encode();
    const pageErrors:string[]=[];page.on("pageerror",error=>pageErrors.push(error.message));
    await page.evaluate(address=>{
      const app=window as unknown as ReviewWindow;app.holdDestination();app.updateWalletProjection({address});
    },rotated);
    await expect.poll(()=>page.evaluate(()=>(window as unknown as ReviewWindow).heldDestinations())).toBeGreaterThan(0);
    await expect(send.getByRole("button",{name:"Send 1000 sats",exact:true})).toHaveCount(0);
    await expect(destination).toHaveValue(address);
    await expect(send.getByLabel("Amount in sats",{exact:true})).toHaveValue("1000");
    await expect(send.getByRole("button",{name:"Review payment",exact:true})).toBeDisabled();
    await expect(send.getByRole("status")).toHaveText("Checking payment destination…");
    await uiCapture(page,"recovery/review","address-parsing-pending",true);
    await page.evaluate(()=>(window as unknown as ReviewWindow).releaseDestination());
    await expect(send.getByLabel("Amount in sats",{exact:true})).toHaveValue("1000");
    await send.getByRole("button",{name:"Review payment",exact:true}).click();
    // A replacement session with the same address also requires fresh review.
    await page.evaluate(()=>(window as unknown as ReviewWindow).updateWalletProjection({sessionActor:"replacement-review-session"}));
    await expect(send.getByRole("button",{name:"Send 1000 sats",exact:true})).toHaveCount(0);
    await expect(destination).toHaveValue(address);
    await send.getByRole("button",{name:"Review payment",exact:true}).click();
    expect(pageErrors).toEqual([]);expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
    await uiCapture(page,"recovery/review","session-rechecked",true);
    // Return the display projection to the current real worker before testing
    // the other payment rails. Neither transition grants execution consent.
    await page.evaluate(({address,sessionActor})=>(window as unknown as ReviewWindow).updateWalletProjection({address,sessionActor}),{address,sessionActor});
    await send.getByRole("button",{name:"Review payment",exact:true}).click();
    await send.getByRole("button",{name:"Edit payment",exact:true}).click();
    expect(f.calls.boardingProbes).toBe(beforeSendScans);
    receivingScan.release();
    const btc=(await OnchainWallet.create(SingleKey.fromRandomBytes(),"mutinynet",arkOnly)).address;
    const request=`bitcoin:${btc}?amount=0.0002`;
    await destination.fill(request);
    await expect(send.getByRole("region",{name:"Bitcoin withdrawal",exact:true})).toBeVisible();
    await expect(send.getByLabel("Recipient amount in sats",{exact:true})).toHaveValue("20000");
    await expect(destination).toHaveValue(request);
    await send.getByRole("button",{name:"Review Bitcoin withdrawal",exact:true}).click();
    await expect(send.getByText("20,000 sats to recipient",{exact:false})).toBeVisible();
    const signing=send.getByRole("figure",{name:"Signing overview"});
    await expect(signing).toBeVisible();
    await expect(signing.locator(".identity")).toHaveCount(0);
    receivingScan=f.holdBoardingReads();
    await receivingScan.entered;
    const afterBitcoinReview=f.calls.boardingProbes;
    await uiCapture(page,"usability/send","bitcoin-review",true);
    // A changed destination retains the old review but cannot execute it.
    await destination.fill(address);
    await expect(send.getByRole("region",{name:"Ark payment",exact:true})).toBeVisible();
    const invoice=fixtureInvoice("51".repeat(32),1000);
    await destination.fill(invoice);
    await expect(send.getByLabel("Amount in sats",{exact:true})).toHaveValue("1000");
    await expect(send.getByLabel("Amount in sats",{exact:true})).toHaveAttribute("readonly","");
    await expect(send.getByRole("button",{name:"Review Lightning payment",exact:true})).toBeEnabled();
    await expect(send.getByText("Shown at review",{exact:true})).toBeVisible();
    await expect(destination).toHaveValue(invoice);
    await uiCapture(page,"usability/send","lightning-detected",true);
    await destination.fill(`bitcoin:${btc}?ark=${address}`);
    await expect(send.getByRole("button",{name:"Instant Ark",exact:true})).toBeVisible();
    await expect(send.getByRole("button",{name:"Bitcoin on-chain",exact:true})).toBeVisible();
    await expect(send.getByRole("button",{name:"Review payment",exact:true})).toBeDisabled();
    await send.getByRole("button",{name:"Instant Ark",exact:true}).click();
    await expect(send.getByRole("button",{name:"Instant Ark",exact:true})).toHaveAttribute("aria-pressed","true");
    await expect(send.getByRole("button",{name:"Bitcoin on-chain",exact:true})).toHaveAttribute("aria-pressed","false");
    await expect(send.getByRole("button",{name:"Review payment",exact:true})).toBeEnabled();
    await uiCapture(page,"usability/send","explicit-choice",true);
    await destination.fill("bitcoin:bc1invalid?req-unknown=1");await destination.blur();
    await expect(send.getByRole("button",{name:"Review payment",exact:true})).toBeDisabled();
    await uiReflow(page,"usability/send","invalid-request");
    // At 200% reflow the dialog scrolls internally. Keyboard navigation must
    // reveal its recovery action rather than leave it clipped below the fold.
    const originalViewport=page.viewportSize()!;
    await page.setViewportSize({width:720,height:450});
    await destination.focus();await page.keyboard.press("Tab");
    await expect(send.getByRole("button",{name:"Cancel",exact:true})).toBeFocused();
    await expect(send.getByRole("button",{name:"Cancel",exact:true})).toBeInViewport({ratio:1});
    await uiCapture(page,"usability/send","reflow-keyboard-action",true);
    await page.setViewportSize(originalViewport);
    expect(f.calls.boardingProbes).toBe(afterBitcoinReview);
    receivingScan.release();
    await page.keyboard.press("Escape");
    await navigate(page,"Settings");await openSettingsSection(page,"wallet");
    await page.getByRole("button",{name:"Pause automatic conversion",exact:true}).click();
    await page.getByRole("button",{name:"Resume automatic conversion",exact:true}).click();
    await page.getByRole("button",{name:"Pause automatic conversion",exact:true}).click();
    await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
    await chooseReceiveFormat(receive,"Bitcoin");
    await expect(receive.getByText("Automatic conversion is paused",{exact:true})).toBeVisible();
    await expect(receive.getByRole("button",{name:"Resume conversion",exact:true})).toBeVisible();
    await uiCapture(page,"usability/receive","conversion-paused",true);
    expect(f.calls.register).toBe(0);expect(f.calls.submitArk).toBe(0);expect(f.calls.finalize).toBe(0);
    expect(f.calls.bitcoinBroadcast).toBe(0);
  }finally{receivingScan.release();await context.close();await f.close();await a.close();await b.close();}
});
