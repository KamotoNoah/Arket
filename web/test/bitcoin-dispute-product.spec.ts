import {loginFixtureAdmin} from "./amber-fixture";
import {contributionRoles} from "../src/trade/terms";
import "fake-indexeddb/auto";
import {test,expect,type Locator,type Page} from "@playwright/test";
import {OnchainWallet,SingleKey,Transaction,getNetwork} from "@arkade-os/sdk";
import {bitcoinCoreFixture} from "./bitcoin-core-fixture";
import {bitcoinDisputeFixture} from "./bitcoin-dispute-fixture";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {decodeRecovery,RECOVERY_TAG,RecoveryReplicas,validateReplicas} from "../src/wallet/recovery";
import {queueRecovery,localRecovery} from "../src/wallet/recovery-store";
import {checkpointTrade, details, rulingUsesBitcoin} from "../src/trade/model";
import {arkOnly} from "../src/wallet/ark";
import {hex} from "../src/protocol";
import {FinancialJournal} from "../src/wallet/financial";
import {prepareBuyerApproval} from "../src/wallet/trade";
import {startExitVerifier,restoreWallet,configureRecovery,unlockWallet} from "./helpers";
import {openSavedTrade} from "../../scripts/live-browser";
import {uiCapture} from "./ui-review";

import {observeWallet,walletState} from "../../scripts/live-lightning";

test.beforeAll(startExitVerifier);
const bytes=(value:string)=>Uint8Array.from(Buffer.from(value,"hex"));

async function expectNoPayoutFiles(region:Locator){
 await expect(region).toBeVisible();
 await expect(region.locator('input[type="file"], a[download]')).toHaveCount(0);
 await expect(region).not.toContainText(/\b(?:packages?|files?|save a copy|download signed payment)\b/i);
}

async function totalNetworkFees(dialog:Locator){
 const amount=dialog.getByText("Total network fees",{exact:true}).locator("..").locator("dd");
 await expect(amount).toBeVisible();
 await expect(amount).toHaveText(/^[\d,]+\s+sats$/);
 return Number.parseInt((await amount.innerText()).replaceAll(",",""),10);
}

const cases=[
 {executor:"buyer",fundAtReview:false},
 {executor:"seller",fundAtReview:false},
 {executor:"seller",fundAtReview:true},
] as const;
for(const {executor,fundAtReview} of cases)test(`isolated browser-to-Go unilateral exit ${executor}: ${fundAtReview?"one deposit funds the payout and all ancestor fees":"exact fees, ancestors, lost replies and fresh restore"}`,async({browser})=>{
 test.setTimeout(360000);
 const capturePath=`bitcoin-dispute-product/${fundAtReview?"seller-funding":executor}`;
 const node=await bitcoinCoreFixture();test.skip(!node,"Pinned isolated Core is not configured.");if(!node)return;
 const relays=await Promise.all([relayFixture(),relayFixture(),relayFixture()]),routes=validateReplicas(relays.map(relay=>relay.url)),operator=SingleKey.fromRandomBytes();
 const known=new Map<string,Transaction>(),broadcasts:string[][]=[];let feeRate=1;
 let unknownChange:string|undefined;
 const read=async(id:string)=>{try{return await node.rpc("getrawtransaction",id,true);}catch(error){if(/No such mempool/.test(String(error)))return;throw error;}};
 const block=async(hash:string)=>{const b=await node.rpc("getblockheader",hash);return {id:hash,height:b.height,previousblockhash:b.previousblockhash,mediantime:b.mediantime,timestamp:b.time};};
 const status=async(id:string)=>{const tx=await read(id);if(!tx)return;return tx.confirmations?{confirmed:true,block_hash:tx.blockhash,block_height:(await block(tx.blockhash)).height,block_time:(await block(tx.blockhash)).timestamp}:{confirmed:false};};
 const network=await boardingFixture({operator,bitcoinDisputes:true,recoveryRelays:relays.map(relay=>relay.url),bitcoinHandler:async(request,response)=>{
  const url=new URL(request.url!,"http://fixture.invalid"),path=url.pathname;
  const json=(value:unknown)=>{response.setHeader("Content-Type","application/json");response.end(JSON.stringify(value));return true;};
  if(path==="/api/fee-estimates")return json({"1":feeRate});
  if(path==="/api/blocks/tip/hash"){response.end((await node.rpc("getblockchaininfo")).bestblockhash);return true;}
  if(path.startsWith("/api/block-height/")){response.end(await node.rpc("getblockhash",Number(path.split("/").at(-1))));return true;}
  if(path==="/api/blocks")return json([await block((await node.rpc("getblockchaininfo")).bestblockhash)]);
  if(path.startsWith("/api/block/"))return json(await block(path.split("/").at(-1)!));
  if(request.method==="POST"){
   const data:Buffer[]=[];for await(const chunk of request)data.push(chunk);const body=Buffer.concat(data).toString(),raws=path.endsWith("/package")?JSON.parse(body):[body];
   const result=raws.length===2?await node.rpc("submitpackage",raws):await node.rpc("sendrawtransaction",raws[0]);
   if(raws.length===2&&result.package_msg!=="success")throw new Error("Core rejected the exact fixture package");
   for(const raw of raws){const tx=Transaction.fromRaw(bytes(raw));known.set(tx.id,tx);}broadcasts.push(raws);
   return raws.length===2?json(result):(response.end(Transaction.fromRaw(bytes(raws[0])).id),true);
  }
  const address=/^\/api\/address\/([^/]+)\/utxo$/.exec(path);
  if(address){
   const script=new Transaction();script.addOutputAddress(address[1],1n,getNetwork("mutinynet"));const pk=hex(script.getOutput(0).script!),coins=[];
   for(const [id,tx]of known)for(let i=0;i<tx.outputsLength;i++)if(hex(tx.getOutput(i).script!)===pk){const output=await node.rpc("gettxout",id,i,true);if(output)coins.push({txid:id,vout:i,value:Number(tx.getOutput(i).amount!),status:await status(id)});}
   return json(coins);
  }
  if(path.endsWith("/txs"))return json([]);
  const tx=/^\/api\/tx\/([a-f0-9]{64})(\/hex|\/status|\/outspends)?$/.exec(path);
  if(tx){
   const value=await read(tx[1]);if(!value){response.statusCode=404;response.end("not found");return true;}
   if(tx[2]==="/hex"){response.end(value.hex);return true;}
   if(tx[2]==="/outspends"){
    const spends=[];for(let i=0;i<value.vout.length;i++){
     if(tx[1]===unknownChange&&i===0){spends.push({spent:true});continue;}
     if(await node.rpc("gettxout",tx[1],i,true)){spends.push({spent:false});continue;}
     let spender:string|undefined;
     for(const [id,candidate]of known)if(Array.from({length:candidate.inputsLength},(_,j)=>candidate.getInput(j)).some(input=>hex(input.txid!)===tx[1]&&input.index===i)&&await read(id)){spender=id;break;}
     if(!spender)throw new Error("Unknown spent fixture input");spends.push({spent:true,txid:spender,status:await status(spender)});
    }return json(spends);
   }
   return json(tx[2]==="/status"?await status(tx[1]):{txid:tx[1],status:await status(tx[1])});
  }
  return false;
 }});
 let context=await browser.newContext({viewport:{width:executor==="buyer"?1440:390,height:executor==="buyer"?900:844},reducedMotion:"reduce"}),page=await context.newPage();
 let f:Awaited<ReturnType<typeof bitcoinDisputeFixture>>|undefined;
 const fund=async(outputs:{script:Uint8Array;amount:bigint}[],confirm=true)=>{
  const [coin]=await node.rpc("listunspent",101),tx=new Transaction({version:3});tx.addInput({txid:coin.txid,index:coin.vout});for(const output of outputs)tx.addOutput(output);
  const funded=await node.rpc("fundrawtransaction",tx.hex,{fee_rate:1,changePosition:outputs.length}),signed=await node.rpc("signrawtransactionwithwallet",funded.hex);
  expect(signed.complete).toBe(true);await node.rpc("sendrawtransaction",signed.hex);
  if(confirm)await node.rpc("generatetoaddress",1,node.miner);
  const result=Transaction.fromRaw(bytes(signed.hex));known.set(result.id,result);return result;
 };
 const open=async(current:Page,phrase:string)=>{
  await current.goto(network.url);await restoreWallet(current,phrase);
  // The optional third address comes from the coordinator's defaults.
  await expect.poll(async()=>(await walletState(current))?.relays,{timeout:30000}).toEqual(routes);
  await configureRecovery(current,relays.map(relay=>relay.url));await openSavedTrade(current,f!.trade.id);
 };
 try{
  const config=await network.configuration();
  f=await bitcoinDisputeFixture(executor,executor,executor==="seller"?contributionRoles.map(role=>({role,buyerBps:0,sellerBps:10000,arbiterBps:0})):undefined,0,network.arbiterKey.slice(),100000,false,
   {operator:network.info.signerPubkey.slice(2),operatorIdentity:operator,feeAddress:config.feeAddress,checkpointScript:network.info.checkpointTapscript},async outputs=>{
    // The shared fixture also constructs an unused example payment. Keep
    // its 10,000-sat fee coin off regtest so this wallet starts empty.
    if(fundAtReview&&outputs.length===1&&outputs[0].amount===10000n){
     const sample=new Transaction();sample.addInput({txid:"02".repeat(32),index:0});sample.addOutput(outputs[0]);return sample;
    }
    return fund(outputs);
   });
  // The funded fixture supplies original escrows/ruling only. The browser
  // prepares/signs its own payout and fee child through the real worker/Go path.
  delete f.data.rulingConsents;delete f.data.rulingSelection;delete f.data.executor;
  f.trade.details=JSON.stringify(f.data);await network.installTrade(f.trade);
  const keys=f[executor],member=f[`${executor}Member`],wallet=await OnchainWallet.create(keys.bitcoin,"mutinynet",arkOnly);
  for(const material of f.value.materials)material.holder=material.escrow.keys[executor];
  if(!fundAtReview)await fund(Array.from({length:4},()=>({script:wallet.onchainP2TR.script!,amount:15000n})));
  await queueRecovery(keys.accountID,keys.recovery,`trade:${f.trade.id}`,{kind:"trade",member});
  await queueRecovery(keys.accountID,keys.recovery,`trade-context:${f.trade.id}`,{kind:"trade-context",trade:checkpointTrade(f.trade)});
  for(const material of f.value.materials){
   network.indexExitGraph(material);
   // The live peer normally has only its own archive. The public SDK indexer
   // must supply the other peer's exact graphs through the normal collector.
   if(executor==="buyer"&&material.escrow.owner!==executor)continue;
   await queueRecovery(keys.accountID,keys.recovery,`exit:${material.outpoint}`,material);
  }
  if(executor==="buyer"){
   // Real payment readiness already saved the buyer's non-executable release
   // shares. Preserve them during Bitcoin approval, execution and fresh restore.
   const snapshot={...f.trade,state:"funded" as const,details:JSON.stringify({...f.data,outcome:undefined,ruling:undefined,rulingConsents:undefined})};
   await prepareBuyerApproval(f.wallet,keys,member,snapshot,new FinancialJournal(keys.accountID,keys.recovery),
     {observe:async()=>undefined,destination:async()=>wallet.address,current:()=>{}});
  }
  const replicas=new RecoveryReplicas(routes,keys.recovery);
  try{for(const saved of await localRecovery(keys.accountID))await replicas.checkpoint(saved.event,saved.parts);}
  finally{replicas.close();}
  const routePublic=async()=>{await observeWallet(context);await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
   const result=await route.fetch({url:route.request().url().replace("https://mempool.mutinynet.arkade.sh/api",network.bitcoinURL)});await route.fulfill({response:result});
  });};
  await routePublic();
  await open(page,f.phrases[executor]);
  await expect(page.getByRole("button",{name:"Review unilateral exit",exact:true})).toHaveCount(0);
  const admin=await browser.newPage();
  try{
   await admin.goto(network.adminURL);
   // The administration bundle loads separately from the trader's wallet.
   await expect(admin.getByRole("button",{name:"Sign in with Amber",exact:true})).toBeVisible({timeout:30000});
   await loginFixtureAdmin(admin,network.arbiterKey);
   await admin.getByLabel("Trade ID",{exact:true}).fill(f.trade.id);
   await admin.getByRole("button",{name:"Review submissions",exact:true}).click();
   const openExit=admin.getByRole("button",{name:"Open unilateral exit",exact:true});
   await expect(openExit).toBeEnabled({timeout:30000});
   const response=admin.waitForResponse(r=>r.url().endsWith("/open-bitcoin"));
   await openExit.click();
   const opened=await response;expect(opened.ok(),opened.ok()?"":await opened.text()).toBe(true);
   await expect.poll(async()=>details(await network.trade(f!.trade.id)).bitcoinRecoveryRuling,{timeout:30000}).toBe(f.data.ruling!.command.command_id);
   await expect(openExit).toHaveCount(0);
   await expectNoPayoutFiles(admin.getByRole("region",{name:"Dispute submissions",exact:true}));
  }finally{await admin.close();}
  await page.getByRole("button",{name:"Review unilateral exit",exact:true}).click({timeout:30000});
  // Interrupt only the first fee plan, after selection. Other backup writes
  // (in particular the trade context) can still finish during the outage.
  const backup=relays[2],entity=`bitcoin-preparation:${f.trade.id}`;
  let releaseBackup!:()=>void;
  const backupGate=new Promise<void>(resolve=>{releaseBackup=resolve;});
  let preparation="",feeChild="";
  backup.beforeMessage=async ([kind,value])=>{
   if(kind!=="EVENT")return;
   const event=value as import("nostr-tools/pure").Event;
   if(!event.tags.some(([tag,name])=>tag==="d"&&name===RECOVERY_TAG))return;
   const record=decodeRecovery(keys.recovery,event,[...backup.records.values()]);
   if(record.entity!==entity)return;
   if(!preparation){
    preparation=event.id;
    feeChild=(record.payload.preparation as {child:string}).child;
   }
   if(fundAtReview){await backupGate;backup.beforeMessage=undefined;return;}
   if(executor==="buyer"){
    // Store once but lose the acknowledgement. A retry can succeed normally.
    backup.publish(event);backup.beforeMessage=undefined;
   }
   // The mobile seller's backup stays unavailable through automatic retries.
   return false;
  };
  const choose=page.getByRole("button",{name:"Choose unilateral exit and review fees",exact:true});
  await expect(choose).toBeEnabled({timeout:30000});
  // One checkpoint per pairing input, then the pairing transaction and the payout.
  const ancestors=executor==="seller"?3:2;
  const plan=`${ancestors+1} steps to payout`;
  const wait="Once both escrow outputs confirm, the required wait is about 35 minutes.";
  await expect(page.getByText(wait,{exact:false})).toBeVisible();
  await expectNoPayoutFiles(page.getByRole("region",{name:"Dispute",exact:true}));
  if(fundAtReview)await page.evaluate(()=>{
   Object.defineProperty(navigator,"canShare",{value:()=>true});
   Object.defineProperty(navigator,"share",{value:async(data:ShareData)=>{document.body.dataset.sharedAddress=data.text;}});
  });
  await choose.click();
  const review=page.getByRole("dialog",{name:"Review unilateral exit",exact:true});
  let deposit:{txid:string;vout:number;amount:bigint;total:number}|undefined;
  if(fundAtReview){
   const funding=page.getByRole("dialog",{name:"Fund unilateral exit",exact:true});
   const check=funding.getByRole("button",{name:"Check funding",exact:true});
   const copy=funding.getByRole("button",{name:"Copy address",exact:true});
   const qr=funding.getByRole("img",{name:"Receive address QR code",exact:true});
   const quote=/Send at least\s+([\d,]+)\s+sats/;
   const expectNoApproval=async()=>{
    await expect(review).toBeHidden();
    await expect(page.getByRole("button",{name:"Approve and send to coordinator",exact:true})).toHaveCount(0);
    const selected=await network.trade(f!.trade.id);
    expect(selected.state).toBe("disputed");expect(rulingUsesBitcoin(selected)).toBe(true);
    expect(details(selected).bitcoin).toBeUndefined();
    expect(network.serviceCalls.filter(call=>call.action==="bitcoin"||call.action==="handoff_bitcoin")).toHaveLength(0);
    expect(broadcasts).toHaveLength(0);
   };
   await expect(funding).toContainText(quote,{timeout:60000});
   await expect(funding).toContainText(plan);
   await expectNoPayoutFiles(funding);
   await expect(funding.locator("[data-receive-code]")).toHaveText(wallet.address);
   await expect(qr).toBeVisible();
   await expect(funding.getByText("Share address",{exact:true})).toHaveCount(0);
   const share=funding.getByRole("button",{name:"Share address",exact:true});
   await expect(share.locator("svg.payment-qr")).toBeVisible();
   await share.click();
   await expect(page.locator("body")).toHaveAttribute("data-shared-address",wallet.address);
   await expect(copy).toBeEnabled();
   await expect(check).toBeEnabled();
   await expectNoApproval();
   const total=await totalNetworkFees(funding);
   const amount=BigInt((await funding.textContent())!.match(quote)![1].replaceAll(",",""));
   // The empty wallet needs the full quoted fee plus a single change output.
   expect(total).toBeGreaterThan(0);
   expect(amount).toBe(BigInt(total)+546n);
   await uiCapture(page,capturePath,"fund-exit",true);
   // Exercise copy without touching the system clipboard.
   await page.evaluate(()=>Object.defineProperty(navigator,"clipboard",{configurable:true,value:{
    writeText:async(text:string)=>{document.body.dataset.copiedAddress=text;},
   }}));
   await copy.click();
   await expect(page.locator("body")).toHaveAttribute("data-copied-address",wallet.address);
   await check.click();
   await expect(funding).toContainText("No new payment found yet",{timeout:30000});
   await expect(check).toBeEnabled();
   expect(await totalNetworkFees(funding)).toBe(total);
   await expectNoApproval();

   const payment=await fund([{script:wallet.onchainP2TR.script!,amount}],false);
   const vout=Array.from({length:payment.outputsLength},(_,i)=>i).find(i=>hex(payment.getOutput(i).script!)===hex(wallet.onchainP2TR.script!));
   expect(vout).toBeDefined();deposit={txid:payment.id,vout:vout!,amount,total};
   expect((await status(payment.id))?.confirmed).toBe(false);
   const expectPending=async()=>{
    await expect(funding).toContainText("Waiting for confirmation",{timeout:30000});
    expect(await totalNetworkFees(funding)).toBe(total);
    await expect(funding).not.toContainText(/Send at least/);
    await expect(funding).not.toContainText(wallet.address);
    await expect(copy).toBeHidden();await expect(qr).toBeHidden();await expect(share).toBeHidden();
    await expect(check).toBeEnabled();
    await expectNoApproval();
   };
   await check.click();await expectPending();
   await uiCapture(page,capturePath,"pending-exit",true);
   await funding.getByRole("button",{name:"Back",exact:true}).click();
   await page.getByRole("button",{name:"Resume fee review",exact:true}).click();
   await expectPending();
   await node.rpc("generatetoaddress",1,node.miner);
   expect((await status(payment.id))?.confirmed).toBe(true);
   await check.click();
   try{
    await expect.poll(()=>preparation,{timeout:60000}).toBeTruthy();
    const statusLine=funding.getByRole("status").filter({hasText:"Backing up your fee plan…"});
    await expect(statusLine).toBeVisible();
    await expect(statusLine.locator("svg")).toBeVisible();
    await expect(check).toBeHidden();
   }finally{releaseBackup();}
   await expect(review).toBeVisible({timeout:60000});
   await expect(funding).toBeHidden();
  }
  const failure=page.getByRole("alert").filter({hasText:/backup/i}).filter({hasText:"127.0.0.1"});
  await expect(review.or(failure)).toBeVisible({timeout:60000});
  expect(preparation).toBeTruthy();
  if(!fundAtReview&&(executor==="seller"||await failure.isVisible())){
   await expect(failure).toBeVisible();
   await expect(review).toBeHidden();
   const selected=await network.trade(f.trade.id);
   expect(selected.state).toBe("disputed");expect(rulingUsesBitcoin(selected)).toBe(true);
   expect(details(selected).bitcoin).toBeUndefined();expect(broadcasts).toHaveLength(0);
   if(executor==="seller")expect(backup.records.has(preparation)).toBe(false);
   backup.beforeMessage=undefined;
   await page.getByRole("button",{name:"Resume fee review",exact:true}).click();
  }
  await expect(review).toBeVisible({timeout:60000});
  expect(relays.every(relay=>relay.records.has(preparation))).toBe(true);
  expect(network.serviceCalls.filter(call=>call.action==="bitcoin"||call.action==="handoff_bitcoin")).toHaveLength(0);
  expect(new Set(network.serviceCalls.filter(call=>call.action==="accept_ruling").map(call=>call.command)).size).toBe(1);
  await expect(review).not.toContainText(/Bitcoin|package/i);
  await expect(review).toContainText(plan);
  await expect(review).toContainText(`The first ${ancestors} steps move escrow on-chain.`);
  await expect(review).toContainText(wait);
  const diagram=review.getByRole("figure",{name:"Signing overview"});
  await expect(diagram.locator(".signing-seals").getByRole("img",{name:"Platform",exact:true})).toBeVisible();
  await expect(diagram.getByRole("button",{name:/^Copy VTXO outpoint /})).toHaveCount(2);
  await expect(review.getByText("Escrow unrolling network fees",{exact:true})).toBeVisible();expect(broadcasts).toHaveLength(0);
  const reviewedTotal=await totalNetworkFees(review);
  if(deposit)expect(reviewedTotal).toBe(deposit.total);
  await uiCapture(page,capturePath,"exact-fee-review",true);
  const approval=review.getByRole("button",{name:"Approve and send to coordinator",exact:true});
  if(!fundAtReview){
   feeRate=2;await approval.click();await expect(review.getByText(/Network fees changed/)).toBeVisible();expect(broadcasts).toHaveLength(0);feeRate=1;
   relays[1].rejectWrites=true;await approval.click();await expect(review.getByRole("alert")).toContainText(/backup/i,{timeout:60000});
   expect(details(await network.trade(f.trade.id)).bitcoin).toBeUndefined();expect(broadcasts).toHaveLength(0);relays[1].rejectWrites=false;
  }
  if(executor==="seller"&&!fundAtReview){
   const stop=network.serviceHook(async(request,phase)=>{if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="bitcoin")return false;});
   await approval.click();await expect.poll(async()=>!!details(await network.trade(f!.trade.id)).bitcoin,{timeout:30000}).toBe(true);
   await context.close();stop();context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:"reduce"});page=await context.newPage();await routePublic();await open(page,f.phrases[executor]);
   await page.getByRole("button",{name:"Review unilateral exit",exact:true}).click();
   await page.getByRole("button",{name:"Resume fee review",exact:true}).click();
   const restored=page.getByRole("dialog",{name:"Review unilateral exit",exact:true});
   await expect(restored).toBeVisible({timeout:30000});
   expect(await totalNetworkFees(restored)).toBe(reviewedTotal);
   await restored.getByRole("button",{name:"Approve and send to coordinator",exact:true}).click({timeout:30000});
  }else await approval.click();
  await expect(page.getByText("The coordinator has your approved payout. You can close Arket.",{exact:true})).toBeVisible({timeout:40000});
  await expectNoPayoutFiles(page.getByRole("region",{name:"Dispute",exact:true}));
  const accepted=details(await network.trade(f.trade.id)).bitcoin!;
  expect(accepted.handoff).toBeTruthy();
  expect(accepted.ancestors?.children).toHaveLength(ancestors);
  expect(accepted.feeSats+accepted.ancestors!.feeSats).toBe(reviewedTotal);
  expect(accepted.child===feeChild).toBe(true);
  await expect(page.getByText(`Step 1 of ${ancestors+1} · Moving escrow on-chain`,{exact:true})).toBeVisible({timeout:30000});
  await page.getByText(`What are the ${ancestors+1} steps?`,{exact:true}).click();
  await expect(page.getByText(/Each step can include a separate transaction to pay its network fee/)).toBeVisible();
  await uiCapture(page,capturePath,"handoff",true);
  let mined=0;
  if(deposit){
   // Report an unidentified spend of the first fee payment's change. Keep the
   // real regtest coin intact so we can resume once the indexer corrects it.
   unknownChange=Transaction.fromRaw(bytes(broadcasts[0][1])).id;
   await node.rpc("generatetoaddress",1,node.miner);mined=1;
   const paused=async()=>{
    const dispute=page.getByRole("region",{name:"Dispute",exact:true});
    await expect(dispute.getByText(`Step 2 of ${ancestors+1} · Exit paused`,{exact:true})).toBeVisible({timeout:30000});
    await expect(dispute).toContainText("Don’t send more money.");
    await expect(dispute.getByRole("link",{name:"View original transaction"})).toHaveAttribute("href",new RegExp("/tx/"+unknownChange+"$"));
    await expect(dispute.getByRole("button",{name:/Review unilateral exit|Resume fee review|Resume sending payout/})).toHaveCount(0);
    expect(broadcasts).toHaveLength(1);
   };
   await paused();
   await page.reload();await unlockWallet(page);await openSavedTrade(page,f.trade.id);
   await paused();
  }
  await context.close();
  unknownChange=undefined;
  // The coordinator alone is live. Mine each prerequisite, then move the
  // median time past forward so Core can admit the original CSV spends.
  let time=(await node.rpc("getblockchaininfo")).mediantime;
  await expect.poll(async()=>{
   if(broadcasts.length>mined){await node.rpc("generatetoaddress",1,node.miner);mined=broadcasts.length;}
   if(mined===ancestors){for(let i=0;i<12;i++){time+=512;await node.rpc("setmocktime",time+7200);await node.rpc("generatetoaddress",1,node.miner);}mined=ancestors+0.5;}
   return (await network.trade(f!.trade.id)).state;
  },{timeout:150000,intervals:[1000]}).toBe("resolved");
  const completed=details(await network.trade(f.trade.id)).bitcoin!;
  expect(completed.handoff).toBe(accepted.handoff);expect(completed.observed).toHaveLength(2);
  for(const tx of completed.observed!)expect((await status(tx.txid))?.confirmed).toBe(true);
  expect(broadcasts).toHaveLength(ancestors+1);
  if(deposit){
   // Each fee child must spend the previous confirmed change. The last
   // output goes back to the wallet with exactly the quoted fees deducted.
   let source={txid:deposit.txid,vout:deposit.vout},height=0;
   for(const group of broadcasts){
    expect(group).toHaveLength(2);
    const child=Transaction.fromRaw(bytes(group[1])),receipt=await status(child.id);
    expect(receipt?.confirmed).toBe(true);
    expect(receipt?.block_height).toBeGreaterThan(height);height=receipt!.block_height;
    expect(child.inputsLength).toBe(2);
    const sponsor=child.getInput(1);
    expect({txid:hex(sponsor.txid!),vout:sponsor.index}).toEqual(source);
    expect(await node.rpc("gettxout",source.txid,source.vout,true)).toBe("");
    expect(child.outputsLength).toBe(1);
    expect(hex(child.getOutput(0).script!)).toBe(hex(wallet.onchainP2TR.script!));
    source={txid:child.id,vout:0};
   }
   const payoutChild=Transaction.fromRaw(bytes(accepted.child));
   expect(source.txid).toBe(payoutChild.id);
   expect(deposit.amount-payoutChild.getOutput(0).amount!).toBe(BigInt(reviewedTotal));
   const change=await node.rpc("gettxout",source.txid,source.vout,true);
   expect(change.confirmations).toBeGreaterThan(0);
  }
  expect(network.calls.submitArk).toBe(0);expect(network.calls.finalizeArk).toBe(0);
  // A fresh wallet should be able to locate its confirmed award from its
  // own encrypted records, including an index past a typical wallet scan.
  context=await browser.newContext();page=await context.newPage();await routePublic();
  await page.goto(network.url);await restoreWallet(page,f.phrases[executor]);
  await configureRecovery(page,relays.map(relay=>relay.url));
  await openSavedTrade(page,f.trade.id,true);
  const receipt=page.locator(".receipt").filter({hasText:"Unilateral exit complete."});
  await receipt.getByText("How to access these funds",{exact:true}).click({timeout:30000});
  await expect(receipt.getByText(`m/86'/1'/0'/0/${executor==="buyer"?37:0}`,{exact:true})).toBeVisible();
 }finally{await context.close();await network.close();for(const relay of relays)await relay.close();f?.close();await node.close();}
});
