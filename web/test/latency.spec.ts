import {test,expect} from "@playwright/test";
import {ArkAddress,MnemonicIdentity,OnchainWallet} from "@arkade-os/sdk";
import type {Trade} from "../src/protocol";
import {details,verifyTradeConsent} from "../src/trade/model";
import {observeWallet,serviceRead} from "../../scripts/live-lightning";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {createWallet,receiveArkAddress} from "./helpers";
import {
  navigate,prepareOfferReview,confirmOffer,confirmTradeAction,reviewFundedTake,confirmFundedTake,
  openSavedTrade,
} from "../../scripts/live-browser";

test("fresh publication and verified conversation reuse across trade switches",async({browser})=>{
  test.setTimeout(120000);
  const relays=await Promise.all([relayFixture(),relayFixture()]);
  const fixture=await boardingFixture({recoveryRelays:relays.map(r=>r.url)});
  const contexts=await Promise.all([browser.newContext(),browser.newContext()]);
  await observeWallet(contexts[1]);
  const [maker,seller]=await Promise.all(contexts.map(c=>c.newPage()));
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  let holdChat=false;
  let makerChannel:string|undefined;
  const reads:string[]=[];
  const known=new Map<string,string[]>();
  fixture.serviceHook(async(request,phase)=>{
    if(phase!=="request")return;
    const payload=JSON.parse(request.payload);
    if(request.operation==="snapshot"&&payload.recent)known.set(request.reply,Object.keys(payload.known??{}));
    if(request.operation==="chat"&&holdChat){
      if(request.reply!==makerChannel)return;
      reads.push(payload.after?"suffix":"full");
      await gate;
    }
  });
  try{
    let makerRoot!:string;
    for(const page of [maker,seller]){
      await page.goto(fixture.url);
      const phrase=await createWallet(page,false);
      if(page===maker){
        const owner=MnemonicIdentity.fromMnemonic(phrase,{isMainnet:false});
        makerRoot=(await OnchainWallet.create(owner,"mutinynet")).address;
      }
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      await page.keyboard.press("Escape");
      await fixture.fundVirtual(ArkAddress.decode(address).pkScript,300000);
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000");
    }
    const ids:string[]=[];
    for(let i=0;i<2;i++){
      await navigate(maker,"Market");
      await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
      await prepareOfferReview(maker,{role:"buyer"});
      await confirmOffer(maker);
      const start=fixture.serviceCalls.length;
      await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
      const room=maker.locator("[data-trade-state]");
      await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});
      ids.push((await room.getAttribute("data-trade-id"))!);
      const writes=fixture.serviceCalls.slice(start).filter(r=>r.operation==="writer").map(r=>r.action);
      expect(writes.filter(action=>action==="claim"||action==="status")).toEqual(["claim"]);
      expect(fixture.calls.submitArk).toBe(i+1);
      expect(fixture.calls.finalizeArk).toBe(i+1);
    }
    const [other,id]=ids;
    await navigate(seller,"Market");
    // Inspect exactly what a prospective counterparty receives, including the signed draft.
    const awards=await Promise.all(ids.map(async id=>{
      const listing=await serviceRead<Trade>(seller,"listing",{id}),terms=details(listing);
      verifyTradeConsent(listing,terms);
      expect(terms.maker.bitcoinAddress).toMatch(/^tb1p/);
      expect(listing.details).not.toContain(makerRoot);
      expect(listing.details).not.toMatch(/\b(?:descriptor|signingDescriptor|derivationPath|path)\b|m\/86'/i);
      return terms.maker.bitcoinAddress;
    }));
    expect(awards[0]).not.toBe(awards[1]);
    await seller.locator(`[data-offer-id="${id}"]`).click();
    await reviewFundedTake(seller);
    // Exercise the fallback with both live and detail delivery held back.
    // The status probe must overlap the taker's writer reply.
    let unblock!:()=>void,payer="",held=false,reference:unknown,lookup:unknown;
    const writerReply=new Promise<void>(resolve=>{unblock=resolve;});
    const stop=fixture.serviceHook(async(request,phase)=>{
      const input=JSON.parse(request.payload);
      if(phase==="reply"&&request.reply===payer&&(request.operation==="changes"||
        request.operation==="trade"&&input.id===id&&input.match_receipts?.length))
        await writerReply;
      if(request.operation==="take"&&phase==="request"&&input.signed.command.trade_id===id){
        if(input.phase==="prepare"){
          payer=request.reply;
          reference={...input.signed.recovery,payload:""};
        }
        if(input.phase==="status")lookup=input.signed.recovery;
      }
      if(request.operation==="writer"&&request.reply===payer&&phase==="reply"&&
        input.command.scope?.trade_id===id&&input.command.action==="reconcile"){
        held=true;
        await writerReply;
      }
    });
    try{
      await confirmFundedTake(seller);
      await expect.poll(()=>held&&!!lookup,{timeout:15000}).toBe(true);
      expect(lookup).toEqual(reference);
    }finally{unblock();stop();}
    await expect(maker.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
    await expect(seller.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","funded",{timeout:30000});
    await expect(maker.getByLabel("Message",{exact:true})).toBeEnabled();
    const send=async(text:string)=>{
      await seller.getByLabel("Message",{exact:true}).fill(text);
      const reply=fixture.waitCommand("chat");
      await seller.locator(".chat-compose button[type=submit]").click();
      await reply;
      await expect(seller.locator(".chat-message.is-own").filter({hasText:text}).getByRole("img")).toHaveAccessibleName(/^(Sent|Read)$/);
    };
    await send("first verified message");
    const first=maker.getByText("first verified message",{exact:true});
    await expect(first).toBeVisible();
    known.clear();
    const hold=fixture.holdVtxoReadAfter(0);
    try{
      await maker.reload();
      await hold.entered;
      await expect(maker.locator(".trade-chat-area")).toBeVisible();
      await expect(maker.getByText(/Reconnect your wallet to continue securing/)).toHaveCount(0);
    }finally{hold.release();}
    await expect(first).toBeVisible();
    // Only the reloaded maker owns both trades. The seller refreshes its own
    // chat after delivery and must never be held behind the maker's read.
    const makerReply=()=>[...known].find(([,active])=>ids.every(id=>active.includes(id)))?.[0];
    await expect.poll(makerReply).toBeTruthy();
    makerChannel=makerReply();
    await openSavedTrade(maker,other);
    await expect(maker.locator("[data-trade-state]")).toHaveAttribute("data-trade-state","listed");
    holdChat=true;
    await send("while away");
    await expect(seller.getByText("while away",{exact:true})).toBeVisible();
    expect(reads).toEqual([]);
    await openSavedTrade(maker,id);
    await expect.poll(()=>reads.length).toBeGreaterThan(0);
    await expect(first).toBeVisible();
    await expect(maker.getByLabel("Message",{exact:true})).toBeEnabled();
    expect(reads).toEqual(["suffix"]);
    release();
    await expect(maker.getByText("while away",{exact:true})).toHaveCount(1);
    await expect(first).toHaveCount(1);
    expect(reads).toEqual(["suffix"]);
  }finally{
    release();
    await Promise.all(contexts.map(c=>c.close()));
    await fixture.close();
    await Promise.all(relays.map(r=>r.close()));
  }
});
