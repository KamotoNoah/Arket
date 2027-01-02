import {loginFixtureAdmin} from "./amber-fixture";
import {
  chooseReceiveFormat,reviewRuling,reviewFundedTake,confirmFundedTake,takeOffer,confirmOffer,
  prepareOfferReview,confirmTradeAction,navigate,openSavedTrade,openDisclosure,selectManualPairing,
} from "../../scripts/live-browser";
import {
  receiveArkAddress,spendRestoredBalance,submitStatementWithoutChat,createWallet,connectWallet,
  unlockWallet,restoreWallet,configureRecovery,observeMarketMessages,workerFaultScript,
  createConnectedWallet,setupParticipants,
} from "./helpers";
import { test, expect } from "@playwright/test";
import { ArkAddress, Transaction } from "@arkade-os/sdk";
import { boardingFixture,bitcoinRequestCounts } from "./boarding-fixture";
import { relayFixture } from "./relay-fixture";
import {writeFile,rm} from "node:fs/promises";
import {RecoveryReplicas,recoveryHeads} from "../src/wallet/recovery";
import {deriveKeys} from "../src/wallet/keys";
import {rulingSigner} from "../src/trade/model";
import {createPersona} from "../src/ui/animals/identity.mjs";
import { uiCapture } from "./ui-review";
const profile=process.env.ARKET_TRADE_PROFILE;
const maintenance=process.env.ARKET_TRADE_MAINTENANCE==="1";
const tradeCases=[
  ["buyer","release",false],["buyer","refund",false],["buyer","dispute",false],
  ["seller","release",false],["seller","refund",false],["seller","dispute",false],
  ["seller","release",false,false,"offline"],["buyer","release",false,false,"offline"],
  ["seller","release",false,false,"before payment"],
  ["seller","dispute",true,false],
  ["seller","dispute",true,true],
] as const;

// Same packaged application, SDK, SQL coordinator and two browser participants.
// Backup availability varies by case. No fixture bypasses the
// application's preparation, consent, storage receipt or observed completion.
for (const [makerRole,outcome,paidRenewal,backups,renewal] of tradeCases)
test(`current market: ${makerRole} offer ${outcome} completes ${backups?"with readable Nostr backups":"with both backup relays unavailable"}${paidRenewal?" (paid renewal)":renewal?" ("+renewal+" renewal)":""}`, async ({browser}) => {
  const quietRenewal=renewal==="offline";
  test.setTimeout(renewal?240000:180000);
  test.skip(!!profile&&(outcome==="dispute"||!!renewal),"Profiles cover cooperative settlement for both maker roles.");
  const a=await relayFixture(),b=await relayFixture();
  a.rejectWrites=a.disconnectOnRead=b.rejectWrites=b.disconnectOnRead=!backups;
  const transport=await relayFixture();transport.loseAcks=true;
  const receiptProbe=outcome==="dispute"&&makerRole==="buyer";
  const inviteExit=!!paidRenewal&&!!backups;
  // Opening balance less the buyer deposit, plus the full award, minus
  // the reviewed fee for the two escrow outputs and sponsor change.
  const restoredAwardBalance=250000-5000+110000-3;
  const f=await boardingFixture({bitcoinDisputes:inviteExit,clockOffset:outcome==="dispute"?45-3*3600:undefined,fundingLifetime:outcome==="release"&&makerRole==="buyer"?30*86400:undefined,recoveryRelays:[a.url,b.url],extraServiceRelays:receiptProbe?[]:[transport.url]});
  const viewport=process.env.ARKET_UI_PHONE?{width:390,height:844}:{width:1440,height:900};
  const options={viewport,isMobile:!!process.env.ARKET_UI_PHONE,hasTouch:!!process.env.ARKET_UI_PHONE};
  const makerContext=await browser.newContext(options),takerContext=await browser.newContext(options);
  const receiptScript=`worker-chat-receipts-${crypto.randomUUID()}.js`;
  const receiptFile=f.webFile(receiptScript);
  const terminalWrites:{id:string;transport:boolean;status:string}[]=[];
  if(receiptProbe){
    await writeFile(receiptFile,workerFaultScript(`const put=IDBObjectStore.prototype.put;let failFirstChat=true;
IDBObjectStore.prototype.put=function(value,...args){
  const result=put.call(this,value,...args),command=value?.signed?.command;
  if(this.name==="commands"&&command?.action==="chat"&&value.status==="pending"&&!value.transport&&failFirstChat){
    failFirstChat=false;this.transaction.abort();
  }
  if(this.name==="commands"&&["done","rejected"].includes(value?.status)&&["chat","evidence"].includes(command?.action))
    this.transaction.addEventListener("complete",()=>self.postMessage({chatReceipt:{id:command.command_id,transport:!!value.transport,status:value.status}}),{once:true});
  return result;
};`));
    for(const context of [makerContext,takerContext]){
      await context.exposeBinding("recordChatReceipt",(_source,row:{id:string;transport:boolean;status:string})=>{terminalWrites.push(row);});
      await context.addInitScript(path=>{
        const NativeWorker=Worker;
        window.Worker=class extends NativeWorker{constructor(...args:ConstructorParameters<typeof Worker>){
          const script=new URL(path,location.origin);
          script.searchParams.set("entry",new URL(String(args[0]),location.href).href);
          super(script,args[1]);
          this.addEventListener("message",({data})=>{
            if(data.chatReceipt)void (window as unknown as {recordChatReceipt:(row:unknown)=>Promise<void>}).recordChatReceipt(data.chatReceipt);
          });
        }};
      },"/"+receiptScript);
    }
  }
  const trace=outcome==="dispute"?await observeMarketMessages(makerRole==="buyer"?makerContext:takerContext):undefined;
  const maker=await makerContext.newPage(),taker=await takerContext.newPage();
  let buyerPhrase="", sellerAddress="";
  let restoredContext:typeof takerContext|undefined;
  const buyer=makerRole==="buyer"?maker:taker,seller=makerRole==="seller"?maker:taker;
  let sequence=0;
  if(profile&&profile!=="baseline")for(const context of [makerContext,takerContext])await context.route("**/*",async route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.startsWith("/ark/")){
      const base=profile==="slow-provider"&&path.startsWith("/ark/")?350:80;
      const jitter=profile==="jitter"?[-20,10,30,-10,0][sequence++%5]:0;
      await new Promise(resolve=>setTimeout(resolve,base+jitter));
    }
    await route.fallback();
  });
  if(profile==="slow-replica")a.beforeMessage=b.beforeMessage=()=>new Promise(resolve=>setTimeout(resolve,350));
  const errors:string[]=[];for(const p of [maker,taker])p.on("pageerror",error=>errors.push(error.name));
  let releaseGraphs!:()=>void,graphReads=0;
  const graphs=new Promise<void>(resolve=>{releaseGraphs=resolve;});
  let allowPayout:(()=>void)|undefined;
  if(makerRole==="seller"&&outcome==="dispute"&&!paidRenewal){
    const payoutGate=new Promise<void>(resolve=>{allowPayout=resolve;});
    f.serviceHook(async(request,phase)=>{
      if(phase==="request"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="payout")await payoutGate;
    });
  }
  for(const context of [makerContext,takerContext]){
    await context.route("**/bitcoin/api/tx/*/hex",async route=>{graphReads++;await graphs;await route.continue();});
    await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
      const response=await fetch(f.bitcoinURL.replace(/\/api$/,"")+new URL(route.request().url()).pathname);
      await route.fulfill({status:response.status,body:await response.text(),contentType:response.headers.get("content-type")??"text/plain"});
    });
  }
  const snapshots=async(state:string)=>{
    for(const [role,page] of [["buyer",buyer],["seller",seller]] as const)await uiCapture(page,`lean-market/${outcome}/${makerRole}/${role}`,state,true);
  };
  const recoveryRequests:{payload:string;operation:string;phase:string}[]=[];
  let coordinatorRequests=0;
  const readCounts={fullDetails:0,summaries:0,listings:0,receipts:0};
  const captured=new Set<string>();
  f.serviceHook(async(request,stage)=>{
    if(stage!=="request")return;coordinatorRequests++;
    if(request.operation==="trade")readCounts[JSON.parse(request.payload).summary?"summaries":"fullDetails"]++;
    if(request.operation==="listing")readCounts.listings++;
    if(request.operation==="receipt")readCounts.receipts++;
    if(!["execute","command"].includes(request.operation))return;
    const value=JSON.parse(request.payload);
    if(request.operation==="execute"){
      expect(value.recovery).toBeTruthy();expect(value.authorization.command.scope.trade_id).toBe(value.recovery.trade_id);
      const command=value.authorization.command,phase=`${command.operation_id}:${command.phase}`;
      if(process.env.ARKET_UI_REVIEW&&!captured.has(phase)){captured.add(phase);await snapshots(`effect-${captured.size}-${command.phase}-pending`);}
    }else if(!value.recovery)return;
    recoveryRequests.push({payload:request.payload,operation:value.recovery.operation_id,phase:value.recovery.phase});
  });
  try{
    await setupParticipants([maker,taker],async page=>{
      await page.goto(f.url);
      const phrase=await createConnectedWallet(page);
      if(paidRenewal&&page===buyer)buyerPhrase=phrase;
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
      if(page===seller)sellerAddress=address;
      await f.fundVirtual(ArkAddress.decode(address).pkScript,250000,1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");
      if(maintenance){
        await chooseReceiveFormat(page,"Bitcoin");
        await expect(page.locator("[data-receive-code]")).toHaveText(/^bitcoin:tb1p/);
      }
      await navigate(page,"Market");
    });
    let heldBitcoinReads=0;
    if(!maintenance)for(const context of [makerContext,takerContext])await context.route("**/bitcoin/api/**",async route=>{
      expect(route.request().method()).toBe("GET");heldBitcoinReads++;
      // Playwright runs the newest matching route first. Let the graph
      // handler count these requests and hold them on the same barrier.
      if(/\/bitcoin\/api\/tx\/[^/]+\/hex$/.test(new URL(route.request().url()).pathname))return route.fallback();
      await graphs;await route.continue().catch(()=>{});
    });
    const initial={bitcoinOffset:f.bitcoinRequests.length,reads:a.reads.length+b.reads.length,coordinatorRequests};
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(maker,{role:makerRole,...(outcome==="release"&&makerRole==="buyer"?{currency:"EUR"}:{})});
    await expect(maker.getByRole("dialog",{name:"Create an offer"})).toBeVisible();
    await snapshots("offer-review");
    await confirmOffer(maker);
    const room=maker.locator("[data-trade-id]");
    await expect(room).toHaveAttribute("data-trade-state","draft");
    const id=(await room.getAttribute("data-trade-id"))!;
    await maker.getByRole("button",{name:"About trade deposit",exact:true}).click();
    await expect(maker.getByRole("tooltip")).toContainText("you get your deposit back minus your platform fee");
    await snapshots("deposit-help");await maker.keyboard.press("Escape");
    await snapshots("deposit-review");
    const started=performance.now();
    await maker.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true}).click();
    if(makerRole==="seller")await selectManualPairing(maker);
    await expect(maker.getByRole("dialog")).toContainText("Platform fee");
    await expect(maker.getByRole("dialog").getByRole("figure",{name:"Signing overview"})).toContainText("Locked deposit");
    expect(f.calls.submitArk).toBe(0);
    await snapshots("deposit-confirmation");
    await maker.getByRole("dialog").getByRole("button",{name:/^Lock [\d,]+ sats to escrow$/,exact:true}).click();
    await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
    await snapshots("published");
    await maker.reload();await unlockWallet(maker);await openSavedTrade(maker,id);
    await expect(room).toHaveAttribute("data-trade-state","listed");
    expect(f.calls.submitArk).toBe(1);expect(f.calls.finalizeArk).toBe(1);
    if(profile&&process.env.ARKET_PROFILE_REOPEN==="1"){await taker.reload();await unlockWallet(taker);await navigate(taker,"Market");}
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await expect(taker.locator(".trade-estimate-note")).toHaveText("Fixed when you accept.");
    let selectedName:string|undefined;
    if(outcome==="release"){
      await reviewFundedTake(taker);
      const dialog=taker.getByRole("dialog"),choice=dialog.getByRole("region",{name:"Your name and picture for this trade",exact:true});
      await expect(choice.locator(".identity-name")).toHaveText(/\S+/);
      const originalName=await choice.locator(".identity-name").innerText();
      const original=await choice.locator("img").getAttribute("src"),effects=f.calls.submitArk;
      await choice.getByRole("button",{name:"Change persona",exact:true}).click();
      await expect(choice.locator("img")).not.toHaveAttribute("src",original!);
      await expect(choice.locator(".identity-name")).not.toHaveText(originalName);
      selectedName=(await choice.locator(".identity-name").textContent())!;
      expect(f.calls.submitArk).toBe(effects);
      await snapshots("taker-persona-review");
      await maker.goto("about:blank");
      await confirmFundedTake(taker);
    }else await takeOffer(taker);
    // Measure wallet delivery from the committed take. Clicking alone only
    // starts funding, which may still be checking the deposit or signing.
    await expect.poll(async()=>!!JSON.parse((await f.trade(id)).details!).takerConsent,{timeout:30000}).toBe(true);
    if(outcome==="release"){
      const payload=JSON.parse(JSON.parse((await f.trade(id)).details!).takerConsent.command.payload);
      expect(createPersona(payload.person.appearance).name).toBe(selectedName);
      if(makerRole==="buyer"){
        await expect.poll(async()=>JSON.parse((await f.trade(id)).details!).offlinePairing?.operation,{timeout:30000}).toBeTruthy();
        const joint=JSON.parse((await f.trade(id)).details!);
        expect(joint.paymentReadyAt).toBe(joint.matchedAt);
        expect(joint.timingProof.readyAt).toBe(joint.matchedAt);
        expect(joint.payout).toBeUndefined();
      }else expect(JSON.parse((await f.trade(id)).details!).makerBondPaired).toBeFalsy();
      await maker.goto(f.url);await unlockWallet(maker);await openSavedTrade(maker,id);
    }
    await expect(room).toHaveAttribute("data-trade-state",/^(matched|funded)$/);
    await snapshots("matched");
    if(makerRole==="seller"){

      await snapshots("buyer-deposit-observed");
    }
    // Keep the second service relay from delivering the gated payout first.
    if(allowPayout)transport.beforeMessage=async()=>false;
    if(makerRole==="seller")await confirmTradeAction(seller,"Lock 100,000 sats");
    await expect(buyer.getByRole("region",{name:"Chat",exact:true})).toBeVisible({timeout:30000});
    await expect(seller.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
    if(selectedName){
      await expect(taker.locator(".trade-persona.is-own .identity-name")).toHaveText(selectedName);
      await expect(maker.locator(".trade-persona:not(.is-own) .identity-name")).toHaveText(selectedName);
    }
    await expect(taker.locator(".trade-estimate-note")).toHaveCount(0);
    await snapshots("funded-chat");
    async function renewEscrow(){
      const before=JSON.parse((await f.trade(id)).details!);
      const [lock]=before.locks;
      const coin=f.coins.find(c=>c.outpoint.txid===lock.txid&&c.outpoint.vout===lock.vout)!;
      const expiresAt=Math.floor(Date.now()/1000)+3600;
      coin.expiresAt=String(expiresAt);
      await f.monitorEscrow(id,expiresAt);
      await expect.poll(async()=>{
        const current=JSON.parse((await f.trade(id)).details!);
        return !!current.readinessProof&&current.locks[0].txid!==lock.txid;
      },{timeout:90000}).toBe(true);
      return before;
    }
    async function waitForRenewalApproval(){
      await expect.poll(async()=>{
        const d=JSON.parse((await f.trade(id)).details!);
        return !!d.renewal&&JSON.parse(d.renewal.command.payload).locks[0].txid===d.locks[0].txid;
      },{timeout:30000}).toBe(true);
    }
    if(renewal==="before payment"){
      await expect(room).toHaveAttribute("data-trade-state","funded",{timeout:30000});
      // The seller has covered the next renewal before the buyer reconnects.
      // No trade room or user gesture should be needed to refresh the payout.
      await buyer.goto("about:blank");
      const before=await renewEscrow();
      await waitForRenewalApproval();
      expect(JSON.parse((await f.trade(id)).details!).payout).toBeUndefined();
      await buyer.goto(f.url);await unlockWallet(buyer);await navigate(buyer,"Home");
      await expect.poll(async()=>!!JSON.parse((await f.trade(id)).details!).payout,{timeout:30000}).toBe(true);
      const current=await f.trade(id),renewed=JSON.parse(current.details!);
      expect(current.state).toBe("funded");
      expect(renewed.deadline).toBe(before.deadline);
      expect(renewed.payout.signedArkTx).not.toBe(before.payout.signedArkTx);
      expect(renewed.paymentReport).toBeUndefined();
      expect(f.serviceCalls.filter(c=>c.operation==="command"&&c.action==="replace_payout")).toHaveLength(1);
      await openSavedTrade(buyer,id);
    }
    if(process.env.ARKET_UI_PHONE&&!allowPayout){
      const pay=buyer.getByRole("button",{name:/^I've sent /});
      await expect(pay).toBeInViewport({ratio:1});
      const button=await pay.boundingBox(),navigation=await buyer.getByRole("navigation",{name:"Main navigation",exact:true}).boundingBox();
      expect(button!.y+button!.height).toBeLessThanOrEqual(navigation!.y);
    }
    const instructions="Payment instructions\nPay only the agreed amount.";
    let otherTrade:string|undefined;
    if(receiptProbe){
      await navigate(seller,"Market");
      await seller.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
      await prepareOfferReview(seller,{role:"buyer"});
      await confirmOffer(seller);
      const other=seller.locator("[data-trade-state=draft]");
      await expect(other).toBeVisible();
      otherTrade=(await other.getAttribute("data-trade-id"))!;
      expect(otherTrade).not.toBe(id);
      await openSavedTrade(seller,id);
      await expect(seller.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
      const draft=seller.getByLabel("Message",{exact:true});
      const before=f.serviceCalls.filter(row=>row.operation==="command"&&row.action==="chat").length;
      await draft.fill("Unsent instructions");
      await seller.getByRole("button",{name:"Send",exact:true}).click();
      await expect(seller.getByText("Message couldn't be saved. Edit it or try sending again.")).toBeVisible();
      await expect(draft).toHaveValue("Unsent instructions");
      await expect(draft).toBeEditable();
      expect(f.serviceCalls.filter(row=>row.operation==="command"&&row.action==="chat")).toHaveLength(before);
      await expect(buyer.getByText("Unsent instructions",{exact:true})).toHaveCount(0);
    }
    const compose=seller.getByLabel("Message",{exact:true}),prefix="Payment instructions";
    const earlyMessages=["ACH is fine.","Please use the agreed reference."];
    const sellerMessages=seller.getByRole("log",{name:"Trade messages"}).locator(".chat-message.is-own");
    if(allowPayout){
      await expect.poll(()=>f.serviceCalls.some(c=>c.operation==="command"&&c.action==="payout")).toBe(true);
      await expect(room).toHaveAttribute("data-trade-state","matched");
      // Wait for both acknowledgements before the buyer advances the shared
      // cursor. Neither message may reach the buyer with that earlier read.
      for(const text of earlyMessages){
        await compose.fill(text);
        const saved=f.waitCommand("chat");
        await seller.getByRole("button",{name:"Send",exact:true}).click();
        const request=await test.step("Save a pending seller message",()=>saved,{timeout:15000});
        const command=JSON.parse(request.payload).command;
        expect(JSON.parse(command.payload).holdForPayment).toBe(JSON.parse((await f.trade(id)).details!).generation);
      }
      await expect(sellerMessages.getByRole("img",{name:"Pending",exact:true})).toHaveCount(2);
      const question="Can we confirm the payment details?";
      const input=buyer.getByLabel("Message",{exact:true});
      await input.fill(question);
      await buyer.getByRole("button",{name:"Send",exact:true}).click();
      await expect(input).toHaveValue("");
      await expect(input).toBeFocused();
      await expect(seller.getByText(question,{exact:true})).toBeVisible();
      await expect(buyer.locator(".chat-message > p")).toHaveText([question]);
      await expect(sellerMessages.getByRole("img",{name:"Pending",exact:true})).toHaveCount(2);
      await expect(buyer.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
      expect((await f.trade(id)).state).toBe("matched");
      await navigate(buyer,"Home");
      allowPayout();
      transport.beforeMessage=undefined;
    }
    await expect(seller.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
    if(allowPayout){
      await expect(sellerMessages.getByRole("img",{name:"Sent",exact:true})).toHaveCount(2);
      await buyer.bringToFront();
      await navigate(buyer,"Trades");
      const buyerLog=buyer.getByRole("log",{name:"Trade messages"});
      await expect(buyerLog.locator(".chat-message:not(.is-own) > p")).toHaveText(earlyMessages);
      await buyerLog.scrollIntoViewIfNeeded();
      await expect(sellerMessages.getByRole("img",{name:"Read",exact:true})).toHaveCount(2,{timeout:15000});
      await expect(sellerMessages.locator("p")).toHaveText(earlyMessages);
    }
    await compose.fill(allowPayout?prefix:instructions);
    if(allowPayout){
      await expect(compose).toBeFocused();
      await seller.keyboard.insertText(instructions.slice(prefix.length));
      expect(f.serviceCalls.filter(row=>row.action==="chat"&&row.operation==="command")).toHaveLength(3);
    }
    await expect(compose).toHaveValue(instructions);
    await seller.getByRole("button",{name:"Send",exact:true}).click();
    await expect(buyer.locator(".chat-message > p").filter({hasText:"Payment instructions"})).toHaveText(instructions);
    if(receiptProbe){
      const text="Message recovered after the reply is lost";
      const sent=f.waitCommand("chat");
      const buyerActor=(await f.trade(id)).maker;
      let hiddenReads=0,hidden=false;
      const stop=f.serviceHook(async(request,phase)=>{
        if(hidden&&phase==="request"&&request.operation==="chat"){
          const page=JSON.parse(request.payload);
          // The buyer still has this conversation visible. A receipt from
          // that page is a write, not a read by the hidden seller room.
          if(page.id===id&&!(page.actor===buyerActor&&page.seen?.length))hiddenReads++;
        }
        if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="chat")return false;
      });
      await seller.getByLabel("Message",{exact:true}).fill(text);
      await seller.getByRole("button",{name:"Send",exact:true}).click();
      const command=JSON.parse((await sent).payload).command.command_id;
      await expect(buyer.getByText(text,{exact:true})).toBeVisible();
      expect(terminalWrites.filter(row=>row.id===command)).toEqual([]);
      await openSavedTrade(seller,otherTrade!);
      await expect(seller.locator(`[data-trade-state][data-trade-id="${otherTrade}"]`)).toBeVisible();
      hidden=true;
      // Allow the original 20s service deadline, then the existing retry backoff.
      await expect.poll(()=>terminalWrites.filter(row=>row.id===command),{timeout:25000}).toEqual([{id:command,transport:true,status:"done"}]);
      expect(f.serviceCalls.filter(row=>row.operation==="command"&&row.action==="chat"&&row.command===command)).toHaveLength(1);
      expect(f.serviceCalls.filter(row=>row.operation==="receipt"&&row.command===command)).toHaveLength(1);
      expect(hiddenReads).toBe(0);
      expect(f.serviceCalls.filter(row=>row.operation==="command"&&row.action==="chat"&&row.trade===otherTrade)).toHaveLength(0);
      stop();
      await openSavedTrade(seller,id);
      await expect(seller.getByText(text,{exact:true})).toHaveCount(1);
      await expect(buyer.getByText(text,{exact:true})).toHaveCount(1);
      console.info(JSON.stringify({fixture:"lost chat receipt after trade switch",acceptedCommands:1,receiptReads:1,terminalWrites:terminalWrites.filter(row=>row.id===command).length,hiddenReads}));
      let refusedID:string|undefined;
      const refuse=f.serviceHook(async(request,phase)=>{
        if(phase!=="request"||request.operation!=="command")return;
        const command=JSON.parse(request.payload).command;
        if(command.action!=="chat"||command.trade_id!==id)return;
        refusedID=command.command_id;
        await f.fulfillService(request,409,{code:"chat_full",message:"This conversation has reached its size limit."});
        return false;
      });
      const refused="Keep this refused message";
      await seller.getByLabel("Message",{exact:true}).fill(refused);
      await seller.getByRole("button",{name:"Send",exact:true}).click();
      await expect.poll(()=>terminalWrites.filter(row=>row.id===refusedID).map(row=>row.status)).toEqual(["rejected"]);
      await expect(seller.getByText(/This conversation has reached its size limit/)).toBeVisible();
      await expect(seller.getByLabel("Message",{exact:true})).toHaveValue(refused);
      await expect(seller.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
      refuse();
    }
    const draft=seller.getByLabel("Message",{exact:true});await draft.fill("Keep this draft");
    await expect(seller.getByRole("button",{name:"Send",exact:true})).toBeEnabled();
    await seller.getByRole("button",{name:"About trade chat",exact:true}).click();
    await expect(seller.getByRole("tooltip")).toContainText("full saved chat");
    await snapshots("chat-help");await seller.keyboard.press("Escape");
    await expect(draft).toHaveValue("Keep this draft");
    const node=await draft.elementHandle();
    await navigate(seller,"Home");await navigate(seller,"Trades");
    await expect(draft).toBeVisible();await expect(draft).toHaveValue("Keep this draft");expect(await node!.evaluate(el=>el.isConnected)).toBe(true);
    const checkNotice=makerRole==="buyer"&&outcome==="release"&&!profile&&!process.env.ARKET_UI_PHONE;
    if(checkNotice)await navigate(seller,"Home");
    // Reporting an earlier payment is possible before payout attachment.
    // A new transfer must wait for the wallet's verified payment prompt.
    if(makerRole==="buyer")await expect(buyer.getByRole("button",{name:"Copy payment amount"})).toBeVisible({timeout:30000});
    await buyer.getByRole("button",{name:/^I've sent /}).click();
    const payment=buyer.getByRole("dialog",{name:"Confirm you sent the payment?"});
    await expect(payment.getByRole("button",{name:"About payout approval"})).toBeVisible();
    await expect(payment).not.toContainText(/renewal/i,{useInnerText:true});
    await expect(payment).not.toContainText(/no payment is owed|refund/i);
    await payment.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
    await expect(room).toHaveAttribute("data-trade-state","payment_sent");
    if(checkNotice){
      const notice=seller.getByRole("complementary",{name:"New trade update"});
      await expect(notice).toBeVisible();
      const updates=notice.getByRole("button",{name:"View updates",exact:true});
      if(await updates.isVisible()){
        await updates.click();
        await seller.getByRole("dialog",{name:"Trade updates"}).getByRole("button",{name:/The buyer reported payment/}).click();
      }else{
        await expect(notice).toContainText("The buyer reported payment");
        await notice.getByRole("button",{name:"Open trade",exact:true}).click();
      }
      await expect(seller.getByRole("button",{name:"Release Bitcoin",exact:true})).toBeVisible();
      await expect(draft).toHaveValue("Keep this draft");
    }
    await snapshots("payment-reported");
    if(process.env.ARKET_UI_PHONE&&outcome==="release"){
      const release=seller.getByRole("button",{name:"Release Bitcoin",exact:true});
      await expect(release).toBeInViewport({ratio:1});
      const button=await release.boundingBox(),navigation=await seller.getByRole("navigation",{name:"Main navigation",exact:true}).boundingBox();
      expect(button!.y+button!.height).toBeLessThanOrEqual(navigation!.y);
    }
    const releaseStarted=performance.now();
    let cancelToRequestMs:string|null|undefined;
    if(outcome==="refund"){
      await confirmTradeAction(seller,"Ask to cancel");
      await expect(room).toHaveAttribute("data-trade-state","cancelling");await snapshots("cancellation-review");
      await expect(buyer.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
      if(profile){
        const requester=seller.locator("[data-trade-state]");
        await expect(requester).toHaveAttribute("data-cancel-to-request-ms",/^\d+$/);
        cancelToRequestMs=await requester.getAttribute("data-cancel-to-request-ms");
      }
      if(makerRole==="seller")await navigate(seller,"Home");
      await confirmTradeAction(buyer,"Agree to cancel and return funds");
      if(makerRole==="seller"){
        await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("refunded");
        await navigate(seller,"Trades");
      }
    }else if(outcome==="dispute"){
      await openDisclosure(buyer,"More trade options");
      await expect(buyer.getByRole("button",{name:"Open dispute",exact:true})).toBeEnabled({timeout:65000});
      await buyer.getByRole("button",{name:"Open dispute",exact:true}).click();
      await expect(room).toHaveAttribute("data-trade-state","payment_sent");
      const opening=buyer.getByRole("dialog",{name:"Open a dispute?"});
      await expect(opening).toContainText("full saved chat or no chat");
      await expect(opening).not.toContainText(/renewal/i,{useInnerText:true});
      await expect(opening.getByRole("button",{name:"Request. About who signs"})).toBeVisible();
      await expect(opening).toContainText("dispute fee from escrow");
      await expect(opening).not.toContainText("100%");
      await snapshots("dispute-confirmation");
      await buyer.getByRole("dialog").getByRole("button",{name:"Open dispute",exact:true}).click();
      // Separate the buyer's submission from delivery to the other wallet.
      await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000,message:"Coordinator accepted the dispute"}).toBe("disputed");
      for(const [role,page] of [["buyer",buyer],["seller",seller]] as const)
        await expect(page.locator(`[data-trade-id="${id}"]`),`${role} received the dispute`).toHaveAttribute("data-trade-state","disputed");
      await snapshots("dispute-open");
      await expect(buyer.getByLabel("Message",{exact:true})).toHaveCount(0);
      await expect(buyer.getByRole("heading",{name:"You opened this dispute",exact:true})).toBeVisible();
      await expect(buyer.getByRole("checkbox",{name:/Share message/})).toHaveCount(0);
      await buyer.getByLabel("Statement for the platform").fill("Please review the complete conversation.");
      let evidenceLost=false;const attempts:string[]=[];
      f.serviceHook(async(request,phase)=>{
        if(request.operation!=="command"||JSON.parse(request.payload).command.action!=="evidence")return;
        if(phase==="request")attempts.push(request.payload);
        if(phase==="reply"&&!evidenceLost){evidenceLost=true;return false;}
      });
      await buyer.getByRole("button",{name:"Send my statement",exact:true}).click();
      // A later trade hint may already show the authenticated accepted statement;
      // otherwise the exact pending command is retried, never a new statement.
      try{await expect.poll(async()=>await buyer.getByRole("heading",{name:"Statement received",exact:true}).isVisible()||await buyer.locator('button:has-text("Send my statement"):enabled').isVisible()).toBe(true);}
      catch(error){
        const saved=await f.trade(id),data=JSON.parse(saved.details!);
        console.info(JSON.stringify({fixture:"lost evidence reply",makerRole,state:saved.state,revision:saved.revision,evidenceCount:Object.keys(data.evidence??{}).length,
          attempts:attempts.length,evidenceLost,busy:await buyer.getByRole("progressbar").count(),errors,trace:await trace?.(buyer),
          service:f.serviceCalls.slice(-12).map(row=>({operation:row.operation,action:row.action}))}));
        throw error;
      }
      if(!await buyer.getByRole("heading",{name:"Statement received",exact:true}).isVisible())await buyer.getByRole("button",{name:"Send my statement",exact:true}).click();
      if(attempts.length>1)expect(attempts[1]).toBe(attempts[0]);
      await expect(buyer.getByRole("heading",{name:"Statement received",exact:true})).toBeVisible();
      await expect(buyer.getByLabel("Statement for the platform")).toHaveCount(0);
      await expect(buyer.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
      await snapshots("statement-reviewing");
      await openSavedTrade(seller,id);
      const submitted=receiptProbe?f.waitCommand("evidence"):undefined;
      await submitStatementWithoutChat(seller,"Please review the agreed payment.");
      if(submitted){
        const command=JSON.parse((await submitted).payload).command.command_id;
        await expect.poll(()=>terminalWrites.filter(row=>row.id===command)).toEqual([{id:command,transport:true,status:"done"}]);
      }
      const context=await browser.newContext();
      try{
        const arbiter=await context.newPage();await arbiter.goto(f.adminURL);
        await loginFixtureAdmin(arbiter,f.arbiterKey);
        await arbiter.getByLabel("Trade ID",{exact:true}).fill(id);
        await arbiter.getByRole("button",{name:"Review submissions",exact:true}).click();
        await reviewRuling(arbiter,{buyer:100,seller:0,arbiter:0},"buyer");
        // Wait for the coordinator to save each approval before checking its UI.
        // The renewed ruling may already have an earlier version on the trade.
        const submitRuling=async()=>{
          const [reply]=await Promise.all([
            arbiter.waitForResponse("**/api/admin/ruling"),
            arbiter.getByRole("dialog").getByRole("button",{name:"Confirm ruling",exact:true}).click(),
          ]);
          return reply;
        };
        if(makerRole==="seller"){
          // Expire one deposit and quote a renewal fee the signed dispute cannot pay.
          const original=JSON.parse((await f.trade(id)).details!);
          const [lock]=original.locks;
          const coin=f.coins.find(c=>c.outpoint.txid===lock.txid&&c.outpoint.vout===lock.vout)!;
          if(backups){
            expect((await submitRuling()).status()).toBe(200);
            await expect(arbiter.getByRole("heading",{name:"Exact ruling saved.",exact:true})).toBeVisible();
          }
          coin.expiresAt=String(Math.floor(Date.now()/1000)-60);
          f.info.fees.intentFee.offchainOutput="1.0";
          if(!backups){
            await arbiter.getByRole("dialog").getByRole("button",{name:"Confirm ruling",exact:true}).click();
            await expect(arbiter.getByText(/The estimated Ark renewal fee is 2 sats/)).toBeVisible();
            expect(f.calls.register).toBe(0);
            expect(f.serviceCalls.filter(call=>call.action==="ruling")).toHaveLength(0);
            const blocked=await f.trade(id);
            expect(blocked.state).toBe("disputed");
            expect(JSON.parse(blocked.details!)).toMatchObject({locks:original.locks,dispute:original.dispute});
            expect(JSON.parse(blocked.details!).refreshProof).toBeUndefined();
          }

          if(paidRenewal){
            await openSavedTrade(buyer,id);
            await expect(buyer.getByRole("button",{name:"Check renewal fee",exact:true})).toHaveCount(0);
            await buyer.getByRole("button",{name:backups?"Approve dispute payment":"Review required escrow renewal",exact:true}).click();
            const review=buyer.getByRole("dialog",{name:"Pay the escrow renewal fee?"});
            await expect(review.getByRole("button",{name:"Pay 3 sats",exact:true})).toBeEnabled();
            expect(f.calls.register).toBe(0);
            await snapshots("paid-renewal-fee-review");
            let changedFee=false;
            const stopChangingFee=f.serviceHook(async(request,phase)=>{
              if(!changedFee&&phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="renew_escrow"){
                changedFee=true;
                f.info.fees.intentFee.offchainOutput="2.0";
              }
            });
            await review.getByRole("button",{name:"Pay 3 sats",exact:true}).click();
            await expect(buyer.getByText(/The Ark fee changed before registration/)).toBeVisible({timeout:30000});
            stopChangingFee();
            expect(changedFee).toBe(true);
            expect(f.calls.register).toBe(0);
            f.info.fees.intentFee.offchainOutput="1.0";
            await buyer.getByRole("button",{name:backups?"Approve dispute payment":"Check escrow renewal",exact:true}).click();
            await expect(review.getByRole("button",{name:"Pay 3 sats",exact:true})).toBeEnabled();
            await review.getByRole("button",{name:"Pay 3 sats",exact:true}).click();
            await expect.poll(()=>f.calls.register,{timeout:30000,message:"Register the approved renewal exactly once"}).toBe(1);
            await expect.poll(async()=>JSON.parse((await f.trade(id)).details!).refreshProof,{timeout:30000,message:"Verify the registered renewal"}).toBeTruthy();
            const refreshed=JSON.parse((await f.trade(id)).details!);
            expect(refreshed.locks.map(({script,value}:{script:string;value:number})=>({script,value})))
              .toEqual(original.locks.map(({script,value}:{script:string;value:number})=>({script,value})));
            const change=f.coins.find(coin=>coin.outpoint.txid===refreshed.locks[0].txid&&coin.outpoint.vout===2);
            const proof=Transaction.fromPSBT(Buffer.from(f.registration!.proof,"base64"));
            expect(proof.inputsLength).toBe(4);
            expect(proof.outputsLength).toBe(3);
            const sponsor=proof.getInput(3).witnessUtxo!;
            expect(BigInt(change!.amount)).toBe(sponsor.amount-3n);
            expect(change!.script).toBe(Buffer.from(sponsor.script).toString("hex"));
            expect(change?.commitmentTxids).toContain(refreshed.refreshProof.commitmentTxid);
            expect(f.calls.register).toBe(1);
          }
          f.info.fees.intentFee.offchainOutput="0.0";
          await arbiter.getByRole("button",{name:"Review submissions",exact:true}).click();
          if(backups){
            await expect(arbiter.getByLabel("Who may approve",{exact:true})).toBeDisabled();
            await arbiter.getByRole("checkbox").check();
            await arbiter.getByRole("button",{name:"Review ruling",exact:true}).click();
          }else await reviewRuling(arbiter,{buyer:100,seller:0,arbiter:0},"buyer");
          // The expired deposit is still unswept. Both contracts and any
          // approved fee input need their own completed forfeit.
          expect(f.forfeitCounts).toEqual([paidRenewal?3:2]);
        }
        let response=await submitRuling();
        if(response.status()===409){
          await expect(arbiter.getByText("The case changed. Review the current submissions.",{exact:true})).toBeVisible();
          const latest=await f.trade(id);
          expect(BigInt(latest.revision)).toBeGreaterThan(BigInt(response.request().postDataJSON().revision));
          expect(JSON.parse(latest.details!).ruling).toBeUndefined();
          await arbiter.getByRole("button",{name:"Review submissions",exact:true}).click();
          if(backups){
            await arbiter.getByRole("checkbox").check();
            await arbiter.getByRole("button",{name:"Review ruling",exact:true}).click();
          }else await reviewRuling(arbiter,{buyer:100,seller:0,arbiter:0},"buyer");
          response=await submitRuling();
        }
        expect(response.status()).toBe(200);
        await expect(arbiter.getByRole("heading",{name:"Exact ruling saved.",exact:true})).toBeVisible();
        const current=await f.trade(id);
        if(makerRole==="seller"){
          const refreshed=JSON.parse(current.details!);
          expect(refreshed.refreshProof).toBeTruthy();
          expect(f.calls.register).toBe(1);
          if(inviteExit){
            const response=arbiter.waitForResponse(r=>r.url().endsWith("/open-bitcoin"));
            await arbiter.getByRole("button",{name:"Open unilateral exit",exact:true}).click();
            const opened=await response;
            expect(opened.ok(),opened.ok()?"":await opened.text()).toBe(true);
            const invited=JSON.parse((await f.trade(id)).details!);
            expect(invited.bitcoinRecoveryRuling).toBe(refreshed.ruling.command.command_id);
            expect(invited.rulingSelection).toBeUndefined();
            expect(invited.locks).toEqual(refreshed.locks);
            expect(f.calls.register).toBe(1);
          }
        }
        const beforePayout={submit:f.calls.submitArk,finalize:f.calls.finalizeArk,pending:f.calls.pendingArk};
        let payoutReply:Promise<void>|undefined;
        let stopPayoutReplies:(()=>void)|undefined;
        let payoutID:string|undefined;
        if(paidRenewal){
          // Keep the alternate service route from returning the held reply.
          transport.beforeMessage=async()=>false;
          f.loseArkSubmitReply();
          payoutReply=new Promise<void>(accepted=>{
            stopPayoutReplies=f.serviceHook(async(request,phase)=>{
              if(phase!=="reply"||request.operation!=="execute")return;
              const command=JSON.parse(request.payload).authorization.command;
              if(command.action!=="dispatch"||command.phase!=="submit"||command.scope.trade_id!==id)return;
              payoutID=command.operation_id;
              accepted();
              return false;
            });
          });
        }
        for(const [role,page] of [["buyer",buyer],["seller",seller]] as const)if(rulingSigner(current,role)){
          if(inviteExit)await expect(page.getByRole("button",{name:"Review unilateral exit",exact:true})).toBeVisible({timeout:30000});
          const approve=page.getByRole("button",{name:inviteExit?"Approve payment via Ark":"Approve dispute payment",exact:true});
          await expect(approve).toBeEnabled({timeout:30000});
          await approve.click();
          await page.getByRole("dialog").getByRole("button",{name:"Confirm dispute payment",exact:true}).click();
        }
        if(payoutReply){
          try{
            await payoutReply;
            expect(f.calls.submitArk).toBe(beforePayout.submit+1);
            expect(f.calls.finalizeArk).toBe(beforePayout.finalize);
            const keys=deriveKeys(buyerPhrase);
            try{
              if(backups){
                await expect.poll(()=>{
                  const heads=recoveryHeads(keys.recovery,[...a.records.values()].filter(event=>event.pubkey===keys.recoveryPublicKey));
                  return heads.get(`financial:${payoutID}:submit`)?.record.payload.stage;
                },{timeout:30000}).toBe("submit");
                const replicas=new RecoveryReplicas([a.url,b.url], keys.recovery);
                try{
                  const head=await replicas.readHead(`financial:${payoutID}:submit`);
                  expect(head?.record.payload.stage).toBe("submit");
                }finally{replicas.close();}
              }
              await takerContext.close();
              // Exact recovery can move to another device once its predecessor's lease ends.
              await f.expireWriter(keys.coordinationPublicKey,{trade_id:id,generation:JSON.parse(current.details!).generation});
            }finally{keys.recovery.fill(0);keys.lifecycles.fill(0);keys.coordination.fill(0);}
          }finally{stopPayoutReplies?.();transport.beforeMessage=undefined;}
          restoredContext=await browser.newContext(options);
          const restored=await restoredContext.newPage();
          await restored.goto(f.url);
          await restoreWallet(restored,buyerPhrase);
          // Recovery can settle the ruling before the active list renders.
          // Let the unlocked wallet finish and open the settled receipt.
          await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("resolved");
          await openSavedTrade(restored,id,true);
          await expect(restored.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","resolved",{timeout:30000});
          expect(f.calls.pendingArk).toBeGreaterThan(beforePayout.pending);
          expect(f.calls.register).toBe(1);
          expect(f.calls.submitArk).toBe(beforePayout.submit+1);
          expect(f.calls.finalizeArk).toBe(beforePayout.finalize+1);
          await expect(restored.locator(".trade-actions .receipt")).toContainText("Dispute settled.");
          await navigate(restored,"Home");
          await expect(restored.locator("[data-wallet-balance]")).toContainText(restoredAwardBalance.toLocaleString("en-US"),{timeout:30000});
        }
      }finally{await context.close();}
    }else {
      await buyer.context().setOffline(true);
      let resumeApproval:(()=>void)|undefined;
      try{
        if(quietRenewal){
          const before=await renewEscrow();
          expect(before.paymentReport.command.action).toBe("paid");
          await navigate(seller,"Home");
          if(makerRole==="seller"){
            // The buyer stays offline. The unlocked seller can authorize the
            // next batch in the background, without reopening this room.
            await waitForRenewalApproval();
            // Let the approval for the replacement locks arrive during
            // review. Route it through the fixture that can hold the request.
            transport.beforeMessage=async()=>false;
            let release!:()=>void;
            const held=new Promise<void>(resolve=>{release=resolve;});
            const stop=f.serviceHook(async(request,phase)=>{
              if(phase==="request"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="renew_escrow")await held;
            });
            resumeApproval=()=>{stop();transport.beforeMessage=undefined;release();};
            await renewEscrow();
          }
          await openSavedTrade(seller,id);
          const latest=await f.trade(id),renewed=JSON.parse(latest.details!);
          expect(latest.state).toBe("payment_sent");
          expect(renewed.deadline).toBe(before.deadline);
          expect(renewed.paymentReport).toEqual(before.paymentReport);
          expect(renewed.renewalHistory?.length??0).toBe(makerRole==="seller"?1:0);
          expect(renewed.payout).toBeUndefined();
          // Both renewals say payment_sent and show the same signing roles.
          // Opening a review on the previous locks correctly invalidates it
          // as soon as the seller receives the replacement.
          const active=seller.locator(`[data-trade-id="${id}"]`);
          const sellerAt=(revision:string)=>expect.poll(async()=>BigInt(await active.getAttribute("data-trade-revision")??0),
            {timeout:30000,message:"Seller has received the renewed escrow"}).toBeGreaterThanOrEqual(BigInt(revision));
          await sellerAt(latest.revision);
          if(quietRenewal){
            await seller.getByRole("button",{name:"View escrow details"}).click();
            const escrow=seller.getByRole("dialog",{name:"Trade escrow"});
            await escrow.getByText("Ark outputs",{exact:true}).click();
            await expect(escrow.getByText("Escrow renewed",{exact:true})).toHaveCount(1+(renewed.renewalHistory?.length??0));
            await seller.keyboard.press("Escape");
          }
          await seller.getByRole("button",{name:"Release Bitcoin",exact:true}).click();
          const review=seller.getByRole("dialog",{name:"Release Bitcoin?"});
          for(const lock of renewed.locks)
            await expect(review.getByRole("button",{name:`Copy VTXO outpoint ${lock.txid}:${lock.vout}`,exact:true})).toBeVisible();
          const who=review.getByRole("button",{name:"About who signs"});
          await who.click();
          await expect(review.getByRole("list",{name:"Who signs"})).toContainText("Agreed payout after renewal");
          await who.press("Escape");
          await expect(who).toHaveAttribute("aria-expanded","false");
          if(resumeApproval){
            resumeApproval();
            resumeApproval=undefined;
            await waitForRenewalApproval();
            await sellerAt((await f.trade(id)).revision);
          }
          const confirm=review.getByRole("button",{name:"Confirm payment and release"});
          await expect(confirm).toBeEnabled();
          await confirm.click();
        }else await confirmTradeAction(seller,"Release Bitcoin");
        await expect(seller.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","completed",{timeout:30000});
        const result=JSON.parse((await f.trade(id)).details!);
        expect(result.payout).toBeUndefined();
        expect(!!result.renewedRelease).toBe(!!quietRenewal);
        if(quietRenewal){
          expect(f.calls.register).toBe(makerRole==="seller"?2:1);
        }else{
          const consent=result.releaseConsent.command.payload;
          expect(JSON.parse(consent).payoutDigest).toMatch(/^[0-9a-f]{64}$/);
          expect(consent.length).toBeLessThan(200);
        }
      }finally{resumeApproval?.();await buyer.context().setOffline(false);}
      if(quietRenewal){
        await expect(buyer.locator(".trade-actions .receipt")).toContainText("Your Bitcoin is ready to spend.",{timeout:30000});
        // Only the joint buyer's first attachment is needed. A verified
        // renewal after the report must not require them to sign again.
        expect(f.serviceCalls.filter(c=>c.operation==="command"&&c.action==="replace_payout")).toHaveLength(makerRole==="buyer"?1:0);
      }
    }
    await expect(room).toHaveAttribute("data-trade-state",outcome==="release"?"completed":outcome==="refund"?"refunded":"resolved",{timeout:30000});
    const handoff=profile?await taker.locator("[data-trade-state]").evaluate(el=>({acceptToMatchMs:el.getAttribute("data-accept-to-match-ms"),matchToChatMs:el.getAttribute("data-match-to-chat-ms"),matchToReadyMs:el.getAttribute("data-match-to-ready-ms")})):undefined;
    const settlement=!profile?undefined:outcome==="refund"?{
      cancelToRequestMs,
      refundToReceiptMs:await buyer.locator("[data-trade-state]").getAttribute("data-refund-to-receipt-ms"),
    }:{releaseToReceiptMs:await seller.locator("[data-trade-state]").getAttribute("data-release-to-receipt-ms")};
    const releaseObservedMs=performance.now()-releaseStarted;
    if(!restoredContext)await snapshots(`${outcome}-observed`);
    if(makerRole==="buyer"&&outcome==="release"){
      await navigate(maker,"Activity");await maker.getByRole("tab",{name:"Trade history",exact:true}).click();
      const back=maker.getByRole("button",{name:"Back to history",exact:true});
      if(await back.isVisible())await back.click();
      const row=maker.locator(`[data-activity-trade="${id}"]`);await expect(row).toBeVisible();
      // Session grants already established this persona. Reopening its receipt
      // must use that owner, without a second worker read or a wrong taker fee.
      await maker.evaluate(()=>{
        const scope=window as typeof window&{lateIdentityReads?:number;restoreIdentityReads?:()=>void},post=Worker.prototype.postMessage;
        scope.lateIdentityReads=0;scope.restoreIdentityReads=()=>{Worker.prototype.postMessage=post;};
        Worker.prototype.postMessage=function(this:Worker,message:any,options?:Transferable[]|StructuredSerializeOptions){
          if(message?.command?.method==="tradeIdentity"){scope.lateIdentityReads!++;return;}
          return Reflect.apply(post,this,[message,options]);
        };
      });
      try{
        await row.click();const receipt=maker.locator(".trade-actions .receipt");
        await expect(receipt).toContainText("Your Bitcoin is ready to spend.");
        await expect(receipt.getByText("500 sats",{exact:true})).toBeVisible();
        await expect(receipt.getByText("4,500 sats",{exact:true})).toBeVisible();
        expect(await maker.evaluate(()=>(window as typeof window&{lateIdentityReads:number}).lateIdentityReads)).toBe(0);
        await uiCapture(maker,"lean-market/receipt","known-buyer-persona");
      }finally{await maker.evaluate(()=>(window as typeof window&{restoreIdentityReads:()=>void}).restoreIdentityReads());}
    }
    const backgroundBitcoin=bitcoinRequestCounts(f.bitcoinRequests.slice(initial.bitcoinOffset));
    if(maintenance){
      // Both SDK receiving owners keep their cadence. Held graph reads and
      // Bitcoin polling cannot become prerequisites for any market approval.
      expect(f.calls.boardingProbes).toBeGreaterThan(0);
      expect(Object.keys(backgroundBitcoin).every(kind=>["boardingUtxoReads","maintenanceTipReads","addressPolls","transactionStatuses"].includes(kind))).toBe(true);
    }
    // Completion while every new Bitcoin read is held proves that these
    // responses are not market prerequisites. Total traffic also contains
    // background capture/maintenance and is not a routine-path attribution.
    expect(f.calls.bitcoinBroadcast).toBe(0);
    if(!backups)expect(a.records.size+b.records.size).toBe(0);
    // An automatic buyer deposit and the seller contribution share one
    // inline Ark submission. The two-party payout still finalizes separately.
    const joint=makerRole==="buyer";
    expect(f.calls.submitArk).toBe(joint?3:4);
    expect(f.calls.inlineArk).toBe(joint?1:0);
    expect(f.calls.finalizeArk).toBe(joint?2:4);
    expect(errors).toEqual([]);
    expect(graphReads).toBeGreaterThan(0);
    console.info(JSON.stringify({fixture:"current marketplace dispute and settlement",readableBackups:!!backups,makerRole,outcome,profile:profile??"baseline",samples:1,
      observedJourneyMs:Math.round(performance.now()-started),submit:f.calls.submitArk,finalize:f.calls.finalizeArk,
      ...handoff,...settlement,reopenedTaker:process.env.ARKET_PROFILE_REOPEN==="1",releaseObservedMs:Math.round(releaseObservedMs),feedbackDOMCommitMs:Number(await seller.locator("[data-feedback-ms]").getAttribute("data-feedback-ms")),
      maintenanceEnabled:maintenance,bitcoinReadRepliesHeld:!maintenance,heldBitcoinReads,backgroundBitcoin,archiveReads:a.reads.length+b.reads.length-initial.reads,
      coordinatorRecoveryRequestBytes:recoveryRequests.reduce((sum,r)=>sum+Buffer.byteLength(r.payload),0),
      coordinatorRecoveryRequests:recoveryRequests.length,journeyCoordinatorRequests:coordinatorRequests-initial.coordinatorRequests,liveNetwork:false}));
    console.info(JSON.stringify({fixture:"marketplace service reads",makerRole,outcome,...readCounts,live:false}));
    if(restoredContext)await spendRestoredBalance(restoredContext.pages()[0],f,sellerAddress,restoredAwardBalance);
  }finally{allowPayout?.();releaseGraphs();await restoredContext?.close();await makerContext.close();await takerContext.close();await f.close();await a.close();await b.close();await transport.close();if(receiptProbe)await rm(receiptFile,{force:true});}
});

for(const [interruption,backups] of [["unsent",false],["lost reply",false],["unsent",true]] as const)
test(`fresh phrase profile restores a ${interruption} current deposit${backups?" from backups":""} and excludes its inputs before ordinary spending`,async({browser})=>{
  test.skip(!!profile,"Fresh-profile recovery has its own deterministic interruption case.");
  test.setTimeout(120000);
  const a=await relayFixture(),b=await relayFixture();a.rejectWrites=b.rejectWrites=!backups;a.disconnectOnRead=b.disconnectOnRead=!backups;
  const f=await boardingFixture({recoveryRelays:[a.url,b.url]});
  const original=await browser.newContext(),fresh=await browser.newContext();
  let releaseReply!:()=>void,submitted!:()=>void;
  const reply=new Promise<void>(resolve=>{releaseReply=resolve;}),attempt=new Promise<void>(resolve=>{submitted=resolve;});
  let phrase="",scope:{trade_id:string;generation:string}|undefined;
  try{
    if(backups)for(const context of [original,fresh])await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
      // Explicit archive validation uses pinned Bitcoin observations. Synthetic
      // fixture roots must be served locally, as in the Lightning recovery cases.
      const response=await fetch(f.url+"/bitcoin"+new URL(route.request().url()).pathname);
      await route.fulfill({status:response.status,contentType:response.headers.get("content-type")??"text/plain",body:await response.text()});
    });
    const page=await original.newPage();await page.goto(f.url);phrase=await createWallet(page);await connectWallet(page);
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
    await f.fundVirtual(ArkAddress.decode(address).pkScript,25000);
    const reserved=await f.fundVirtual(ArkAddress.decode(address).pkScript,5000);
    await expect(page.locator("[data-wallet-balance]")).toContainText("30,000");
    await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(page);await confirmOffer(page);
    const id=(await page.locator("[data-trade-id]").getAttribute("data-trade-id"))!;
    // Exercise a real saved reservation with Ark unavailable at preflight.
    // Blocking the bundled request itself would also block the reservation.
    if(interruption==="unsent")await f.arkPreflightOutage(true);
    const writers=new Set<string>();
    const stopExecution=f.serviceHook(async(request,phase)=>{
      if(request.operation!=="execute")return;
      const {command}=JSON.parse(request.payload).authorization;
      if(command.action!=="dispatch")return;
      if(phase==="request")writers.add(command.device);
      if(phase!=="reply")return;
      scope=command.scope;submitted();await reply;
      if(interruption==="lost reply")return false;
    });
    await confirmTradeAction(page,"Lock 5,000 sats and publish offer");await attempt;
    const priorSubmits=interruption==="unsent"?0:1;
    expect(f.calls.submitArk).toBe(priorSubmits);expect(f.calls.finalizeArk).toBe(0);
    if(backups){
      releaseReply();
      // The failed invocation must finish; its exact input remains reserved,
      // so the funding button is not a reliable idle signal. Both exact
      // interrupted transmissions have their existing bounded retry budget.
      await expect(page.getByRole("progressbar",{name:"Trade action in progress",exact:true})).toHaveCount(0,{timeout:45000});
      await configureRecovery(page,[a.url,b.url]);
    }
    // A relay can still deliver an authorized retry after the tab closes.
    // Keep coordinator preflight down while the ordinary payment goes directly to Ark.
    await original.close();releaseReply();
    // No original IndexedDB, storage repository, worker, signer or tab survives.
    let unavailable=interruption==="unsent";
    f.serviceHook(async(request,phase)=>{if(phase==="request"&&request.operation==="writer"&&unavailable&&JSON.parse(request.payload).command.action==="archive"){await f.fulfillService(request,503,{code:"unavailable",message:"Fixture archive unavailable"});return false;}});
    const restored=await fresh.newPage();await restored.goto(f.url);await restoreWallet(restored,phrase);
    await navigate(restored,"Home");
    if(unavailable){
      await expect(restored.locator("[data-wallet-total]")).toContainText("30,000");
      await restored.getByRole("button",{name:"Send",exact:true}).click();
      await expect(restored.getByRole("dialog")).toContainText("Account recovery needs attention");
      await expect(restored.getByLabel("Recipient",{exact:true})).toBeVisible();
      await restored.keyboard.press("Escape");
      await restored.getByRole("button",{name:"Receive",exact:true}).click();
      await chooseReceiveFormat(restored,"Bitcoin");
      await expect(restored.locator("[data-receive-code]")).toHaveText(/^bitcoin:tb1p/);
      const bitcoin=(await restored.locator("[data-receive-code]").textContent())!.split("?")[0];
      await restored.keyboard.press("Escape");
      await f.deposit(bitcoin,42000);
      expect(f.calls.register).toBe(0); // Reservation admission still fences selection.
      unavailable=false;
      await restored.getByRole("button",{name:"Send",exact:true}).click();
      await restored.getByRole("button",{name:"Retry account recovery",exact:true}).click();
      // Admission alone must start enabled Bitcoin receiving. No second Receive
      // click, page reload or expiring Ark output is needed to wake the SDK.
      await expect.poll(()=>f.calls.finalize,{timeout:30000}).toBe(1);
      expect(f.calls.register).toBe(1);
      expect(f.coins.find(coin=>coin.outpoint.txid===reserved)?.isSpent).toBe(false);
      await restored.keyboard.press("Escape");
    }
    await expect(restored.getByRole("button",{name:"Send",exact:true})).toBeEnabled({timeout:30000});
    await restored.getByRole("button",{name:"Send",exact:true}).click();
    await restored.getByLabel("Recipient",{exact:true}).fill(address);
    await restored.getByLabel("Amount in sats",{exact:true}).fill("1000");
    await restored.getByRole("button",{name:"Review payment",exact:true}).click();
    await restored.getByRole("button",{name:"Send 1000 sats",exact:true}).click();
    await expect(restored.getByRole("heading",{name:"Bitcoin sent",exact:true})).toBeVisible();
    expect(f.calls.submitArk).toBe(priorSubmits+1);expect(f.calls.finalizeArk).toBe(1);
    expect(f.coins.find(coin=>coin.outpoint.txid===reserved)?.isSpent).toBe(false);
    expect(writers.size,"Only the original device may dispatch before writer expiry").toBe(1);
    stopExecution();
    await restored.keyboard.press("Escape");
    if(interruption==="unsent")await f.arkPreflightOutage(false);
    const keys=deriveKeys(phrase);
    try{await f.expireWriter(keys.coordinationPublicKey,scope);}finally{keys.coordination.fill(0);keys.recovery.fill(0);keys.lifecycles.fill(0);}
    await openSavedTrade(restored,id);
    await expect(restored.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","listed",{timeout:30000});
    expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
    expect(f.coins.find(coin=>coin.outpoint.txid===reserved)?.isSpent).toBe(true);
  }finally{releaseReply();await original.close();await fresh.close();await f.close();await a.close();await b.close();}
});
