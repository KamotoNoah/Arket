import {createHash,randomBytes} from "node:crypto";
import {expect,test} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {confirmFundedTake,confirmOffer,confirmTradeAction,navigate,openSavedTrade,prepareOfferReview,reviewFundedTake} from "../../scripts/live-browser";
import {details} from "../src/trade/model";
import {boardingFixture} from "./boarding-fixture";
import {createConnectedWallet,receiveArkAddress,setupParticipants,unlockWallet} from "./helpers";

test("the locked buyer hears about the maker's escrow before opening the payment window",async({browser})=>{
  test.setTimeout(120000);
  const f=await boardingFixture(),seller=await browser.newContext(),buyer=await browser.newContext();
  try{
    const maker=await seller.newPage(),taker=await buyer.newPage();
    // Only the OS notification sink is simulated. The wallet worker, relay,
    // coordinator, private event audience and both wallets run normally.
    await taker.addInitScript(()=>{
      Object.assign(window,{Notification:class{
        static permission="granted";
        static async requestPermission(){return this.permission;}
        constructor(title:string,options:NotificationOptions){
          document.body.dataset.alert=JSON.stringify({title,...options});
        }
        close(){delete document.body.dataset.alert;}
      }});
    });
    await setupParticipants([maker,taker],async page=>{
      await page.goto(f.url);
      await createConnectedWallet(page);
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      await f.fundVirtual(ArkAddress.decode(address).pkScript,300000);
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
      await navigate(page,"Market");
    });
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(maker,{role:"seller"});
    await confirmOffer(maker);
    await confirmTradeAction(maker,"Lock 5,000 sats and publish offer",{manualPairing:true});
    const room=maker.locator("[data-trade-state]");
    await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
    const id=(await room.getAttribute("data-trade-id"))!;
    await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await taker.locator(`[data-offer-id="${id}"]`).click();
    const optIn="Send payment instructions when escrow is ready";
    await reviewFundedTake(taker);
    await expect(taker.getByRole("dialog")).toBeVisible();
    await expect(taker.getByRole("dialog").getByRole("checkbox",{name:optIn})).toHaveCount(0);
    await confirmFundedTake(taker);
    await expect(taker.getByRole("button",{name:"Cancel trade",exact:true})).toBeEnabled({timeout:30000});
    const requests:{session?:string;payload:string}[]=[];
    const instructions="Use reference Tulip for this transfer.";
    let exposed=false;
    const posts=()=>f.serviceCalls.filter(call=>call.operation==="command"&&call.action==="chat"&&call.trade===id);
    f.serviceHook(async(request,phase)=>{
      if(phase==="request"&&request.payload.includes(instructions))exposed=true;
      if(phase==="request"&&request.operation==="notices")requests.push(request);
    });
    // Advance just the page's idle clock. Keep real time in the worker and
    // coordinator so expiry and authentication are checked on both ends.
    await taker.evaluate(()=>{
      const now=Date.now;
      Object.defineProperty(document,"visibilityState",{value:"hidden",configurable:true});
      Date.now=()=>now()+31*60_000;
      try{window.dispatchEvent(new Event("pagehide"));}finally{Date.now=now;}
    });
    const password=taker.getByLabel("Wallet password",{exact:true});
    await expect(password).toBeVisible();
    await expect.poll(()=>requests.length,{timeout:15000}).toBeGreaterThan(0);
    await unlockWallet(maker);
    await openSavedTrade(maker,id);
    const lock=maker.getByRole("button",{name:/^Lock [\d,]+ sats$/});
    await lock.click();
    const review=maker.getByRole("dialog",{name:"Secure trade?",exact:true});
    const opt=review.getByRole("checkbox",{name:optIn,exact:true});
    const confirm=review.getByRole("button",{name:"Confirm and secure trade",exact:true});
    await expect(opt).not.toBeChecked();
    await opt.check();
    const note=review.getByRole("textbox",{name:"Private payment instructions",exact:true});
    await expect(note).toHaveValue("");
    await expect(review.getByRole("checkbox",{name:"Remember on this device"})).not.toBeChecked();
    await expect(confirm).toBeDisabled();
    await note.fill("Discard this draft.");
    await review.getByRole("button",{name:"Back to trade",exact:true}).click();
    await lock.click();
    await expect(opt).not.toBeChecked();
    await opt.check();
    await expect(note).toHaveValue("");
    await note.fill(instructions);
    await confirm.click();
    await expect.poll(async()=>details(await f.trade(id)).makerBondPaired,{timeout:30000}).toBe(true);
    await navigate(maker,"Home");
    await taker.evaluate(()=>window.dispatchEvent(new Event("online")));
    await expect(taker.locator("body")).toHaveAttribute("data-alert",/Open the app to check your updates/,{timeout:20000});
    const alert=JSON.parse((await taker.locator("body").getAttribute("data-alert"))!);
    expect(alert).toEqual({title:"Arket",body:"Open the app to check your updates.",tag:expect.stringMatching(/^arket-trades-/),icon:"/assets/brand/fox.svg"});
    for(const request of requests){
      expect(request.session).toBeUndefined();
      expect(Object.keys(JSON.parse(request.payload)).sort()).toEqual(["after","expires","floor","session_hash","signature"]);
    }
    await expect(password).toBeVisible();
    expect((await f.trade(id)).state).toBe("matched");
    // Even with the principal locked, the buyer has not opened the window.
    expect(posts()).toHaveLength(0);
    await taker.evaluate(()=>{
      Reflect.deleteProperty(document,"visibilityState");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    // Follow a Telegram-style button in a new page, with no saved screen.
    const salt=randomBytes(16).toString("hex");
    const tag=salt+createHash("sha256").update(salt+id).digest("hex").slice(0,32);
    await taker.close();
    const linked=await buyer.newPage();
    await linked.goto(new URL("/#trade/"+tag,f.url).href);
    await expect(linked.getByRole("link",{name:"Open in Arket app"})).toHaveAttribute("href","arket-trade://open/"+tag);
    await expect(linked.locator("[data-trade-id]")).toHaveCount(0);
    await unlockWallet(linked,false);
    await expect(linked.locator("[data-trade-id]")).toHaveAttribute("data-trade-id",id,{timeout:30000});
    expect(new URL(linked.url()).hash).toBe("");
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
    const received=linked.getByRole("region",{name:"Chat",exact:true}).getByText(instructions,{exact:true});
    await expect(received).toBeVisible({timeout:30000});
    await openSavedTrade(maker,id);
    await expect(maker.getByRole("region",{name:"Chat",exact:true}).getByText(instructions,{exact:true})).toBeVisible();
    await expect(received).toHaveCount(1);
    expect(posts()).toHaveLength(1);
    expect(exposed).toBe(false);
  }finally{await Promise.all([buyer.close(),seller.close()]);await f.close();}
});
