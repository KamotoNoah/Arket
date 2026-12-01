import {expect,test} from "@playwright/test";
import {cp,mkdtemp,readdir,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ArkAddress,SingleKey} from "@arkade-os/sdk";
import {buildArkadeVhtlcRef,type StoredSwap} from "@satora/swap";
import {boardingFixture} from "./boarding-fixture";
import {createWallet,navigate,unlockWallet} from "./helpers";
import {fixtureInvoice} from "./lightning-fixture";
import {lightningInvoice} from "../src/wallet/invoice";
import {hex,unhex} from "../src/protocol";

for(const scenario of ["delivery","local abort","interrupted abort save","lost submit"] as const)
test(`Satora wallet payout preserves exact evidence after ${scenario}`,async({browser})=>{
  test.skip(process.env.VITE_ARKET_LIGHTNING_PROVIDER==="registry","requires the Satora build");
  test.setTimeout(120000);
  type Inbound=Extract<StoredSwap["response"],{direction:"lightning_to_arkade"}>;
  type Outbound=Extract<StoredSwap["response"],{direction:"arkade_to_lightning"}>;
  const swaps=new Map<string,Inbound|Outbound>();
  const scripts=new Set<string>(),fee=104;
  const testClock=scenario==="local abort"||scenario==="interrupted abort save";
  const webRoot=testClock?await mkdtemp(join(tmpdir(),"satora-abort-web-")):undefined;
  if(webRoot){
    await cp(new URL("../dist/",import.meta.url),webRoot,{recursive:true});
    // Expire the invoice as the durable submit marker is written and before
    // the SDK invokes its final approval check. Only the worker clock changes.
    const clock=`{
      const now=Date.now, put=IDBObjectStore.prototype.put;
      let expired=false;
      Date.now=()=>now()+(expired?3600000:0);
      IDBObjectStore.prototype.put=function(...args){
        const entity=args[0]?.entity;
        if(entity?.startsWith("satora-wallet:")){
          if(entity.endsWith(":funding-submit-attempted"))
            expired=true;
          if(entity.endsWith(":funding-aborted")){
            expired=false;
            if(${scenario==="interrupted abort save"})throw new Error("fixture could not persist abort");
          }
        }
        return put.apply(this,args);
      };
    }\n`;
    const assets=join(webRoot,"assets");
    for(const name of await readdir(assets)){
      if(!/^worker-[^/]+\.js$/.test(name))continue;
      const file=join(assets,name);
      await writeFile(file,clock+await readFile(file,"utf8"));
      await Promise.all(["br","gz"].map(encoding=>rm(`${file}.${encoding}`,{force:true})));
    }
  }
  const f=await boardingFixture({webRoot,verifyArkScripts:true,signedSwapCheckpoint:script=>scripts.has(script)});
  const context=await browser.newContext({viewport:{width:390,height:844}});
  try{
    const provider=hex(await SingleKey.fromRandomBytes().xOnlyPublicKey());
    const signer=f.info.signerPubkey;
    await context.route(/\/ark\/(swap\/|quote\/lightning-send)/,async route=>{
      const url=new URL(route.request().url()),path=url.pathname.replace(/^\/ark/,"");
      const body=route.request().method()==="POST"?route.request().postDataJSON():undefined;
      const fulfill=(json:unknown)=>route.fulfill({json});
      if(path==="/quote/lightning-send"){
        const invoice=lightningInvoice(url.searchParams.get("lightning_invoice")!);
        return fulfill({source_amount:String(invoice.amountSats+fee),target_amount_sats:invoice.amountSats,
          protocol_fee_sats:100,network_fee_sats:4,protocol_fee_rate:1,min_amount_sats:330,max_amount_sats:100000,exchange_rate:1});
      }
      const prior=swaps.get(path.split("/").at(-1)!);
      if(prior)return fulfill(prior);
      const inbound=path==="/swap/lightning/arkade";
      if(!inbound&&path!=="/swap/arkade/lightning")return route.fallback();
      const now=Math.floor(Date.now()/1000),refundAt=now+3600,expiry=now+600;
      const invoice:string=inbound?fixtureInvoice(body.hash_lock.slice(2),Number(body.source_amount_sats),now):body.lightning_invoice;
      const facts=lightningInvoice(invoice),hash="0x"+facts.paymentHash;
      const sender=inbound?provider:body.refund_pk,receiver=inbound?body.claim_pk:provider;
      const contract=buildArkadeVhtlcRef({senderPk:sender,receiverPk:receiver,serverPk:signer,hashLock:hash,address:"",
        refundLocktime:refundAt,unilateralClaimDelay:2048,unilateralRefundDelay:2048,
        unilateralRefundWithoutReceiverDelay:2048,expectedSats:inbound?facts.amountSats-fee:facts.amountSats+fee,arkadeHtlcScriptVersion:1});
      scripts.add(contract.script);
      const address=new ArkAddress(unhex(signer.slice(2)),unhex(contract.script.slice(4)),"tark").encode();
      const shared={id:crypto.randomUUID(),status:"pending",network:"mutinynet",hash_lock:hash,
        source_amount:String(inbound?facts.amountSats:facts.amountSats+fee),target_amount:String(inbound?facts.amountSats-fee:facts.amountSats),
        arkade_vhtlc_address:address,arkade_server_pk:signer,arkade_htlc_script_version:1,
        sender_pk:sender,receiver_pk:receiver,fee_sats:100,network_fee_sats:4,vhtlc_refund_locktime:refundAt,
        unilateral_claim_delay:2048,unilateral_refund_delay:2048,unilateral_refund_without_receiver_delay:2048};
      const swap=(inbound?{...shared,direction:"lightning_to_arkade",target_arkade_address:body.target_arkade_address,
        invoice_expires_at:expiry,bolt11_invoice:invoice}:{...shared,direction:"arkade_to_lightning",client_lightning_invoice:invoice}) as Inbound|Outbound;
      swaps.set(swap.id,swap);
      return fulfill(swap);
    });
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    await navigate(page,"Home");
    await page.getByRole("button",{name:"Receive",exact:true}).click();
    await page.getByRole("tab",{name:"Lightning",exact:true}).click();
    await page.getByLabel("Lightning amount in sats").fill("5000");
    await page.getByRole("button",{name:"Create Lightning invoice",exact:true}).click();
    await expect(page.getByRole("button",{name:"Copy invoice"})).toBeVisible();
    const inbound=[...swaps.values()].find(swap=>swap.direction==="lightning_to_arkade")!;
    inbound.status="serverfunded";
    await f.fundVirtual(ArkAddress.decode(inbound.arkade_vhtlc_address).pkScript,4896);
    await page.getByRole("button",{name:"Check Lightning payment",exact:true}).click();
    await expect(page.getByText("Your Lightning payment is ready to spend",{exact:true})).toBeVisible({timeout:20000});
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-wallet-balance]")).toContainText("4,896");
    await page.getByRole("button",{name:"Send",exact:true}).click();
    await page.getByLabel("Recipient",{exact:true}).fill(fixtureInvoice("ab".repeat(32),1200));
    await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
    if(scenario==="lost submit")f.loseArkSubmitReply();
    await page.getByRole("button",{name:"Pay 1304 sats",exact:true}).click();
    if(scenario!=="delivery"){
      const aborted=scenario==="local abort";
      const expected=aborted?"No funds were submitted for this invoice":"Waiting for Lightning payment confirmation";
      await expect(page.getByRole("region",{name:"Lightning payment",exact:true}).getByText(expected,{exact:true})).toBeVisible();
      const submits=scenario==="lost submit"?2:1;
      expect(f.calls.submitArk).toBe(submits);
      expect(f.calls.finalizeArk).toBe(1);
      await page.reload();await unlockWallet(page);await navigate(page,"Home");
      if(aborted)await expect(page.locator("[data-wallet-balance]")).toContainText("4,896");
      else await expect(page.getByText("4,896 sats reserved",{exact:true})).toBeVisible();
      await navigate(page,"Activity");
      await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
      const row=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning send · 1,200 sats"});
      await row.getByRole("button",{name:aborted?"View Lightning receipt":"View Lightning details",exact:true}).click();
      await expect(page.getByText(expected,{exact:true})).toBeVisible();
      expect(f.calls.submitArk).toBe(submits);
      expect(f.calls.finalizeArk).toBe(1);
      return;
    }
    const check=page.getByRole("button",{name:"Continue saved Lightning payment",exact:true});
    await expect(check).toBeVisible({timeout:20000});
    const outbound=[...swaps.values()].find(swap=>swap.direction==="arkade_to_lightning")!;
    const lock=f.coins.find(coin=>coin.script===hex(ArkAddress.decode(outbound.arkade_vhtlc_address).pkScript))!;
    expect(lock.amount).toBe("1304");
    expect(f.calls.finalizeArk).toBe(2);
    await page.reload();await unlockWallet(page);await navigate(page,"Activity");
    await page.getByRole("tab",{name:"Wallet payments",exact:true}).click();
    const row=page.locator("[data-wallet-activity-id]").filter({hasText:"Lightning send · 1,200 sats"});
    await row.getByRole("button",{name:"View Lightning details",exact:true}).click();
    // The fixture models the provider's independent spend after invoice delivery.
    outbound.status="serverredeemed";outbound.arkade_fund_txid=lock.outpoint.txid;
    outbound.arkade_claim_txid="ab".repeat(32);lock.isSpent=true;lock.arkTxid=outbound.arkade_claim_txid;
    await check.click();
    await expect(page.getByText("Lightning payment complete",{exact:true})).toBeVisible();
    expect(f.calls.submitArk).toBe(2);expect(f.calls.finalizeArk).toBe(2);
  }finally{await context.close();await f.close();if(webRoot)await rm(webRoot,{recursive:true,force:true});}
});

test("a Lightning invoice already started at the service is refused in plain words",async({browser})=>{
  test.skip(process.env.VITE_ARKET_LIGHTNING_PROVIDER==="registry","requires the Satora build");
  const f=await boardingFixture(),context=await browser.newContext({viewport:{width:390,height:844}});
  try{
    // The service keeps one swap per payment hash: a later attempt for the same
    // invoice, including one started from another device, is refused at creation.
    await context.route(/\/ark\/(swap\/|quote\/lightning-send)/,async route=>{
      const url=new URL(route.request().url()),path=url.pathname.replace(/^\/ark/,"");
      if(path==="/quote/lightning-send"){
        const invoice=lightningInvoice(url.searchParams.get("lightning_invoice")!);
        return route.fulfill({json:{source_amount:String(invoice.amountSats+2),target_amount_sats:invoice.amountSats,
          protocol_fee_sats:0,network_fee_sats:2,protocol_fee_rate:0,min_amount_sats:1000,max_amount_sats:1000000,exchange_rate:"1"}});
      }
      if(path==="/swap/arkade/lightning")return route.fulfill({status:409,json:{error:"a swap with this payment hash exists already"}});
      return route.fallback();
    });
    const page=await context.newPage();await page.goto(f.url);await createWallet(page);
    await navigate(page,"Home");await page.getByRole("button",{name:"Receive",exact:true}).click();
    const address=(await page.locator("[data-receive-code]").textContent())!;await page.keyboard.press("Escape");
    await f.fundVirtual(ArkAddress.decode(address).pkScript,30000);
    await expect(page.locator("[data-wallet-balance]")).toContainText("30,000");
    await page.getByRole("button",{name:"Send",exact:true}).click();
    await page.getByLabel("Recipient",{exact:true}).fill(fixtureInvoice("cd".repeat(32),1200));
    await page.getByRole("button",{name:"Review Lightning payment",exact:true}).click();
    const pay=page.getByRole("button",{name:"Pay 1202 sats",exact:true});
    await expect(pay).toBeEnabled();
    await pay.click();
    await expect(page.getByText("This invoice already has a payment started at the Lightning service, so this wallet cannot start another. Ask for a new invoice.",{exact:true})).toBeVisible();
    await expect(page.getByText("Arket could not complete this request.",{exact:true})).toHaveCount(0);
    // No funds moved: the refusal happened before any lockup was prepared.
    expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
    await expect(page.locator("[data-wallet-balance]")).toContainText("30,000");
  }finally{await context.close();await f.close();}
});
