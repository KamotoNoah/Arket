import {expect,test,type Page} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {hex} from "../src/protocol";
import {checkpointTrade,details,verifyTradeConsent} from "../src/trade/model";
import {boardingFixture} from "./boarding-fixture";
import {
  receiveArkAddress,spendRestoredBalance,restoreWallet,unlockWallet,createConnectedWallet,
  setupParticipants,expectPublished,connectWallet,
} from "./helpers";
import {confirmFundedTake,confirmOffer,confirmTradeAction,navigate,openSavedTrade,prepareOfferReview,reviewFundedTake} from "../../scripts/live-browser";

type Fixture=Awaited<ReturnType<typeof boardingFixture>>;
async function fundedWallet(page:Page,f:Fixture,amount:number){
  await page.goto(f.url);await createConnectedWallet(page);
  await page.getByRole("button",{name:"Receive",exact:true}).click();
  const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
  await page.keyboard.press("Escape");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,amount);
  await expect(page.locator("[data-wallet-balance]")).toContainText(amount.toLocaleString("en-US"));
  await navigate(page,"Market");
  return address;
}
async function publishSale(maker:Page,f:Fixture){
  await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
  await prepareOfferReview(maker,{role:"seller"});await confirmOffer(maker);
  await confirmTradeAction(maker,"Lock 5,000 sats and publish offer");
  const id=await expectPublished(maker,f),offer=await f.trade(id),listed=details(offer);
  expect(listed.offlinePairing?.limitSats).toBe("110000");
  expect(listed.locks).toHaveLength(1);
  const [bond]=listed.locks;
  const deposit=f.coins.find(c=>c.outpoint.txid===bond.txid&&c.outpoint.vout===bond.vout)!;
  expect(deposit).toMatchObject({amount:"5000",isSpent:false});
  return {id,offer,listed,bond,deposit};
}

test("a deposit-only seller can fund manually when the buyer arrives before a top-up",async({browser})=>{
  test.setTimeout(120000);
  const f=await boardingFixture({verifyArkScripts:true,oneShot:true});
  const a=await browser.newContext(),b=await browser.newContext();
  try{
    const maker=await a.newPage(),buyer=await b.newPage();
    const address=await fundedWallet(maker,f,5000);
    await fundedWallet(buyer,f,300000);
    const {id,bond,deposit}=await publishSale(maker,f);
    expect(f.calls.submitArk).toBe(1);
    await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();
    await buyer.locator(`[data-offer-id="${id}"]`).click();
    await confirmTradeAction(buyer,"Lock 5,000 sats and accept offer");
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
    await unlockWallet(maker,false);
    await openSavedTrade(maker,id);
    await expect(maker.getByRole("button",{name:"Receive 100,000 sats",exact:true})).toBeEnabled({timeout:30000});
    await f.fundVirtual(ArkAddress.decode(address).pkScript,100000);
    const lock="Lock 100,000 sats";
    await expect(maker.getByRole("button",{name:lock,exact:true})).toBeEnabled({timeout:30000});
    expect(details(await f.trade(id)).locks[0]).toEqual(bond);
    expect(deposit.isSpent).toBe(false);
    await confirmTradeAction(maker,lock);
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("funded");
    const funded=await f.trade(id);
    verifyTradeConsent(checkpointTrade(funded));
    expect(details(funded).offlinePairing?.operation).toBeUndefined();
    expect(deposit.arkTxid).toBe(details(funded).locks[0].txid);
    expect(f.calls.errors).toEqual([]);
  }finally{await a.close();await b.close();await f.close();}
});

for(const spent of [false,true])
test(spent?"an unlocked seller authorizes one later top-up and never substitutes a replacement":
  "one unlock after a top-up enables automatic funding while the seller is offline",async({browser})=>{
  test.setTimeout(120000);
  const f=await boardingFixture({verifyArkScripts:true});
  const a=await browser.newContext(),b=await browser.newContext();
  try{
    const maker=await a.newPage(),taker=await b.newPage();
    let makerAddress="",takerAddress="";
    await setupParticipants([maker,taker],async page=>{
      if(page===maker)makerAddress=await fundedWallet(page,f,5000);
      else takerAddress=await fundedWallet(page,f,300000);
    });
    const {id,offer,listed,bond,deposit}=await publishSale(maker,f);
    expect(f.calls.submitArk).toBe(1);
    const lock=async()=>{
      await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
      await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();
    };
    await navigate(maker,"Home");
    if(!spent)await lock();
    const activated=f.waitCommand("activate_sale");
    const topUp=(amount:number)=>f.fundVirtual(ArkAddress.decode(makerAddress).pkScript,amount);
    const held=spent?f.holdArkSubmit(110330):undefined;
    const first=await topUp(spent?249000:250000);
    if(held){
      try{
        // Another balance update while the sale output is being created
        // must not start a second payment for this approval.
        await test.step("Prepare the spendable sale output",()=>held.entered,{timeout:30000});
        await topUp(1000);
      }finally{held.release();}
    }else await unlockWallet(maker,false);
    // No offer navigation or approval after the top-up. The private receipt
    // and the self-payment that creates the spendable output must both land.
    const request=await test.step("Activate this sale once",()=>activated,{timeout:30000});
    const {command}=JSON.parse(request.payload);
    expect(command).toMatchObject({trade_id:id,actor:offer.maker,expected_revision:offer.revision});
    expect(await f.commandResult(command)).toMatchObject({command_id:command.command_id,trade:{id,state:"listed",revision:offer.revision}});
    expect(details(await f.trade(id)).locks).toEqual([bond]);
    const approved=JSON.parse(JSON.parse(command.payload).offlineGrant.consent.command.payload);
    expect(approved).toMatchObject({generation:listed.generation,locks:[bond],limitSats:"110000"});
    const parent=approved.saleTxid;
    expect(parent).toMatch(/^[0-9a-f]{64}$/);
    expect(parent).not.toBe(bond.txid);
    await expect.poll(()=>f.coins.find(c=>c.outpoint.txid===first)?.arkTxid,{timeout:30000}).toBe(parent);
    const sale=f.coins.find(c=>c.outpoint.txid===parent&&c.outpoint.vout===0)!;
    expect(sale).toMatchObject({amount:"110330",isSpent:false});
    await expect(maker.locator("[data-wallet-balance]")).toContainText("250,000",{timeout:30000});
    expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([2,2]);
    let replacement:string|undefined;
    if(spent){
      await spendRestoredBalance(maker,f,takerAddress,250000);
      await maker.keyboard.press("Escape");
      expect(sale.isSpent).toBe(true);
      await expect(maker.locator("[data-wallet-balance]")).toHaveText(/^0\s*sats$/,{timeout:30000});
      replacement=await topUp(250000);
      await expect(maker.locator("[data-wallet-balance]")).toContainText("250,000",{timeout:30000});
      await lock();await unlockWallet(maker,false);
      await expect(maker.locator("[data-wallet-balance]")).toContainText("250,000",{timeout:30000});
    }
    await lock();
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await confirmTradeAction(taker,"Lock 5,000 sats and accept offer");
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toMatch(/^(matched|funded)$/);
    await f.monitorEscrow();
    if(spent){
      await unlockWallet(maker,false);await openSavedTrade(maker,id);
      await expect(maker.getByRole("button",{name:"Lock 100,000 sats",exact:true})).toBeEnabled({timeout:30000});
      expect(details(await f.trade(id)).pairingConsent).toBeUndefined();
      expect(deposit.isSpent).toBe(false);
      expect(f.coins.find(c=>c.outpoint.txid===replacement)?.isSpent).toBe(false);
    }else{
      await expect.poll(async()=>(await f.trade(id)).state,{timeout:60000}).toBe("funded");
      const trade=await f.trade(id),d=details(trade);
      verifyTradeConsent(checkpointTrade(trade));
      const operation=d.locks[0].txid;
      expect(d.offlinePairing?.operation).toBe(operation);
      expect(d.locks.map(l=>l.value)).toEqual([105000,5000]);
      for(const coin of [deposit,sale])expect(coin).toMatchObject({isSpent:true,arkTxid:operation});
      await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();
    }
    const approvals=f.serviceCalls.filter(c=>c.trade===id&&c.operation==="command"&&c.action==="activate_sale");
    expect(new Set(approvals.map(c=>c.command))).toEqual(new Set([command.command_id]));
    // Deposit, self-payment and take, plus either the ordinary spend or pairing.
    expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([4,4]);
    expect(f.calls.errors).toEqual([]);
  }finally{await a.close();await b.close();await f.close();}
});

async function publishSharedSales(f:Fixture,maker:Page,buyers:Page[],topUpLater=false){
  let address="";
  await setupParticipants([maker,...buyers],async page=>{
    // Enough for two distinct deposits and exactly one spendable sale.
    if(page===maker)address=await fundedWallet(page,f,topUpLater?10000:120330);
    else await fundedWallet(page,f,300000);
  });
  const first=await publishSale(maker,f);
  const bundled=f.coins.find(c=>c.outpoint.txid===first.bond.txid&&c.outpoint.vout===1);
  if(!topUpLater)expect(bundled).toMatchObject({amount:"110330",isSpent:false});
  await navigate(maker,"Home");
  await expect(maker.locator("[data-wallet-balance]")).toContainText(topUpLater?"5,000":"115,330",{timeout:30000});
  await navigate(maker,"Market");
  const second=await publishSale(maker,f);
  expect(second.listed.maker.payoutKey).not.toBe(first.listed.maker.payoutKey);
  expect(second.offer.details).not.toContain(first.listed.maker.payoutKey);
  expect(second.bond.txid).not.toBe(first.bond.txid);
  await navigate(maker,"Home");
  let sale=bundled!;
  if(topUpLater){
    const topUp=await f.fundVirtual(ArkAddress.decode(address).pkScript,110330);
    const approved=()=>new Set(f.serviceCalls.filter(c=>c.operation==="command"&&c.action==="activate_sale").map(c=>c.trade));
    await expect.poll(approved,{timeout:60000}).toEqual(new Set([first.id,second.id]));
    const parent=()=>f.coins.find(c=>c.outpoint.txid===topUp)?.arkTxid;
    await expect.poll(parent,{timeout:30000}).toBeTruthy();
    sale=f.coins.find(c=>c.outpoint.txid===parent()&&c.outpoint.vout===0)!;
    expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([3,3]);
  }
  expect(sale).toMatchObject({amount:"110330",isSpent:false});
  await expect(maker.locator("[data-wallet-balance]")).toContainText("110,330",{timeout:30000});
  await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
  const locked=maker.getByLabel("Wallet password",{exact:true});
  await expect(locked).toBeVisible();
  return {address,first,second,sale,locked};
}

async function winSharedSale(f:Fixture,taker:Page,id:string){
  await taker.locator(`[data-offer-id="${id}"]`).click();
  await confirmTradeAction(taker,"Lock 5,000 sats and accept offer");
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toMatch(/^(matched|funded)$/);
  await f.monitorEscrow();
  await expect.poll(async()=>(await f.trade(id)).state,{timeout:60000}).toBe("funded");
  const trade=await f.trade(id),d=details(trade);
  verifyTradeConsent(checkpointTrade(trade));
  const operation=d.locks[0].txid;
  expect(d.offlinePairing?.operation).toBe(operation);
  return {d,operation};
}

test("a second offer can win the shared sale offline and a top-up re-arms only the first deposit",async({browser})=>{
  test.setTimeout(150000);
  const f=await boardingFixture({verifyArkScripts:true});
  const a=await browser.newContext(),b=await browser.newContext();
  try{
    const maker=await a.newPage(),taker=await b.newPage();
    const {address,first,second,sale,locked}=await publishSharedSales(f,maker,[taker]);
    const {d,operation}=await winSharedSale(f,taker,second.id);
    expect(JSON.parse(d.pairingConsent!.command.payload)).toMatchObject({
      locks:[second.bond],saleTxid:first.bond.txid,shared:{owner:first.listed.maker.payoutKey,vout:1,value:110330},
    });
    for(const coin of [sale,second.deposit])expect(coin).toMatchObject({isSpent:true,arkTxid:operation});
    expect(first.deposit.isSpent).toBe(false);
    await expect(locked).toBeVisible();
    expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([4,4]);

    const activated=f.waitCommand("activate_sale");
    const topUp=await f.fundVirtual(ArkAddress.decode(address).pkScript,110330);
    await unlockWallet(maker,false);
    const request=await test.step("Re-arm the first deposit after its sibling settled",()=>activated,{timeout:30000});
    const {command}=JSON.parse(request.payload),approval=JSON.parse(command.payload);
    expect(command.trade_id).toBe(first.id);
    expect(approval).toMatchObject({spentBy:operation,locks:[first.bond]});
    const {saleTxid}=JSON.parse(approval.offlineGrant.consent.command.payload);
    expect(saleTxid).toMatch(/^[0-9a-f]{64}$/);
    await expect.poll(()=>f.coins.find(c=>c.outpoint.txid===topUp)?.arkTxid,{timeout:30000}).toBe(saleTxid);
    expect(f.coins.find(c=>c.outpoint.txid===saleTxid&&c.outpoint.vout===0)).toMatchObject({amount:"110330",isSpent:false});
    expect((await f.trade(first.id)).state).toBe("listed");
    expect(first.deposit.isSpent).toBe(false);
    expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([5,5]);
    expect(f.calls.errors).toEqual([]);
  }finally{await a.close();await b.close();await f.close();}
});

test("one top-up after two listings prepares both offers with a single transfer",async({browser})=>{
  test.setTimeout(150000);
  const f=await boardingFixture({verifyArkScripts:true});
  const a=await browser.newContext(),b=await browser.newContext();
  try{
    const maker=await a.newPage(),buyer=await b.newPage();
    const {first,second,sale,locked}=await publishSharedSales(f,maker,[buyer],true);
    const {operation}=await winSharedSale(f,buyer,second.id);
    for(const coin of [sale,second.deposit])expect(coin).toMatchObject({isSpent:true,arkTxid:operation});
    expect(first.deposit.isSpent).toBe(false);
    await expect(locked).toBeVisible();
    expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([5,5]);
    expect(f.calls.errors).toEqual([]);
  }finally{await a.close();await b.close();await f.close();}
});

test("the first offer wins offline and a second buyer can still be funded manually after a top-up",async({browser})=>{
  test.setTimeout(150000);
  const f=await boardingFixture({verifyArkScripts:true});
  const a=await browser.newContext(),b=await browser.newContext(),c=await browser.newContext();
  try{
    const maker=await a.newPage(),buyer=await b.newPage(),other=await c.newPage();
    const {address,first,second,sale,locked}=await publishSharedSales(f,maker,[buyer,other]);
    const {operation}=await winSharedSale(f,buyer,first.id);
    expect(sale).toMatchObject({isSpent:true,arkTxid:operation});

    // Match while the seller is offline, before any replacement funds exist.
    await other.locator(`[data-offer-id="${second.id}"]`).click();
    await confirmTradeAction(other,"Lock 5,000 sats and accept offer");
    await expect.poll(async()=>(await f.trade(second.id)).state,{timeout:30000}).toBe("matched");
    const matched=details(await f.trade(second.id));
    expect(matched.locks[0]).toEqual(second.bond);
    expect(matched.offlinePairing).toEqual({limitSats:"110000"});
    expect(matched.pairingConsent).toBeUndefined();
    await expect(locked).toBeVisible();

    const topUp=await f.fundVirtual(ArkAddress.decode(address).pkScript,100000);
    await unlockWallet(maker,false);
    await openSavedTrade(maker,second.id);
    const lock="Lock 100,000 sats";
    await expect(maker.getByRole("button",{name:lock,exact:true})).toBeEnabled({timeout:30000});
    expect(second.deposit.isSpent).toBe(false);
    expect(f.calls.submitArk).toBe(5);
    await confirmTradeAction(maker,lock);
    await expect.poll(async()=>(await f.trade(second.id)).state,{timeout:60000}).toBe("funded");
    const funded=await f.trade(second.id),manual=details(funded);
    verifyTradeConsent(checkpointTrade(funded));
    expect(manual.offlinePairing?.operation).toBeUndefined();
    expect(manual.locks[1]).toEqual(matched.locks[1]);
    const paired=manual.locks[0].txid;
    expect(paired).not.toBe(operation);
    for(const coin of [second.deposit,f.coins.find(c=>c.outpoint.txid===topUp)])
      expect(coin).toMatchObject({isSpent:true,arkTxid:paired});
    const winner=await f.trade(first.id);
    expect(winner.state).toBe("funded");
    expect(details(winner).offlinePairing?.operation).toBe(operation);
    for(const coin of [first.deposit,sale])expect(coin).toMatchObject({isSpent:true,arkTxid:operation});
    expect([f.calls.submitArk,f.calls.finalizeArk]).toEqual([6,6]);
    expect(f.calls.errors).toEqual([]);
  }finally{await a.close();await b.close();await c.close();await f.close();}
});

const scenarios={
  pair:"pairs on return",
  timeout:"returns after cutoff",
  unattended:"returns after cutoff with both wallets offline",
  automatic:"funds the sale while the seller stays offline",
  "automatic-buyer":"opens chat and sends queued instructions before buyer reconnects",
  "joint-interrupted":"recovers the exact joint dispatch lost before registration",
  "joint-short":"returns both joint inputs when indexed expiry cannot cover payment",
  "joint-cancel":"requires both traders to cancel before the buyer signs a payout",
  spent:"does not substitute spare funds after the seller spends the approved output",
  shortfall:"falls back to manual funding after the seller spends too much",
  "lost-pairing-reply":"pairs after a lost reply and reload",
  "offline-before-submit":"offline-before-submit",
  "offline-before-finalize":"offline-before-finalize",
};
for(const makerRole of ["buyer","seller"] as const)
for(const mode of makerRole==="seller"?["pair","automatic","spent","shortfall","lost-pairing-reply","timeout","unattended","offline-before-submit","offline-before-finalize"] as const:["pair","automatic-buyer","joint-interrupted","joint-short","joint-cancel","timeout","unattended"] as const)
test(`funded take with offline ${makerRole}-maker ${scenarios[mode]}`,async({browser})=>{
  test.setTimeout(mode.startsWith("offline-")?180000:120000);
  const timeout=mode==="timeout"||mode==="unattended";
  const automaticBuyer=mode==="automatic-buyer"||mode==="joint-cancel"||mode==="joint-interrupted"||mode==="joint-short";
  const optIn=automaticBuyer||mode==="automatic"||mode==="spent"||mode==="shortfall";
  const interrupted=mode.startsWith("offline-");
  const oneShot=mode==="automatic"||automaticBuyer;
  let shorten=false;
  const f:Fixture=await boardingFixture({verifyArkScripts:true,oneShot,
    afterArkFinalize(txid){
      if(!shorten)return;
      shorten=false;
      for(const coin of f.coins)if(coin.outpoint.txid===txid)coin.expiresAt=String(Math.floor(Date.now()/1000)+600);
    },...(timeout?{clockOffset:-11000}:interrupted?{clockOffset:-10765}:{})});
  const makerContext=await browser.newContext({viewport:{width:390,height:844}});
  const takerContext=await browser.newContext({viewport:{width:390,height:844},reducedMotion:makerRole==="buyer"?"reduce":"no-preference"});
  let resumeMatch:()=>void=()=>{};
  let funding:ReturnType<typeof f.holdArkSubmit>|undefined;
  try{
    const maker=await makerContext.newPage(),taker=await takerContext.newPage();
    let takerPhrase="", makerAddress="",takerAddress="";
    await setupParticipants([maker,taker],async page=>{
      await page.goto(f.url);
      const phrase=await createConnectedWallet(page);
      if(page===taker)takerPhrase=phrase;
      await page.getByRole("button",{name:"Receive",exact:true}).click();
      const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);
      if(page===maker)makerAddress=address;
      else takerAddress=address;
      await page.keyboard.press("Escape");
      await f.fundVirtual(ArkAddress.decode(address).pkScript,300000,1200);
      await expect(page.locator("[data-wallet-balance]")).toContainText("300,000",{timeout:30000});
      await navigate(page,"Market");
    });
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();
    await prepareOfferReview(maker,{role:makerRole});
    const review=maker.getByRole("dialog",{name:"Create an offer"});
    await expect(review.getByRole("checkbox",{name:/Manual (funding|pairing)/i})).toHaveCount(0);
    await confirmOffer(maker);
    if(optIn&&!automaticBuyer){
      const open=maker.getByRole("button",{name:"Lock 5,000 sats and publish offer",exact:true});
      await open.click();
      const dialog=maker.getByRole("dialog");
      const manual=dialog.getByRole("checkbox",{name:"Manual funding",exact:true});
      await expect(manual).toBeHidden();
      await expect(dialog.getByText("Spendable in your wallet")).toHaveCount(0);
      const explanation=dialog.getByText(/Your sale funds stay spendable/);
      await expect(explanation).toBeHidden();
      await dialog.locator("summary").filter({hasText:"Advanced"}).click();
      await expect(manual).not.toBeChecked();
      await expect(explanation).toBeVisible();
      await expect(explanation).toContainText("110,000 sats");
      await manual.check();
      await expect(dialog).toContainText("Fund the sale manually");
      await expect(dialog.getByText("Spendable in your wallet")).toHaveCount(0);
      await maker.keyboard.press("Escape");
      await open.click();
      await expect(explanation).toBeHidden();
      await expect(dialog).toContainText("Your sale funds stay spendable");
      await dialog.getByRole("button",{name:"Lock 5,000 sats to escrow",exact:true}).click();
    }else await confirmTradeAction(maker,"Lock 5,000 sats and publish offer",{manualPairing:!optIn});
    const room=maker.locator("[data-trade-state]");
    await expect(room).toHaveAttribute("data-trade-id",/\S/);
    const id=(await room.getAttribute("data-trade-id"))!;
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("listed");
    await expect(room).toHaveAttribute("data-trade-state","listed");
    const listed=details(await f.trade(id));
    expect(listed.directFunding).toBeDefined();
    expect(listed.directFunding?.autoPairSellerMaxSats).toBeUndefined();
    if(automaticBuyer){
      expect(listed.offlinePairing).toEqual({limitSats:"0",joint:true});
      expect(listed.locks).toHaveLength(1);
      await navigate(maker,"Home");
      await expect(maker.locator("[data-wallet-balance]")).toContainText("295,000",{timeout:30000});
    }else if(optIn){
      expect(listed.offlinePairing).toEqual({limitSats:"110000"});
      expect(listed.locks).toHaveLength(1);
      const sale=f.coins.find(c=>c.outpoint.txid===listed.locks[0].txid&&c.outpoint.vout===1);
      expect(sale).toMatchObject({amount:"110330",isSpent:false});
      await navigate(maker,"Home");
      await expect(maker.locator("[data-wallet-balance]")).toContainText("295,000",{timeout:30000});
      if(mode!=="automatic"){
        // Refresh the change and current HD address before reviewing a spend.
        // The wallet need not rotate past every script in the fixture.
        await connectWallet(maker);
        // Both amounts require the approved output as well as ordinary change.
        // In the first case the seller can still fund the sale manually.
        await spendRestoredBalance(maker,f,takerAddress,mode==="spent"?190000:220000);
        await maker.keyboard.press("Escape");
        await expect(maker.locator("[data-wallet-balance]")).toContainText(mode==="spent"?"105,000":"75,000",{timeout:30000});
        expect((await f.trade(id)).state).toBe("listed");
        expect(sale?.isSpent).toBe(true);
      }
    }else expect(listed.offlinePairing).toBeUndefined();
    await maker.getByRole("button",{name:"Lock wallet",exact:true}).click();
    await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();
    if(mode==="unattended")await makerContext.close();
    if(optIn)await maker.reload();

    const offer=taker.locator(`[data-offer-id="${id}"]`);
    await offer.click();
    const amount=makerRole==="buyer"?"105,000":"5,000";
    const bond=listed.locks.find(lock=>lock.role==="maker_bond")!;
    const coin=f.coins.find(c=>c.outpoint.txid===bond.txid&&c.outpoint.vout===bond.vout)!;
    const held=new Promise<void>(resolve=>{
      resumeMatch=()=>{coin.isSpent=false;resolve();};
    });
    let checkingMatch:()=>void;
    const matchRequested=new Promise<void>(resolve=>{checkingMatch=resolve;});
    const writerActions:string[]=[];
    const unhook=timeout||automaticBuyer?undefined:f.serviceHook(async(request,phase)=>{
      if(phase==="request"&&request.operation==="take"){
        const take=JSON.parse(request.payload);
        if(take.phase==="prepare"){
          coin.isSpent=true;
          const command=take.claim?.command;
          if(command?.scope?.trade_id===id)writerActions.push(`prepare:${command.action}:${command.expected_fence}`);
        }
        if(take.phase==="status"){checkingMatch();await held;}
      }
      if(phase==="request"&&request.operation==="writer"){
        const {command}=JSON.parse(request.payload);
        if(command.scope?.trade_id===id)writerActions.push(command.action);
      }
    });
    const note="Use reference Willow on the transfer.";
    const queueNote=makerRole==="buyer"&&(mode==="pair"||mode==="automatic-buyer");
    const beforeTake=f.calls.submitArk;
    if(mode==="automatic-buyer")f.loseArkSubmitReply();
    shorten=mode==="joint-short";
    const dropped=mode==="joint-interrupted"?f.interruptNextArkRequest("submit"):undefined;
    if(unhook)funding=f.holdArkSubmit();
    if(queueNote){
      await reviewFundedTake(taker);
      const review=taker.getByRole("dialog");
      await review.getByRole("checkbox",{name:"Send payment instructions when escrow is ready"}).check();
      await review.getByRole("textbox",{name:"Private payment instructions"}).fill(note);
      await confirmFundedTake(taker);
    }else await confirmTradeAction(taker,`Lock ${amount} sats and accept offer`);
    if(funding){
      const status=taker.locator("#trade-next-action");
      // Only the wallet's own submission should animate. Keep the match
      // pending independently so the handoff can be checked without a race.
      await test.step("Wait for the taker's funding submission",()=>funding!.entered,{timeout:15000});
      await expect(status).toHaveText("Securing your trade…");
      await expect(status).toHaveCSS("animation-name","none");
      const progress=taker.locator("[data-trade-state]").getByRole("progressbar");
      await expect(progress).toHaveAttribute("aria-valuetext","Step 2 of 3");
      const animation=await taker.locator(".trade-working").evaluate(bar=>getComputedStyle(bar,"::after").animationName);
      expect(animation).toBe(makerRole==="buyer"?"none":"trade-working");
      funding.release();
      await test.step("Wait for the funded take status request",()=>matchRequested,{timeout:15000});
      await expect(status).toHaveText("Funds locked. Confirming the match…");
      await expect(progress).toHaveCount(0);
      await expect(taker.getByRole("region",{name:"Chat",exact:true})).toHaveCount(0);
      expect(writerActions[0]).toBe("prepare:claim:0");
      expect(writerActions).not.toContain("claim");
      resumeMatch();unhook?.();
    }
    if(mode==="joint-short"){
      await expect.poll(async()=>(await f.trade(id)).state,{timeout:45000}).toBe("withdrawn");
      const returned=await f.trade(id),d=details(returned);
      expect(d.jointReturn).toBeDefined();
      expect(d.matchProof).toBeUndefined();
      verifyTradeConsent(checkpointTrade(returned));
      const operation=JSON.parse(d.jointReturn!.take.command.payload).operation;
      const inputs=f.coins.filter(c=>c.outpoint.txid===operation&&c.outpoint.vout<2);
      expect(inputs).toHaveLength(2);
      const refund=inputs[0].arkTxid;
      expect(refund).toMatch(/^[a-f0-9]{64}$/);
      expect(inputs.every(c=>c.isSpent&&c.arkTxid===refund)).toBe(true);
      const outputs=f.coins.filter(c=>c.outpoint.txid===refund);
      expect(outputs.map(c=>c.amount)).toEqual(["5000","105000"]);
      expect(outputs.map(c=>c.script)).toEqual([d.maker.address,JSON.parse(d.jointReturn!.take.command.payload).person.address].map(a=>hex(ArkAddress.decode(a).pkScript)));
      await expect(taker.getByText(/Your 105,000 sats have been returned/)).toBeVisible({timeout:30000});
      expect(f.calls.submitArk).toBe(beforeTake+2);
      expect(f.calls.errors).toEqual([]);
      return;
    }
    if(automaticBuyer){
      if(dropped){
        await test.step("Drop the joint request before registration",()=>dropped,{timeout:15000});
        await taker.reload();
        await unlockWallet(taker);
      }
      await f.monitorEscrow();
      await expect.poll(async()=>!!details(await f.trade(id)).makerBondPaired,{timeout:30000}).toBe(true);
      const paired=await f.trade(id),terms=details(paired);
      expect(paired.state).toBe("funded");
      verifyTradeConsent(checkpointTrade(paired));
      expect(terms.offlinePairing).toEqual({limitSats:"0",joint:true,operation:terms.locks[0].txid});
      expect(terms.locks[0].txid).not.toBe(bond.txid);
      expect(terms.locks.map(l=>[l.txid,l.vout])).toEqual([[terms.locks[0].txid,0],[terms.locks[0].txid,1]]);
      expect(terms.locks[0].script).toBe(terms.locks[1].script);
      expect(terms.locks.map(lock=>lock.value)).toEqual([5000,105000]);
      expect(terms.paymentReadyAt).toBe(terms.matchedAt);
      expect(terms.timingProof?.readyAt).toBe(terms.matchedAt);
      expect(terms.readinessRenewal?.command.actor).toBe(paired.taker);
      expect(terms.payout).toBeUndefined();
      const take=JSON.parse(terms.takerConsent!.command.payload);
      expect(take.jointRenewal).toEqual(terms.readinessRenewal);
      expect(take.timeoutReturn).toBeUndefined();
      expect(take.pairedPenalty).toBeUndefined();
      expect([f.calls.inlineArk,f.calls.finalizeArk]).toEqual([2,0]);
      expect(f.calls.submitArk).toBe(beforeTake+1);
      expect(f.serviceCalls.some(c=>c.trade===id&&(c.action==="pair_bond"||c.action==="payout"))).toBe(false);
      await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();
      if(dropped)await openSavedTrade(taker,id);
      const chat=taker.getByRole("region",{name:"Chat",exact:true});
      await expect(chat.getByRole("textbox",{name:"Message",exact:true})).toBeEnabled({timeout:30000});
      if(queueNote){
        await expect(chat.getByText(note,{exact:true})).toBeVisible();
        await expect.poll(()=>f.serviceCalls.filter(c=>c.trade===id&&c.operation==="command"&&c.action==="chat").length).toBe(1);
      }
      expect(details(await f.trade(id)).payout).toBeUndefined();
      if(mode==="joint-cancel"){
        await confirmTradeAction(taker,"Ask to cancel");
        await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000,message:"Coordinator received joint cancellation request"}).toBe("cancelling");
        await unlockWallet(maker);
        await openSavedTrade(maker,id);
        await confirmTradeAction(maker,"Agree to cancel and return funds");
        await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("refunded");
        const returned=await f.trade(id);
        verifyTradeConsent(checkpointTrade(returned));
        expect(details(returned).earlyCancellation).toBeUndefined();
        expect(f.serviceCalls.some(c=>c.trade===id&&c.action==="replace_payout")).toBe(false);
      }else{
        await unlockWallet(maker);
        await navigate(maker,"Home");
        await expect.poll(async()=>!!details(await f.trade(id)).payout,{timeout:60000}).toBe(true);
        const checked=details(await f.trade(id));
        expect(checked.timingProof).toEqual(terms.timingProof);
        if(queueNote){
          await openSavedTrade(maker,id);
          await expect(maker.getByText(note,{exact:true})).toBeVisible();
          await expect(maker.getByRole("button",{name:"Copy payment amount"})).toBeVisible({timeout:30000});
        }
        expect(f.serviceCalls.filter(c=>c.trade===id&&c.operation==="command"&&c.action==="replace_payout")).toHaveLength(1);
        expect(f.calls.submitArk).toBe(beforeTake+1);
      }
      expect(f.calls.errors).toEqual(mode==="automatic-buyer"?["fixture lost Ark submit reply"]:[]);
      return;
    }
    if(mode==="automatic"){
      await f.monitorEscrow();
      await expect.poll(async()=>{
        const current=await f.trade(id);
        return {state:current.state,paired:!!details(current).makerBondPaired,errors:f.calls.errors};
      },{timeout:60000}).toEqual({state:"funded",paired:true,errors:[]});
      expect([f.calls.inlineArk,f.calls.finalizeArk]).toEqual([3,0]);
      const funded=details(await f.trade(id)),operation=funded.locks[0].txid;
      expect(funded.offlinePairing).toEqual({limitSats:"110000",operation});
      expect(funded.locks.map(lock=>lock.value)).toEqual([105000,5000]);
      expect(f.coins.find(c=>c.outpoint.txid===bond.txid&&c.outpoint.vout===1)).toMatchObject({isSpent:true,arkTxid:operation});
      expect(f.coins.find(c=>c.outpoint.txid===operation&&c.outpoint.vout===1)).toMatchObject({
        amount:"10330",script:hex(ArkAddress.decode(funded.maker.address).pkScript),isSpent:false});
      expect(f.calls.submitArk).toBe(beforeTake+2);
      expect(f.serviceCalls.some(c=>c.trade===id&&c.action==="pair_bond"&&c.operation==="command")).toBe(false);
      await expect(maker.getByLabel("Wallet password",{exact:true})).toBeVisible();
      await expect(taker.getByRole("button",{name:/^I've sent /})).toBeEnabled({timeout:30000});
      await unlockWallet(maker);
      await navigate(maker,"Home");
      await expect(maker.locator("[data-wallet-balance]")).toContainText("195,000",{timeout:30000});
      await openSavedTrade(maker,id);
      await expect(room).toHaveAttribute("data-trade-state","funded",{timeout:30000});
      expect(f.calls.submitArk).toBe(beforeTake+2);
      return;
    }
    await expect.poll(async()=>(await f.trade(id)).state,{timeout:30000}).toBe("matched");
    const matched=await f.trade(id),terms=details(matched);
    expect(matched.fiat_minor).toBe("10000");
    expect(terms.fundingDeadline).toBe(terms.matchedAt!+terms.directFunding!.fundingWindow);
    expect(terms.locks.map(lock=>lock.role)).toEqual(["maker_bond","taker_bond"]);
    expect(terms.locks.map(lock=>lock.value)).toEqual([5000,makerRole==="buyer"?105000:5000]);
    expect(terms.pairingConsent).toBeUndefined();
    expect(terms.offlinePairing?.operation).toBeUndefined();
    expect(terms.paymentReadyAt).toBeUndefined();
    if(makerRole==="seller")await expect(taker.getByRole("button",{name:/^I've sent /})).toHaveCount(0);
    await expect(taker.getByRole("region",{name:"Chat",exact:true})).toBeVisible();
    if(timeout){
      const submits=f.calls.submitArk,finalizations=f.calls.finalizeArk;
      if(mode==="unattended"){
        await takerContext.close();
        // Only the monitor may touch this signed, already elapsed match.
        expect(terms.fundingDeadline!).toBeLessThan(Date.now()/1000);
        expect(JSON.parse(terms.takerConsent!.command.payload).timeoutReturn).toMatchObject({
          id:expect.any(String),signature:expect.any(String),
        });
        expect((await f.trade(id)).revision).toBe(matched.revision);
        await f.monitorEscrow();
      }else{
        if(makerRole==="seller")f.loseArkFinalizeReply();
        await taker.getByRole("button",{name:"Recover locked funds",exact:true}).click();
        const review=taker.getByRole("dialog",{name:"Recover your locked funds?",exact:true});
        await expect(review).toContainText(`${amount} sats`);
        await review.getByRole("button",{name:"Return my funds",exact:true}).click();
      }
      await expect.poll(async()=>details(await f.trade(id)).earlyCancellation?.returns[matched.taker!]?.observed,{timeout:45000}).toBeTruthy();
      const returned=await f.trade(id),closed=details(returned);
      expect(closed.earlyCancellation?.makerTimeout).toBe(true);
      expect(closed.earlyCancellation?.penalty?.at).toBe(listed.latestMatchAt!+listed.directFunding!.fundingWindow);
      expect(f.calls.submitArk).toBe(submits+1);
      const bond=listed.locks[0];
      expect(f.coins.find(coin=>coin.outpoint.txid===bond.txid&&coin.outpoint.vout===bond.vout)?.isSpent).toBe(false);
      if(mode==="unattended"){
        expect(returned.state).toBe("refunding");
        verifyTradeConsent(checkpointTrade(returned));
        const leg=closed.earlyCancellation!.returns[matched.taker!];
        expect(leg.automatic).toBe(true);
        expect(JSON.parse(terms.takerConsent!.command.payload).timeoutReturn).toEqual({
          id:leg.consent.command.command_id,signature:leg.consent.signature,
        });
        expect(leg.consent.command.expected_revision).toBe(matched.revision);
        expect(f.calls.finalizeArk).toBe(finalizations+1);
        const refund=f.coins.find(c=>c.outpoint.txid===leg.observed&&c.outpoint.vout===0);
        expect(refund).toMatchObject({amount:String(terms.locks[1].value),script:hex(ArkAddress.decode(terms.taker!.address).pkScript),isSpent:false});
        return;
      }
      await taker.reload();
      await unlockWallet(taker);
      await navigate(taker,"Home");
      await expect(taker.locator("[data-wallet-balance]")).toContainText("300,000",{timeout:30000});
      expect(f.calls.submitArk).toBe(submits+1);
      expect(f.calls.finalizeArk).toBe(finalizations+1);
      if(makerRole==="seller"){
        await takerContext.close();
        const fresh=await browser.newContext();
        try{
          const restored=await fresh.newPage();
          await restored.goto(f.url);
          await restoreWallet(restored,takerPhrase);
          await navigate(restored,"Home");
          await expect(restored.locator("[data-wallet-balance]")).toContainText("300,000",{timeout:30000});
          expect(f.calls.submitArk).toBe(submits+1);
          expect(f.calls.finalizeArk).toBe(finalizations+1);
          await spendRestoredBalance(restored,f,makerAddress,300000);
        }finally{await fresh.close();}
      }
      return;
    }
    const chat=taker.getByRole("region",{name:"Chat",exact:true});
    const composer=chat.getByRole("textbox",{name:"Message",exact:true});
    const send=chat.getByRole("button",{name:"Send",exact:true});
    const sellerHint=chat.getByText("The seller can reply once the payment window opens.",{exact:true});
    if(makerRole==="seller"){
      await expect(sellerHint).toBeVisible();
      await expect(composer).toBeEnabled();
      await composer.fill("I’m here.");
      await expect(send).toBeEnabled();
    }else{
      await expect(chat.getByRole("status")).toHaveText(["Chat opens when the payment window starts."]);
      await expect(sellerHint).toHaveCount(0);
      await expect(composer).toHaveCount(0);
      await expect(send).toHaveCount(0);
    }
    await expect(taker.locator("#trade-next-action")).toHaveCount(0);
    await expect(taker.locator("[data-trade-state]").getByRole("progressbar")).toHaveCount(0);
    expect(!!listed.directFunding?.autoPairBuyer).toBe(makerRole==="buyer");
    const submits=f.calls.submitArk;
    // Pairing and buyer approval share a budget. A retained submission can
    // pair immediately while the buyer still has to verify and sign.
    const expectFunded=()=>expect.poll(async()=>{
      const current=await f.trade(id),d=details(current);
      return {paired:!!d.makerBondPaired,state:current.state,submissions:f.calls.submitArk-submits,
        payoutRequested:f.serviceCalls.some(c=>c.trade===id&&c.action==="payout"),
        deadlinePassed:Date.now()>=d.fundingDeadline!*1000,finalizations:f.calls.finalizeArk};
    },{timeout:interrupted?85000:60000}).toMatchObject({paired:true,state:"funded",submissions:1});
    let unexpectedError:Promise<boolean>|undefined;
    if(queueNote){
      await taker.getByRole("button",{name:"Lock wallet",exact:true}).click();
      await expect(taker.getByLabel("Wallet password",{exact:true})).toBeVisible();
    }
    await unlockWallet(maker);
    if(makerRole==="buyer"){
      await navigate(maker,"Home");
    }else{
      await openSavedTrade(maker,id);
      expect(details(await f.trade(id)).pairingConsent).toBeUndefined();
      expect(f.calls.submitArk).toBe(submits);
      if(mode==="shortfall"){
        const receive=maker.getByRole("button",{name:"Receive 25,000 sats",exact:true});
        await expect(receive).toBeEnabled({timeout:30000});
        await receive.click();
        const code=maker.getByRole("dialog",{name:"Receive Bitcoin"}).locator("[data-receive-code]");
        await expect(code).toBeVisible();
        const request=(await code.textContent())!;
        expect(new URL(request).searchParams.get("amount")).toBe("0.00025000");
        const script=ArkAddress.decode(receiveArkAddress(request)).pkScript;
        await f.fundVirtual(script,25000,1200);
        await expect(maker.getByRole("dialog",{name:"Secure trade?"})).toBeVisible({timeout:30000});
        expect(f.calls.submitArk).toBe(submits);
        expect(details(await f.trade(id)).pairingConsent).toBeUndefined();
      }else await maker.getByRole("button",{name:"Lock 100,000 sats",exact:true}).click();
      const secure=maker.getByRole("dialog",{name:"Secure trade?",exact:true});
      await expect(secure).toContainText("existing 5,000-sat deposit");
      await expect(secure).toContainText("100,000 sats from your wallet");
      if(interrupted){
        // Interrupt the coordinator at the provider boundary. No wallet
        // dispatch should be needed after the signed command commits.
        const phase=mode==="offline-before-submit"?"submit":"finalize";
        const blocked=f.interruptNextArkRequest(phase);
        await secure.getByRole("button",{name:"Confirm and secure trade",exact:true}).click();
        try{
          await test.step(`Reach the approved Ark ${phase}`,()=>blocked,{timeout:15000});
        }catch(cause){
          // Inspect only after failure. Polling the trade during admission
          // changes the race this interruption is meant to exercise.
          const sent=f.serviceCalls.some(c=>c.operation==="command"&&c.trade===id&&c.action==="pair_bond");
          const admitted=sent&&await test.step("Check pairing admission",async()=>!!details(await f.trade(id)).pairingConsent,
            {timeout:2000}).catch(()=>undefined);
          const last=!sent?"no signed pairing received":admitted===undefined?"admission unavailable":
            !admitted?"pairing received but not committed":f.calls.submitArk===submits?"committed before Ark submit":"Ark submit received";
          throw new Error(`Ark ${phase} did not arrive. Last observation — ${last}.`,{cause});
        }
        await makerContext.close();
        const admitted=details(await f.trade(id));
        expect(admitted.outcome).toBe("pairing");
        expect(admitted.pairingConsent).toBeDefined();
        expect(admitted.released).toBeDefined();
        await f.pauseService();
        const finalizedBeforeRestart=f.calls.finalizeArk;
        let laterCompletions=0;
        const stopCounting=f.serviceHook(async(request,phase)=>{
          if(phase==="request"&&request.operation==="command"&&f.calls.finalizeArk>finalizedBeforeRestart){
            const {command}=JSON.parse(request.payload);
            if(command.trade_id===id&&command.action==="complete")laterCompletions++;
          }
        });
        if(mode==="offline-before-finalize")f.loseArkFinalizeReply();
        await f.resumeService();
        await expectFunded();
        stopCounting();
        // The fixture indexes the exact output even when the final reply is lost.
        expect(laterCompletions).toBe(0);
        expect(f.calls.finalizeArk).toBe(finalizedBeforeRestart+1);
        expect(f.calls.submitArk).toBe(submits+1);
        const secured=details(await f.trade(id));
        expect(secured.locks.map(lock=>lock.value)).toEqual([105000,5000]);
        expect(secured.locks[0].txid).toBe(JSON.parse(admitted.pairingConsent!.command.payload).operation);
        expect(secured.earlyCancellation).toBeUndefined();
        await expect(taker.getByRole("button",{name:/^I've sent /})).toBeEnabled({timeout:30000});
        await expect(taker.getByRole("button",{name:"Recover locked funds",exact:true})).toHaveCount(0);
        await expect(taker.locator("[data-wallet-balance]")).toContainText("295,000");
        return;
      }
      const takeCheckError=maker.getByText("Financial trade changed the observed take output.",{exact:true});
      unexpectedError=mode==="pair"
        ? takeCheckError.waitFor({state:"visible",timeout:30000}).then(()=>true,()=>false)
        : undefined;
      let lost=false;
      const stop=mode==="lost-pairing-reply"?f.serviceHook(async(request,phase)=>{
        if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command?.action==="pair_bond"){
          lost=true;
          return false;
        }
      }):undefined;
      await secure.getByRole("button",{name:"Confirm and secure trade",exact:true}).click();
      if(stop){
        await expect.poll(()=>lost,{timeout:30000,message:"Intercept the signed pairing reply before reload"}).toBe(true);
        await maker.reload();
        stop();
        await unlockWallet(maker);
        await navigate(maker,"Home");
      }
    }
    const ready=expectFunded();
    if(unexpectedError)await Promise.race([ready,unexpectedError.then(visible=>expect(visible).toBe(false))]);
    await ready;
    if(makerRole==="buyer"){
      expect(f.serviceCalls.filter(call=>call.trade===id&&call.action==="chat")).toHaveLength(0);
      await taker.reload();
      await unlockWallet(taker);
      await expect.poll(()=>f.serviceCalls.filter(call=>call.trade===id&&call.action==="chat"&&call.operation==="command").length,{timeout:30000}).toBe(1);
      await openSavedTrade(taker,id);
      await expect(chat.getByText(note,{exact:true})).toBeVisible();
      await expect(composer).toBeEnabled({timeout:30000});
      await composer.fill("I’m here.");
      await expect(send).toBeEnabled();
    }
    expect((await f.trade(id)).fiat_minor).toBe(matched.fiat_minor);
    if(mode==="lost-pairing-reply"){
      // The seller reloaded. Its cached trade can appear before the private
      // account refresh that authorizes displaying checked escrow outputs.
      await expect(maker.locator("[data-application]")).toHaveAttribute("data-owned-trades-ready","true",{timeout:30000});
      await openSavedTrade(maker,id);
      await expect(room).toHaveAttribute("data-trade-state","funded");
      await expect(maker.locator("#trade-next-action")).toHaveText("Waiting for the buyer to report payment.");
      await expect(room.getByRole("button",{name:/^Lock |^Release Bitcoin$/})).toHaveCount(0);
      await expect(taker.getByRole("button",{name:/^I've sent /})).toBeEnabled({timeout:30000});
      await expect(maker.locator("[data-wallet-balance]")).toContainText("195,000",{timeout:30000});
      await expect(taker.locator("[data-wallet-balance]")).toContainText("295,000");
      await expect(maker.getByRole("region",{name:"Chat",exact:true}).getByRole("textbox",{name:"Message",exact:true})).toBeEnabled({timeout:30000});
      await maker.getByRole("button",{name:"View escrow details"}).click();
      const escrow=maker.getByRole("dialog",{name:"Trade escrow"});
      await expect(escrow.getByText(/Your wallet checked both Ark outputs/)).toBeVisible();
      await escrow.getByText("Ark outputs",{exact:true}).click();
      const {locks,escrowExpiresAt}=details(await f.trade(id));
      expect(escrowExpiresAt).toBeGreaterThan(0);
      await expect(escrow.getByText("Earliest output expiry").locator("..").locator("time"))
        .toHaveAttribute("datetime",new Date(escrowExpiresAt!*1000).toISOString());
      await expect(escrow.getByText("Escrow renewed")).toHaveCount(0);
      for(const lock of locks){
        const owner=lock.role==="maker_bond"?"Seller":"Buyer";
        await expect(escrow.getByRole("button",{name:`Copy ${owner} outpoint ${lock.txid}:${lock.vout}`,exact:true})).toBeVisible();
      }
      await maker.keyboard.press("Escape");
      expect(f.calls.finalizeArk).toBe(submits+1);
    }
    if(optIn){
      const manual=details(await f.trade(id));
      expect(manual.offlinePairing?.operation).toBeUndefined();
      expect(manual.locks.map(l=>l.value).sort((a,b)=>a-b)).toEqual([5000,105000]);
    }
    expect(f.calls.submitArk).toBe(submits+1);
  }finally{
    funding?.release();
    resumeMatch();
    await makerContext.close();
    await takerContext.close();
    await f.close();
  }
});
