import { test, expect, type BrowserContext, type Page } from "@playwright/test";
import {deriveKeys,tradeIdentity} from "../src/wallet/keys";
import {decrypt,getConversationKey} from "nostr-tools/nip44";
import { ArkAddress } from "@arkade-os/sdk";
import { hex } from "../src/protocol";
import {financialPSBT} from "../src/wallet/psbt";
import { boardingFixture } from "./boarding-fixture";
import {observeWallet} from "../../scripts/live-lightning";
import {receiveArkAddress, confirmOffer,prepareOfferReview, confirmTradeAction } from "./helpers";
import { createWallet, connectWallet, navigate, openSavedTrade, restoreWallet, unlockWallet } from "./helpers";

// One mandatory reputation path through the real browser → TS worker → Go
// coordinator stack: a first-timer and a repeat participant follow identical
// admission rules, both roles' terminal trades account once through the
// existing commands, and the visible standing view only ever reflects the
// issuer-verified pass held in encrypted local state.
for(const interrupted of [false,true])test(`standing: first and repeat trades account identically for both roles; lost claim reply ${interrupted}`, async ({ browser }) => {
  test.setTimeout(480000);
  const f = await boardingFixture({verifyArkScripts:true});
  const viewport = { width: 1440, height: 900 };
  try {
    const identities = new Array<{ context: BrowserContext; page: Page; errors: string[]; noise: string[];phrase:string;keys:ReturnType<typeof deriveKeys> }>();
    for (let i = 0; i < 3; i++) {
      const context = await browser.newContext({ viewport });
      await observeWallet(context);
      const page = await context.newPage();
      const errors: string[] = [];
      const noise: string[] = [];
      page.on("pageerror", error => errors.push(error.name + ": " + error.message));
      page.on("console", message => { if (message.type() === "warning" || message.type() === "error") noise.push(`${message.type()}: ${message.text()}`.slice(0, 300)); });
      await page.goto(f.url);
      const phrase=await createWallet(page),keys=deriveKeys(phrase);
      identities.push({context,page,errors,noise,phrase,keys});
      context.once("close",()=>{keys.coordination.fill(0);keys.recovery.fill(0);keys.lifecycles.fill(0);});
      await connectWallet(page);
      await page.getByRole("button", { name: "Receive", exact: true }).click();
      const address = receiveArkAddress((await page.locator("[data-receive-panel] [data-receive-code]").textContent())!);
      await f.fundVirtual(ArkAddress.decode(address).pkScript, 400000, 1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("400,000");
      await navigate(page, "Market");
    }
    const [maker, first, second] = identities;
    // Fresh participants share one explicit state; there is no invisible
    // "no reputation" mode to hide in.
    for (const { page } of identities) await expect(page.locator("[data-standing]")).toHaveText("Reputation New");
    const standingCommands = new Map<string,Set<string>>();
    const standingReceipts: string[] = [];
    const admittedTakes=new Map<string,unknown>();
    f.serviceHook(async(request,phase)=>{
      if(request.operation==="take"&&phase==="request"){
        const {phase:takePhase,signed}=JSON.parse(request.payload);
        if(takePhase==="prepare"){
          const {window}=JSON.parse(signed.command.payload).standing;
          const proof=JSON.parse(decrypt(window.box,getConversationKey(f.arbiterKey,window.sender)));
          admittedTakes.set(signed.command.trade_id+":"+signed.command.actor,proof.initial);
        }
      }
      if(request.operation!=="command"||phase!=="request")return;const command=JSON.parse(request.payload).command;
      if(command?.action!=="standing")return;
      const index=identities.findIndex(entry=>entry.keys&&tradeIdentity(entry.keys,command.trade_id).actor===command.actor);expect(index).toBeGreaterThanOrEqual(0);
      const key=`${index}:${command.trade_id}`,commands=standingCommands.get(key)??new Set<string>();
      commands.add(command.command_id);standingCommands.set(key,commands);
    });
    const exactButton=(page:Page,name:string)=>page.getByRole("button",{name,exact:true});
    async function reviewTake(page:Page,id:string){
      await page.locator(`[data-offer-id="${id}"]`).click();
      await exactButton(page,"Lock 5,000 sats and accept offer").click();
    }
    async function fundTake(page:Page){
      await page.getByRole("dialog").getByRole("button",{name:"Lock 5,000 sats to escrow",exact:true}).click();
    }


    const runTrade = async (takerPage: typeof maker.page,race=false) => {
      await navigate(maker.page, "Market");
      await maker.page.locator("header.page-title").getByRole("button", { name: "Create offer", exact: true }).click();
      await prepareOfferReview(maker.page, { role: "seller" });
      await confirmOffer(maker.page);
      const room = maker.page.locator("[data-trade-id]");
      await expect(room).toHaveAttribute("data-trade-state", "draft");
      const id = (await room.getAttribute("data-trade-id"))!;
      await maker.page.getByRole("button", { name: "Lock 5,000 sats and publish offer", exact: true }).click();
      await maker.page.getByRole("dialog").getByRole("button", { name: /^Lock [\d,]+ sats to escrow$/, exact: true }).click();
      try{await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});}
      catch(error){
        const feedback=await room.getByRole("alert").allTextContents();
        const actions=f.serviceCalls.filter(call=>call.trade===id).map(call=>call.action??call.operation);
        throw new Error(`Publication stalled: ${feedback.join(" ")}; requests=${actions.join(",")}; Ark submits=${f.calls.submitArk}, finalizes=${f.calls.finalizeArk}`,{cause:error});
      }
      if(race)await raceTake(id);
      else {
        await reviewTake(takerPage,id);
        await fundTake(takerPage);
      }
      await expect(takerPage.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", /^(matched|funded)$/);
      if(!race)await confirmTradeAction(maker.page,/^Lock [\d,]+ sats$/);
      await expect.poll(async()=>JSON.parse((await f.trade(id)).details!).makerBondPaired).toBe(true);
      await expect(maker.page.getByRole("region", { name: "Chat", exact: true })).toBeVisible({ timeout: 30000 });
      await takerPage.getByRole("button", { name: /^I've sent / }).click();
      await takerPage.getByRole("button",{name:"Confirm payment sent",exact:true}).click();
      await expect(maker.page.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", "payment_sent");
      await confirmTradeAction(maker.page, "Release Bitcoin");
      await expect(maker.page.locator("[data-trade-id]")).toHaveAttribute("data-trade-state", "completed", { timeout: 30000 });
      return id;
    };

    async function raceTake(id:string){
      const winner=tradeIdentity(first.keys,id).actor,loser=tradeIdentity(second.keys,id).actor;
      type Take={operation:string;locks:{vout:number;value:number;script:string}[];payout:{signedArkTx:string;checkpointTxs:string[]}};
      const attempts=new Map<string,Take>(),winningReplies=new Set<string>();
      let holdLoser=true,dropWinner=true;
      const original=JSON.parse((await f.trade(id)).details!).locks[0];
      const makerCoin=f.coins.find(c=>c.outpoint.txid===original.txid&&c.outpoint.vout===original.vout)!;
      let admitBoth!:()=>void;
      const reviewed=new Promise<void>(resolve=>{admitBoth=resolve;});
      const remove=f.serviceHook(async(request,phase)=>{
        const value=JSON.parse(request.payload),command=value.signed?.command;
        if(request.operation!=="take"||command?.trade_id!==id)return;
        if(value.phase==="prepare"&&phase==="request"){
          attempts.set(command.actor,JSON.parse(command.payload));
          if(attempts.size===2){makerCoin.isSpent=true;admitBoth();}
          await reviewed;
        }
        if(command.actor===loser&&holdLoser&&(value.phase==="status"||value.phase==="return"))return false;
        if(value.phase==="status"&&command.actor===winner&&phase==="reply"&&dropWinner){
          winningReplies.add(command.command_id);
          return false;
        }
      });
      const before=f.calls.finalizeArk;
      try{
        await maker.page.goto("about:blank");
        await Promise.all([first,second].map(({page})=>reviewTake(page,id)));
        expect((await f.trade(id)).taker).toBeUndefined();
        expect(f.calls.finalizeArk).toBe(before);
        await Promise.all([first,second].map(({page})=>fundTake(page)));
        await expect.poll(()=>attempts.size,{timeout:30000}).toBe(2);
        await expect.poll(()=>f.calls.finalizeArk,{timeout:30000}).toBe(before+2);
        const losingCoin=f.coins.find(c=>c.outpoint.txid===attempts.get(loser)!.operation)!;
        losingCoin.isSpent=true;
        makerCoin.isSpent=false;
        await expect.poll(async()=>(await f.trade(id)).taker,{timeout:30000}).toBe(winner);
        losingCoin.isSpent=false;
        await expect.poll(()=>[attempts.size,winningReplies.size],{timeout:90000}).toEqual([2,1]);
        dropWinner=false;
        const accepted=await f.trade(id);
        expect(accepted.taker).toBe(winner);
        await first.page.reload();await unlockWallet(first.page);
        await openSavedTrade(first.page,id);
        await expect(first.page.getByRole("button",{name:/^I've sent /})).toBeDisabled();
        expect(JSON.parse((await f.trade(id)).details!).pairingConsent).toBeUndefined();
        await maker.page.goto(f.url);await unlockWallet(maker.page);await openSavedTrade(maker.page,id);
        await confirmTradeAction(maker.page,/^Lock [\d,]+ sats$/);
        await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
        const paired=JSON.parse((await f.trade(id)).details!);
        const approved=financialPSBT(JSON.parse(paired.pairingConsent.command.payload).payout.signedArkTx).id;
        expect(paired.locks.find((lock:{role:string})=>lock.role==="maker_bond")).toMatchObject({txid:approved,vout:0,value:original.value});
        expect(f.coins.find(c=>c.outpoint.txid===original.txid&&c.outpoint.vout===original.vout)).toMatchObject({isSpent:true,arkTxid:approved});
        expect(f.calls.finalizeArk).toBe(before+4);
        const contribution=attempts.get(loser)!;
        const payout=financialPSBT(contribution.payout.signedArkTx);
        for(const lock of contribution.locks)expect(f.coins.find(c=>c.outpoint.txid===contribution.operation&&c.outpoint.vout===lock.vout)).toMatchObject({script:lock.script,amount:String(lock.value),isSpent:false});
        await second.context.close();
        // The restored device may claim the return only after the old device's lease expires.
        await f.expireWriter(second.keys.coordinationPublicKey,{trade_id:id,generation:paired.generation});
        await Promise.all([maker,first].map(({page})=>page.goto("about:blank")));
        holdLoser=false;
        const restored=await browser.newContext({viewport});
        try{
          const page=await restored.newPage();
          await page.goto(f.url);
          await restoreWallet(page,second.phrase);
          await expect.poll(()=>f.coins.find(c=>c.outpoint.txid===payout.id&&c.outpoint.vout===0),{timeout:45000}).toMatchObject({script:hex(payout.getOutput(0).script!),amount:String(contribution.locks.reduce((sum,lock)=>sum+lock.value,0)),isSpent:false});
          expect(f.calls.finalizeArk).toBe(before+5);
          for(const lock of contribution.locks){
            const checkpoint=contribution.payout.checkpointTxs.map(financialPSBT).find(tx=>tx.getInput(0).index===lock.vout)!;
            expect(f.coins.find(c=>c.outpoint.txid===contribution.operation&&c.outpoint.vout===lock.vout)).toMatchObject({isSpent:true,spentBy:checkpoint.id,arkTxid:payout.id});
          }
          for(const lock of attempts.get(winner)!.locks)expect(f.coins.find(c=>c.outpoint.txid===attempts.get(winner)!.operation&&c.outpoint.vout===lock.vout)?.isSpent).toBe(false);
          expect((await f.trade(id)).taker).toBe(winner);
        }finally{await restored.close();}
        for(const {page} of [maker,first]){await page.goto(f.url);await unlockWallet(page);await openSavedTrade(page,id);}
      }finally{admitBoth();remove();}
    }

    let dropped=false;
    if(interrupted)f.serviceHook(async(request,phase)=>{if(request.operation!=="command"||phase!=="reply")return;const command=JSON.parse(request.payload).command;if(command?.action!=="standing")return;const trade=await f.trade(command.trade_id);if(command.actor!==trade.maker)return;if(dropped)return;dropped=true;return false;});
    const firstTrade = await runTrade(first.page);
    await navigate(maker.page,"Market");
    // The lost claim replays in the background: the badge settles without
    // any user action, and the replay stays on the same durable command.
    await expect(maker.page.locator("[data-standing]")).toHaveText("Reputation New · 1", { timeout: 30000 });
    const takerBadge = first.page.locator("[data-standing]");
    try {
      await expect(takerBadge).toHaveText("Reputation New · 1", { timeout: 30000 });
    } catch (error) {
      const standingRows = await first.page.evaluate(() => new Promise<string[]>((resolve) => {
        const req = indexedDB.open("arket.v2.vault:mutinynet:arket-local-v1", 1);
        req.onsuccess = () => { const db = req.result; const all = db.transaction("vault").objectStore("vault").getAllKeys(); all.onsuccess = () => resolve((all.result as string[]).map(String).filter(k => k.includes("standing"))); db.close(); };
        req.onerror = () => resolve(["idb-error"]);
      }));
      throw new Error(`taker badge stuck: rows=${standingRows.join(",")}; receipts=${standingReceipts.join(" | ")}; errors=${identities.map(i => i.errors.join(";")).join("/")}`, { cause: error });
    }
    expect(standingCommands.get(`0:${firstTrade}`)?.size).toBe(1);
    expect(standingCommands.get(`1:${firstTrade}`)?.size).toBe(1);

    await navigate(first.page,"Market");
    const secondTrade = await runTrade(first.page,!interrupted);
    expect(admittedTakes.get(firstTrade+":"+tradeIdentity(first.keys,firstTrade).actor)).toEqual({new:true});
    expect(admittedTakes.get(secondTrade+":"+tradeIdentity(first.keys,secondTrade).actor)).toMatchObject({count:1,serial:expect.any(String),signature:expect.any(String)});
    await expect(maker.page.locator("[data-standing]")).toHaveText("Reputation New · 2", { timeout: 30000 });
    await expect(first.page.locator("[data-standing]")).toHaveText("Reputation New · 2", { timeout: 30000 });
    if(interrupted)await expect(second.page.locator("[data-standing]")).toHaveText("Reputation New");
    expect(standingCommands.get(`0:${secondTrade}`)?.size).toBe(1);
    expect(standingCommands.get(`1:${secondTrade}`)?.size).toBe(1);
    expect(standingCommands.has(`2:${secondTrade}`)).toBe(false);
    for (const { errors, noise } of identities) expect(errors, `page errors: ${errors.join("; ")}; console: ${noise.join("; ")}`).toEqual([]);
  } finally {
    await f.close();
  }
});
