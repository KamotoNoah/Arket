import {financialPSBT} from "../web/src/wallet/psbt";
import {contributionRoles} from "../web/src/trade/terms";
import {CoordinatorChannel,fetchServiceConnection} from "../web/src/service";
import {confirmOffer,prepareOfferReview} from "./live-browser";
import {createInterface} from "node:readline";
import {mkdir} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {chromium,expect,type Page,type BrowserContext} from "@playwright/test";
import {details,participant,binding,sellerPrincipalApproved,rulingSigner,approverRoles,payouts,validateTradePolicy,verifyDispute,verifyTradeConsent} from "../web/src/trade/model";
import type {Trade} from "../web/src/protocol";
import {normalizePhrase,deriveKeys} from "../web/src/wallet/keys";
import {walletNetwork} from "../web/src/wallet/ark";
import {verifyRuling} from "../web/src/wallet/dispute";
import {verifyBitcoinAuthorization} from "../web/src/wallet/bitcoin-dispute";
import {bitcoinRecoveryProvider} from "../web/src/wallet/bitcoin-recovery";
import {RestIndexerProvider,Transaction,sequenceToTimelock} from "@arkade-os/sdk";
import type {Allocation} from "../web/src/trade/terms";
import {observeWallet,walletState,serviceRead} from "./live-lightning";
import {walletScreen,confirmTradeAction,openDisclosure,openSavedTrade} from "./live-browser";

type Outcome="release"|"cancel"|"dispute-buyer"|"dispute-seller";
type Output=(value:Record<string,unknown>)=>void;
function fail(reason:string):never{throw new Error(`Live validation: ${reason}`);}
export function tradeOptions(args:string[]){
  const flags=new Set(["--mutinynet-owner-authorized","--resume","--pair-only","--stop-after-ruling","--stop-before-review"]);
  if(args.some(arg=>!flags.has(arg)&&!/^--(?:url|profiles|maker|outcome)=.+$/.test(arg)))fail("Unknown trade runner option. Use --help.");
  if(!args.includes("--mutinynet-owner-authorized"))fail("Explicit Mutinynet test-fund authorization required.");
  const value=(key:string)=>args.find(arg=>arg.startsWith(`--${key}=`))?.slice(key.length+3);
  const url=value("url")??"http://127.0.0.1:8195",origin=new URL(url);
  if(origin.protocol!=="http:"||!["127.0.0.1","localhost","[::1]"].includes(origin.hostname)||origin.origin!==url)fail("Use an exact loopback origin.");
  const makerRole=value("maker")??"buyer",outcome=value("outcome")??"release";
  if(makerRole!=="buyer"&&makerRole!=="seller")fail("Choose buyer or seller as the offer creator.");
  if(!["release","cancel","dispute-buyer","dispute-seller"].includes(outcome))fail("Unknown current-policy trade outcome.");
  const stopAfterRuling=args.includes("--stop-after-ruling");
  const stopBeforeReview=args.includes("--stop-before-review");
  const pairOnly=args.includes("--pair-only");
  if(pairOnly&&(outcome!=="release"||stopAfterRuling||stopBeforeReview))fail("Pairing-only validation ends at the observed pairing receipt.");
  if(stopBeforeReview&&(!outcome.startsWith("dispute-")||stopAfterRuling||!value("profiles")))
    fail("Stopping before review requires a dispute outcome and dedicated --profiles.");
  if(stopAfterRuling&&(!outcome.startsWith("dispute-")||!value("profiles")||!value("url")||origin.port==="8195"))
    fail("Dispute preparation requires a dispute outcome, dedicated --profiles and explicit --url on a port other than the development default (8195).");
  return {url,makerRole:makerRole as "buyer"|"seller",outcome:outcome as Outcome,stopAfterRuling,stopBeforeReview,pairOnly,resume:args.includes("--resume"),root:resolve(value("profiles")??".local/trade-live-browsers")};
}

// The same normal UI journey runs against disposable SDK/operator fixtures and
// the pinned Mutinynet application. No financial command bypasses its controls.
export async function runTradeJourney(buyer:Page,seller:Page,options:{url:string;arkURL:string;makerRole:"buyer"|"seller";outcome:Outcome;resume?:boolean;adminLogin?:(page:Page)=>Promise<void>;stopAfterRuling?:boolean;stopBeforeReview?:boolean;pairOnly?:boolean;allocation?:Allocation},output:Output){
  const {url,makerRole,outcome,resume=false,stopAfterRuling=false,stopBeforeReview=false}=options,pages=[buyer,seller];
  if((stopBeforeReview||stopAfterRuling)&&!outcome.startsWith("dispute-"))fail("Dispute preparation requires a dispute outcome.");
  const terminal=outcome==="cancel"?"refunded":outcome==="release"?"completed":"resolved";
  const samples:unknown[]=[];let execution:"fresh"|"recovery"="fresh";
  let arbiterBrowser:Awaited<ReturnType<typeof chromium.launch>>|undefined;
  try{
  // Wait for the existing observer and persona grants before inspecting trades.
  for(const page of pages){
    await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true",{timeout:30000});
    await expect(page.locator("[data-application]")).toHaveAttribute("data-owned-trades-ready","true",{timeout:120000});
  }
  const totals=async()=>{
    const values=(await Promise.all(pages.map(p=>p.locator("[data-application]").evaluate(element=>["data-wallet-timings","data-ui-timings"].map(name=>JSON.parse(element.getAttribute(name)??"{}") as Record<string,number>))))).flat();
    const keys=[...new Set(values.flatMap(value=>Object.keys(value)))];
    return Object.fromEntries(keys.map(k=>[k,values.reduce((sum,v)=>sum+(v[k]??0),0)]));
  };
  const step=async(name:string,page:Page,button:string|RegExp|undefined,observed:()=>Promise<unknown>)=>{
    output({phase:name,status:"starting"});const before=await totals(),started=Date.now();
    let clickedAt:number|undefined;
    let outcome="interrupted";
    try{
      if(button){
        if(typeof button==="string"&&["Ask to cancel","Open dispute"].includes(button))await openDisclosure(page,/Resolve this trade|More trade options/);
        const control=page.getByRole("button",{name:button,exact:true});
        if(button==="Open dispute")await expect(control).toBeEnabled({timeout:65000});
        await control.evaluate(element=>{
          const scope=window as typeof window&{arketTradeClickAt?:number};delete scope.arketTradeClickAt;
          element.addEventListener("click",()=>{scope.arketTradeClickAt=Date.now();},{capture:true,once:true});
        });
        if(typeof button==="string"&&/^(Lock |Ask to cancel|Agree to cancel|Release Bitcoin|Close offer|Open dispute)/.test(button))await confirmTradeAction(page,button);
        else await control.click();clickedAt=await page.evaluate(()=>(window as typeof window&{arketTradeClickAt?:number}).arketTradeClickAt);
      }
      await observed();outcome="observed";
    }
    finally{
      const ended=Date.now(),after=await totals(),elapsed=ended-(clickedAt??started);
      const sample={step:name,execution,restoredTrade:!!resume,outcome,
        clickToObservedMs:outcome==="observed"&&clickedAt!==undefined?elapsed:null,
        observationWaitMs:outcome==="observed"&&clickedAt===undefined?elapsed:undefined,
        interruptedAfterMs:outcome==="interrupted"?elapsed:undefined,
        clickToFeedbackMs:button&&await page.locator('[data-feedback-ms]').count()?Number(await page.locator('[data-feedback-ms]').getAttribute('data-feedback-ms')):null,
        updateToDOMCommitMs:await Promise.all(pages.map(async p=>{
          const area=p.locator(".trade-actions");return await area.count()?Number(await area.getAttribute("data-update-commit-ms")):null;
        })),
        ...Object.fromEntries(Object.keys(after).map(k=>[k,+(after[k]-before[k]).toFixed(2)]))};
      samples.push(sample);output(sample);
    }
  };
  const maker=makerRole==='buyer'?buyer:seller,taker=makerRole==='buyer'?seller:buyer;
  const own=await serviceRead<{trades:Trade[]}>(maker,"snapshot",{listed:false});
  const existing=own.trades;
  const unfinished=existing.filter(t=>t.details&&!["completed","withdrawn","refunded","resolved"].includes(t.state));
  if(resume&&!unfinished.length)fail("No unfinished trade was recovered; resumption cannot create a replacement.");
  if(unfinished.length&&(!resume||unfinished.length!==1))fail("Resume the saved trade; this runner cannot create a replacement.");
  const room=maker.getByRole("complementary",{name:"Trade room"});
  if(unfinished.length){
    await openSavedTrade(maker,unfinished[0].id);
    await expect(room.locator("[data-trade-id]")).toHaveAttribute("data-trade-id",unfinished[0].id);
  }else{
    await maker.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(maker,{role:makerRole});await confirmOffer(maker);
    await expect.poll(async()=>{
      const id=await room.locator("[data-trade-id]").getAttribute("data-trade-id");return !!id&&!existing.some(t=>t.id===id);
    },{timeout:30000}).toBe(true);
  }
  await expect(room).toBeVisible();
  await expect(room.locator("[data-trade-id]")).toBeAttached();
  const id=(await room.locator("[data-trade-id]").getAttribute("data-trade-id"))!;
  const snapshot=()=>serviceRead<Trade>(maker,"trade",{id});
  const draft=await snapshot();validateTradePolicy(draft);if(draft.maker_role!==makerRole)fail("Original trade differs from the selected role.");
  if(options.pairOnly&&!details(draft).directFunding)fail("Pairing-only validation requires a funded-take listing.");
  if(stopBeforeReview&&(details(draft).ruling||details(draft).refreshProof||!["draft","listed","matched","funded","payment_sent","disputed"].includes(draft.state)))
    fail("Dispute preparation requires a trade that can still be left open before review.");
  if(stopAfterRuling){
    const d=details(draft);
    if(d.bitcoin||d.released||d.preparation||Object.keys(d.rulingConsents??{}).length)
      fail("Settlement authorization already exists; preserve its exact recovery instead of preparing another acceptance case.");
  }
  output({trade:id,makerRole,outcome,resumed:!!unfinished.length,status:"Exact trade selected; financial approvals use its normal UI."});
  const startingBalances=await Promise.all(pages.map(async page=>Number((await walletState(page)).availableSats)));
  const remainingContribution=(final:Trade,role:'buyer'|'seller')=>Number(role==='buyer'?(makerRole==='buyer'?final.maker_bond_sats:final.taker_bond_sats):BigInt(final.principal_sats)+BigInt(makerRole==='seller'?final.maker_bond_sats:final.taker_bond_sats))-details(draft).locks.filter(lock=>binding(draft,lock.role).owner===role).reduce((sum,lock)=>sum+lock.value,0);
  const lockLabel=async(page:Page,suffix='')=>{
    const action=page.getByRole('button',{name:new RegExp(`^Lock [0-9,]+ sats${suffix}$`)});
    await expect(action).toBeEnabled({timeout:30000});return (await action.textContent())!.trim();
  };
  // Reopening an unfunded draft has not submitted a financial effect. Receipt
  // counters separately expose replayed SDK work on a real effect recovery.
  execution=resume&&draft.state!=='draft'?'recovery':'fresh';
  if(draft.state==="completed")fail("Validation must not report an old completed trade as a new journey.");
  const started=performance.now();
  if((await snapshot()).state==="draft")await step("publish",maker,await lockLabel(maker," and publish offer"),async()=>{
    await expect(room.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","listed",{timeout:120000});
    await expect(taker.locator(`[data-offer-id="${id}"]`)).toBeVisible({timeout:20000});
  });
  if((await snapshot()).state==="listed"){
    await taker.locator(`[data-offer-id="${id}"]`).click();
    await step("match and contribution",taker,await lockLabel(taker," and accept offer"),async()=>{
      await expect.poll(async()=>(await snapshot()).state,{timeout:180000}).toBe("matched");
    });
  }else{
    await expect(taker.getByRole("navigation").getByRole("button",{name:"Your trades",exact:true})).toBeVisible({timeout:30000});
    await openSavedTrade(taker,id);
  }
  const matched=await snapshot(),matchedTerms=details(matched);
  if(matched.state==="matched"&&matchedTerms.directFunding&&!matchedTerms.makerBondPaired){
    if(makerRole==="seller"&&!matchedTerms.outcome){
      // This single approval pairs the deposit and authorizes the exact sale amount.
      await step("sale principal",maker,await lockLabel(maker),()=>expect.poll(
        async()=>details(await snapshot()).makerBondPaired,{timeout:180000}).toBe(true));
    }
    await expect.poll(async()=>details(await snapshot()).makerBondPaired,{timeout:180000}).toBe(true);
  }
  if(options.pairOnly){
    await expect.poll(async()=>details(await snapshot()).makerBondPaired,{timeout:180000}).toBe(true);
    const trade=await snapshot(),d=details(trade);
    verifyTradeConsent(trade);
    const old=JSON.parse(d.pairingConsent!.command.payload).locks[0] as typeof d.locks[number];
    const paired=d.locks.find(lock=>lock.role==="maker_bond");
    const authorized=financialPSBT(JSON.parse(d.pairingConsent!.command.payload).payout.signedArkTx);
    if(!paired||old.role!=="maker_bond"||paired.txid!==authorized.id||paired.vout!==0||paired.value!==old.value||
      authorized.getOutput(0).amount!==BigInt(paired.value)||Buffer.from(authorized.getOutput(0).script!).toString("hex")!==paired.script)
      fail("The pairing receipt differs from the retained bond or replacement output.");
    const {vtxos,page}=await new RestIndexerProvider(options.arkURL).getVtxos({outpoints:[old,paired].map(({txid,vout})=>({txid,vout}))});
    const exact=(lock:typeof old)=>vtxos.find(coin=>coin.txid===lock.txid&&coin.vout===lock.vout&&coin.script===lock.script&&BigInt(coin.value)===BigInt(lock.value));
    const before=exact(old),after=exact(paired);
    if(page&&page.current<page.total||vtxos.length!==2||!before?.isSpent||before.arkTxId!==paired.txid||!after||after.isSpent)
      fail("The live indexer did not identify the original bond's exact spender and its unspent replacement.");
    output({phase:"pairing observed",network:"mutinynet",trade:id,revision:trade.revision,
      original:{txid:old.txid,vout:old.vout},replacement:{txid:paired.txid,vout:paired.vout},bondSats:paired.value,state:trade.state});
    return;
  }
  if(makerRole==='seller'&&(await snapshot()).state==='matched'&&!details(await snapshot()).locks.some(l=>l.role==='taker_bond'))
    await step('buyer bond',buyer,await lockLabel(buyer),()=>expect(room.locator('[data-trade-id]')).toHaveAttribute('data-locked-outputs','2',{timeout:180000}));
  const funding=await snapshot();
  if(funding.state==="matched"&&!details(funding).locks.some(l=>l.role==="principal")){
    const observed=()=>expect(room.locator("[data-trade-id]")).toHaveAttribute("data-locked-outputs","3",{timeout:180000});
    const button=sellerPrincipalApproved(funding)?undefined:await lockLabel(seller);
    await step("sale principal"+(makerRole==="buyer"?" + taker bond":""),seller,button,observed);
  }
  if(["matched","funded"].includes((await snapshot()).state))await step("chat readiness",buyer,undefined,async()=>{
    await expect.poll(async()=>(await snapshot()).state,{timeout:180000}).toBe("funded");
    for(const p of pages)await expect(p.getByRole("region",{name:"Chat",exact:true})).toBeVisible({timeout:180000});
  });
  if(outcome==='cancel'&&['funded','payment_sent'].includes((await snapshot()).state)){
    await step('request cooperative cancellation',seller,"Ask to cancel",()=>expect(room.locator('[data-trade-id]')).toHaveAttribute('data-trade-state','cancelling',{timeout:30000}));
  }
  if(outcome==='cancel'&&(await snapshot()).state==='cancelling'){
    await step('accept and execute exact refund',buyer,"Agree to cancel and return funds",()=>expect(room.locator('[data-trade-id]')).toHaveAttribute('data-trade-state','refunded',{timeout:180000}));
  }
  if(outcome.startsWith('dispute-')){
    const recipient=outcome==='dispute-buyer'?'buyer':'seller',winner=recipient==='buyer'?buyer:seller;
    if(['funded','payment_sent'].includes((await snapshot()).state))await step('open dispute',buyer,'Open dispute',()=>expect(room.locator('[data-trade-id]')).toHaveAttribute('data-trade-state','disputed',{timeout:30000}));
    const disputed=await snapshot();
    if(disputed.state==='disputed'&&!details(disputed).ruling){
      if(!details(disputed).evidence?.[participant(disputed,"buyer").actor]){
        await buyer.getByLabel("Statement for the platform").fill('No fiat changed hands. Please review the payment agreement in the conversation.');
        await step('dispute statement',buyer,'Send my statement',()=>expect(buyer.getByRole('heading',{name:"The platform is reviewing the case",exact:true})).toBeVisible({timeout:30000}));
      }
      if(stopBeforeReview){
        const prepared=await snapshot(),d=details(prepared);
        verifyDispute(prepared,d);
        if(prepared.state!=="disputed"||d.ruling||d.refreshProof||!JSON.parse(d.dispute!.command.payload).refresh)
          fail("The dispute is missing its original signed renewal authorization.");
        const {vtxos}=await new RestIndexerProvider(options.arkURL).getVtxos({outpoints:d.locks.map(({txid,vout})=>({txid,vout}))});
        const locks=d.locks.map(lock=>{
          const coin=vtxos.find(coin=>coin.txid===lock.txid&&coin.vout===lock.vout);
          if(!coin||coin.isSpent||coin.spentBy||coin.isUnrolled||coin.script!==lock.script||coin.value!==lock.value||!coin.expiresAt||!Number.isFinite(coin.expiresAt.getTime()))
            fail(`The Ark indexer did not verify the original ${lock.role} escrow lock and its expiry.`);
          return {role:lock.role,expiresAt:coin.expiresAt.toISOString(),swept:!!coin.isSwept};
        });
        const earliest=Math.min(...locks.map(lock=>Date.parse(lock.expiresAt)));
        output({status:"funded dispute awaiting review",trade:id,locks,
          renewalWindowOpensAt:new Date(earliest-48*60*60*1000).toISOString(),
          renewalNeeded:locks.some(lock=>lock.swept)||earliest-Date.now()<48*60*60*1000,samples});
        return;
      }
      arbiterBrowser=await chromium.launch({headless:!!options.adminLogin,...(process.env.ARKET_CHROMIUM?{executablePath:process.env.ARKET_CHROMIUM}:{})});
      const review=await arbiterBrowser.newPage();await review.goto(url+'/#arbiter');
      if(options.adminLogin)await options.adminLogin(review);
      else{output({step:'Sign in with Amber in the administration window'});await review.getByRole('button',{name:'Sign out of dashboard'}).waitFor({timeout:300000});}
      await review.getByLabel('Trade ID',{exact:true}).fill(id);await review.getByRole('button',{name:'Review submissions',exact:true}).click();
      const allocation=options.allocation??contributionRoles.map(role=>({role,buyerBps:recipient==='buyer'?10000:0,sellerBps:recipient==='seller'?10000:0,arbiterBps:0}));
      for(const row of allocation){const group=review.locator(`fieldset[data-contribution="${row.role}"]`);
        for(const [label,value]of [['Buyer',row.buyerBps],['Seller',row.sellerBps],['Platform',row.arbiterBps]] as const)await group.getByLabel(`${label} (%)`,{exact:true}).fill(String(value/100));}
      await review.getByLabel('Who may approve',{exact:true}).selectOption(recipient);
      await review.getByRole('checkbox').check();await review.getByRole('button',{name:'Review ruling',exact:true}).click();
      await step('exact arbiter ruling',review,"Confirm ruling",()=>expect(review.getByRole('heading',{name:'Exact ruling saved.',exact:true})).toBeVisible({timeout:30000}));
      await arbiterBrowser.close();arbiterBrowser=undefined;
    }
    if(stopAfterRuling){
      const prepared=await snapshot(),d=details(prepared);verifyRuling(prepared);
      if(prepared.state!=="disputed"||!approverRoles(d.approvers).includes(recipient)||d.executor||d.rulingSelection||d.bitcoin||d.released||d.preparation||Object.keys(d.rulingConsents??{}).length)
        fail("The retained dispute is not an unexecuted ruling permitting this trader.");
      output({status:"funded dispute retained for Bitcoin acceptance",trade:id,generation:d.generation,ruling:d.ruling!.command.command_id,
        makerRole,approvers:d.approvers,executorSelected:false,resumed:resume,lockedSats:d.locks.reduce((sum,lock)=>sum+lock.value,0),
        settlementSubmitted:false,bitcoinExecutionEnabled:!!(await walletState(maker)).bitcoinDisputesAcceptance,samples});
      return;
    }
    if(['disputed','adjudicating'].includes((await snapshot()).state)){
      await step('exact dispute consent and settlement',winner,undefined,async()=>{
        const ruling=await snapshot();
        for(const [role,page]of [["buyer",buyer],["seller",seller]] as const)
          if(rulingSigner(ruling,role)&&!details(await snapshot()).rulingConsents?.[participant(ruling,role).actor]){
            await page.getByRole('button',{name:"Approve dispute payment",exact:true}).click();
            await page.getByRole("dialog").getByRole("button",{name:"Confirm dispute payment",exact:true}).click();
          }
        await expect(room.locator('[data-trade-id]')).toHaveAttribute('data-trade-state','resolved',{timeout:180000});
      });
    }
  }
  if(outcome==='release'&&(await snapshot()).state==="funded"){
    await seller.getByLabel("Message",{exact:true}).fill("No bank transfer is due for this trade.");
    await step("encrypted chat",seller,"Send",()=>expect(buyer.getByText("No bank transfer is due for this trade.",{exact:true})).toBeVisible({timeout:20000}));
    await buyer.getByRole("button",{name:/^I've sent /}).click();
    await step("report fiat sent",buyer,"Confirm payment sent",()=>expect(seller.getByRole("button",{name:"Release Bitcoin",exact:true})).toBeEnabled());
  }
  if(outcome==='release'&&(await snapshot()).state==="payment_sent")await step(unfinished.length?"saved release recovery":"seller release",seller,"Release Bitcoin",()=>expect(room.locator("[data-trade-id]")).toHaveAttribute("data-trade-state","completed",{timeout:180000}));
  await expect(room.locator("[data-trade-id]")).toHaveAttribute("data-trade-state",terminal,{timeout:180000});
  if(outcome==='release')await expect(buyer.getByText("Your Bitcoin is ready to spend.",{exact:true})).toBeVisible();
  const completed=await snapshot(),d=details(completed);
  if(!d.preparation||!d.released)fail("Missing exact payout preparation.");
  const operation=financialPSBT(d.released.signedArkTx).id;
  if(d.preparation.response.arkTxid!==operation)fail("Payout preparation covers another operation.");

  output({phase:"independent SDK output observation",status:"checking"});
  const {canSpendOffchain}=await import("@arkade-os/sdk");
  const indexer=new RestIndexerProvider(options.arkURL);
  const expected=payouts(completed),{vtxos,page}=await indexer.getVtxos({outpoints:expected.map((_,vout)=>({txid:operation,vout}))});
  if(page&&page.current<page.total||vtxos.length!==expected.length||new Set(vtxos.map(coin=>coin.vout)).size!==expected.length||expected.some((out,vout)=>!vtxos.some(coin=>coin.txid===operation&&coin.vout===vout&&BigInt(coin.value)===out.amount&&coin.script===Buffer.from(out.script).toString("hex")&&canSpendOffchain(coin,{timestamp:new Date()}))))
    fail("Exact payout allocation is not independently usable.");
  const buyerAmount=Number(expected.filter(out=>out.owner==='buyer').reduce((sum,out)=>sum+out.amount,0n));
  const sellerAmount=Number(expected.filter(out=>out.owner==='seller').reduce((sum,out)=>sum+out.amount,0n));
  const balanceWait=performance.now();
  for(const [i,page]of pages.entries()){
    const expected=startingBalances[i]+(i===0?buyerAmount:sellerAmount)-remainingContribution(completed,i===0?'buyer':'seller');
    try{await expect.poll(async()=>Number((await walletState(page)).availableSats),{timeout:30000}).toBe(expected);}
    catch(error){const state=await walletState(page);output({status:"balance did not converge",role:i===0?"buyer":"seller",expected,available:state.availableSats,total:state.totalSats,reserved:state.reservedSats,connected:state.connected});throw error;}
    await walletScreen(page,"Home");await expect(page.locator('[data-wallet-balance]')).toContainText(expected.toLocaleString('en-US'));
  }
  output({status:"financial outcome observed",makerRole,outcome,tradeState:terminal,resumed:!!unfinished.length,fundedFromDraft:draft.state==="draft",trade:id,totalMs:+(performance.now()-started).toFixed(2),buyerPayoutSats:buyerAmount,sellerPayoutSats:sellerAmount,
    independentValidationArkRequests:1,finalBalanceUIWaitMs:+(performance.now()-balanceWait).toFixed(2),
    buyerAvailableSats:Number((await walletState(buyer)).availableSats),
    samples,intervalsOverlapBetweenBrowsers:true,feedbackIsDOMCommit:true});
  }finally{await arbiterBrowser?.close();}
}

// UI acceptance driver only. The worker's SDK/recovery owner constructs,
// persists, signs, retries and broadcasts. Only the designated peer is needed.
export async function requestBitcoinExecution(page:Page){
  // Observe the normal UI command's reply before its terminal state. A resumed
  // operation starts in paused state; that old state cannot satisfy this pass.
  const before=await page.evaluate(()=>(window as typeof window&{arketBitcoinExecutionReply?:{id:string}}).arketBitcoinExecutionReply?.id);
  await page.getByRole("button",{name:/^(Broadcast approved payment|Resume saved Bitcoin payment)$/}).click();
  await expect.poll(()=>page.evaluate(before=>{
    const reply=(window as typeof window&{arketBitcoinExecutionReply?:{id:string;done:boolean;error?:boolean}}).arketBitcoinExecutionReply;
    return !!reply&&reply.id!==before&&reply.done;
  },before),{timeout:60000}).toBe(true);
  if(await page.evaluate(()=>(window as typeof window&{arketBitcoinExecutionReply?:{error:boolean}}).arketBitcoinExecutionReply?.error))
    fail("The saved Bitcoin execution could not start; preserve its package and inspect the contextual action.");
}
export async function runBitcoinDisputeJourney(page:Page,trade:Trade,options:{bitcoinURL:string;timeoutMs?:number},output:Output){
  const id=trade.id,started=Date.now();verifyRuling(trade);
  await expect.poll(async()=>!!(await walletState(page))?.connected,{timeout:60000}).toBe(true);
  await walletScreen(page,"Market");
  await expect(page.locator("[data-application]")).toHaveAttribute("data-owned-trades-ready","true",{timeout:120000});
  if(!(await walletState(page)).bitcoinDisputesAcceptance)fail("Bitcoin dispute execution requires the isolated acceptance runtime.");
  await openSavedTrade(page,id);if(await page.getByRole("button",{name:"Review onchain payout"}).isVisible())await page.getByRole("button",{name:"Review onchain payout"}).click();await openDisclosure(page,"Onchain dispute settlement");
  let current=(await walletState(page)).bitcoinDispute;
  if(current?.trade!==id||!current.packageID){
    await page.getByRole("button",{name:"Choose Bitcoin and review fees",exact:true}).click();
    await expect.poll(async()=>(await walletState(page)).bitcoinDispute?.phase,{timeout:60000}).toMatch(/^(review|ready)$/);
    current=(await walletState(page)).bitcoinDispute;
    if(current?.phase==="review"){
      const review=current.review!;
      output({phase:"Bitcoin exact fee review",trade:id,awards:review.awards,payoutFeeSats:review.feeSats,ancestorFeeSats:review.ancestorFeeSats,totalFeeSats:review.totalFeeSats});
      await page.getByRole("dialog",{name:"Review Bitcoin settlement",exact:true}).getByRole("button",{name:"Approve these awards and fees",exact:true}).click();
    }
  }
  await expect.poll(async()=>(await walletState(page)).bitcoinDispute?.packageID,{timeout:60000}).toBeTruthy();
  const accepted=await serviceRead<Trade>(page,"trade",{id}),authorization=verifyBitcoinAuthorization(accepted);
  if(!authorization.ancestors)fail("The exact reviewed Bitcoin ancestor fees are missing.");
  output({phase:"Bitcoin exact authorization retained",trade:id,operation:authorization.operation,command:authorization.consent.command.command_id,
    payoutFeeSats:authorization.feeSats,ancestorFeeSats:authorization.ancestors.feeSats,ancestorFeeChildren:authorization.ancestors.children.length});
  await requestBitcoinExecution(page);
  output({phase:"Bitcoin execution requested",trade:id,operation:authorization.operation});
  await expect.poll(async()=>{
    const phase=(await walletState(page)).bitcoinDispute?.phase;
    return phase==="paused"||phase==="done";
  },{timeout:options.timeoutMs??4*60*60*1000}).toBe(true);
  if((await walletState(page)).bitcoinDispute?.phase!=="done")fail("Bitcoin recovery paused; its exact authorization and exclusions are retained. Resume the saved operation.");
  const completed=await serviceRead<Trade>(page,"trade",{id}),saved=verifyBitcoinAuthorization(completed);
  if(completed.state!=="resolved"||saved.operation!==authorization.operation||saved.consent.command.command_id!==authorization.consent.command.command_id||saved.child!==authorization.child||saved.observed?.length!==2)
    fail("Independent market completion differs from the exact Bitcoin authorization.");
  const parent=Transaction.fromPSBT(Uint8Array.from(Buffer.from(saved.parent,"base64"))),child=Transaction.fromRaw(Uint8Array.from(Buffer.from(saved.child,"hex")));
  const provider=bitcoinRecoveryProvider(options.bitcoinURL,new AbortController());
  const payoutStatus=await provider.getTxStatus(parent.id),childStatus=await provider.getTxStatus(child.id);
  if(!payoutStatus.confirmed||!childStatus.confirmed||!saved.observed.some(value=>value.txid===parent.id&&value.height===payoutStatus.blockHeight)||!saved.observed.some(value=>value.txid===child.id&&value.height===childStatus.blockHeight))
    fail("Bitcoin provider confirmation does not match the independently committed outcome.");
  const csv=[];
  for(let i=0;i<parent.inputsLength;i++){
    const input=parent.getInput(i),delay=sequenceToTimelock(input.sequence!),source=await provider.getTxStatus(Buffer.from(input.txid!).toString("hex"));
    if(!source.confirmed||delay.type!=="seconds"||!source.blockTime||!payoutStatus.blockTime||BigInt(payoutStatus.blockTime-source.blockTime)<delay.value)
      fail("Real Bitcoin CSV confirmation does not satisfy the original input delay.");
    csv.push({input:i,requiredSeconds:Number(delay.value),observedMtpAgeSeconds:payoutStatus.blockTime-source.blockTime});
  }
  output({status:"Bitcoin dispute independently confirmed",trade:id,executor:details(completed).executor,operation:parent.id,feeChild:child.id,
    payoutFeeSats:saved.feeSats,ancestorFeeSats:saved.ancestors!.feeSats,inputs:parent.inputsLength,feeInputs:child.inputsLength-1,csv,elapsedMs:Date.now()-started});
  return completed;
}

async function main(){
  if(process.argv.includes("--help")){
    process.stdout.write("Mutinynet normal-UI trade validation. Required: --mutinynet-owner-authorized\nOptions: --maker=buyer|seller, --outcome=release|cancel|dispute-buyer|dispute-seller, --resume, --url=ORIGIN (default http://127.0.0.1:8195), --profiles=DIR.\n--pair-only ends at the observed pairing receipt without another contribution or payout.\n--stop-before-review funds escrow, opens a dispute and reports the observed expiry of each lock. Requires a dispute outcome and dedicated --profiles.\n--stop-after-ruling prepares a funded dispute without settlement; requires a dispute outcome, dedicated --profiles and explicit --url on a port other than the development default (8195). Bitcoin execution remains disabled.\nHidden stdin lines: buyer phrase, buyer device password, seller phrase, seller device password. Existing profiles and exact pending work are preserved. No mandatory relay audit, account-wide lease or exit collection.\n");return;
  }
  const opt=tradeOptions(process.argv.slice(2)),output:Output=value=>process.stdout.write(JSON.stringify({live:true,samples:1,...value})+"\n");
  for(const method of ["log","info","warn","error","debug"] as const)console[method]=()=>{};
  const input=createInterface({input:process.stdin,terminal:false}),lines=input[Symbol.asyncIterator](),contexts:BrowserContext[]=[],pages:Page[]=[];
  const traffic:Record<string,{requests:number;requestBytes:number;responseBytes:number;httpMs:number}>={},pending=new Set<Promise<void>>(),tracked=new WeakSet<object>();
  let measure=false,phase="configuration";
  try{
    const configChannel=new CoordinatorChannel(await fetchServiceConnection(opt.url));
    const config=await configChannel.call<import("../web/src/api.gen").components["schemas"]["WalletNetwork"]>("configuration").finally(()=>configChannel.close());
    if(config.fixture!==false||config.arkURL!==walletNetwork.url||config.signer!==walletNetwork.signer)fail("A non-fixture pinned Mutinynet application is required.");
    await mkdir(opt.root,{recursive:true,mode:0o700});
    output({phase:"input",status:"Awaiting buyer then seller phrase/password pairs on hidden stdin. Existing profiles and saved operations are preserved."});
    for(const role of ["buyer","seller"]){
      const phraseLine=await lines.next(),passwordLine=await lines.next();if(phraseLine.done||passwordLine.done)fail("Missing hidden phrase/password pair.");
      const phrase=normalizePhrase(phraseLine.value),password=passwordLine.value;
      if(password.length<12)fail("Device password must contain at least 12 characters.");
      phase=role+" unlock/restore";
      const context=await chromium.launchPersistentContext(resolve(opt.root,role),{headless:true,...(process.env.ARKET_CHROMIUM?{executablePath:process.env.ARKET_CHROMIUM}:{})});contexts.push(context);
      await observeWallet(context);
      context.on("request",request=>{if(measure)tracked.add(request);});
      context.on("requestfinished",request=>{
        if(!tracked.has(request))return;
        const u=new URL(request.url()),key=u.origin===walletNetwork.url?"Ark provider":u.origin===new URL(walletNetwork.bitcoinURL).origin?"Bitcoin provider":undefined;
        if(!key)return;
        const read=request.sizes().then(s=>{const t=traffic[key]??={requests:0,requestBytes:0,responseBytes:0,httpMs:0};t.requests++;t.requestBytes+=s.requestBodySize+s.requestHeadersSize;t.responseBytes+=s.responseBodySize+s.responseHeadersSize;t.httpMs+=Math.max(0,request.timing().responseEnd);}).catch(()=>{}).finally(()=>pending.delete(read));pending.add(read);
      });
      const page=context.pages()[0]??await context.newPage();pages.push(page);page.setDefaultTimeout(30000);await page.goto(opt.url);
      const restore=page.getByRole("button",{name:"Restore wallet",exact:true}),locked=page.getByLabel("Wallet password",{exact:true});
      await expect(restore.or(locked)).toBeVisible();
      if(await restore.isVisible()){
        await restore.click();await page.getByLabel("Recovery phrase",{exact:true}).fill(phrase);await page.getByLabel("Choose a wallet password").fill(password);
        await page.getByRole("button",{name:"Restore my wallet",exact:true}).click();
      }else{await locked.fill(password);await page.getByRole("button",{name:"Unlock wallet",exact:true}).click();}
      await expect.poll(async()=>!!(await walletState(page))?.connected,{timeout:120000}).toBe(true);
      const keys=deriveKeys(phrase),expected=keys.accountID;keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);
      if((await walletState(page)).accountID!==expected)fail("Profile belongs to another account; no trade started.");
      await expect.poll(async()=>(await walletState(page)).marketRecoveryRequired===false,{timeout:120000}).toBe(true);
      const retained=await walletState(page);
      const unresolved=retained.financialRecovery?.unresolved??0;
      output({phase:"wallet preflight",role,pending:unresolved,pendingKind:retained.financialRecovery?.pending?.kind,ordinaryPending:!!retained.ordinaryCheckNeeded});
      if(!opt.resume&&(unresolved||retained.ordinaryCheckNeeded||retained.ordinaryOutcomeUnknown))
        fail("A retained wallet operation needs reconciliation before a new trade.");
      await walletScreen(page,"Market");
    }
    if((await walletState(pages[0])).accountID===(await walletState(pages[1])).accountID)fail("Use two distinct participant wallets.");
    measure=true;
    await runTradeJourney(pages[0],pages[1],{...opt,arkURL:config.arkURL},value=>{if(typeof value.phase==="string")phase=value.phase;output(value);});
    await Promise.allSettled([...pending]);
    output({phase:opt.stopBeforeReview?"preparation complete; awaiting arbitrator review":opt.stopAfterRuling?"preparation complete; settlement not run":"complete",traffic,measurement:"HTTP totals include overlapping background work; exclude startup and WebSocket frames. DOM feedback is not physical paint; samples are not p95 or live speedup."});
  }catch(error){
    output({failedAt:phase,reason:error instanceof Error&&error.message.startsWith("Live validation:")?error.message:"Browser step failed or timed out; private diagnostics withheld.",status:"Exact local/coordinator records and input reservations retained. --resume uses the original unfinished trade and creates no replacement."});process.exitCode=1;
  }finally{await Promise.allSettled(contexts.map(c=>c.close()));input.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await main();
