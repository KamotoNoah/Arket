import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {CHAIN} from "../deployment";
import {COORDINATOR,NETWORK,POLICY,hex,type Trade} from "../protocol";
import {details,lockValue,type Participant,type SignedTradeCommand,type TradeDetails} from "../trade/model";
import {labOfferPolicy} from "./offer-policy";
import {contributionRoles} from "../trade/terms";
import {rateBytes} from "../trade/rates";
import {fiat,type ExchangeRate} from "../trade/catalog";
import type {WalletState} from "../wallet/types";

// Non-payable display records. Invalid protocol IDs/signatures deliberately keep
// these out of the financial path. No wallet, secret storage or transport owner.
export const LAB_SCENES = [
  {id:"draft",group:"Offer",label:"Review deposit",state:"draft",makerOnly:true,description:"Deposit approval before publishing."},
  {id:"insufficient-funds",group:"Offer",label:"Not enough funds",state:"draft",makerOnly:true,description:"Funding help without losing the draft."},
  {id:"paused",group:"Offer",label:"Paused offer",state:"paused",makerOnly:true,description:"Hidden from the market; the original deposit stays locked."},
  {id:"listed",group:"Offer",label:"Open offer",state:"listed",description:"Maker waits; taker reviews and accepts."},
  {id:"withdrawing",group:"Offer",label:"Returning deposit",state:"withdrawing",makerOnly:true,description:"Unmatched offer withdrawal in progress."},
  {id:"withdrawn",group:"Offer",label:"Offer withdrawn",state:"withdrawn",makerOnly:true,description:"Full deposit return receipt."},
  {id:"mixed-offer",group:"Offer",label:"Mixed payment methods",state:"listed",description:"Choose SEPA Instant, regular SEPA or SWIFT and compare their payment windows."},
  {id:"maker-absent",group:"Secure",label:"Maker missed funding",state:"matched",description:"The funding deadline has passed. The taker can claim their contribution."},
  {id:"bond-pending",group:"Cancellation",label:"Taker refunded",state:"refunding",description:"The taker’s contribution has returned. The maker bond is waiting for its timelock."},
  {id:"bond-settled",group:"Cancellation",label:"Maker bond settled",state:"refunded",description:"The taker and platform received their shares of the matched deposit."},
  {id:"matched",group:"Secure",label:"Matched",state:"matched",description:"Remaining contributions still need approval."},
  {id:"buyer-funded",group:"Secure",label:"Taker contribution locked",state:"matched",description:"Chat is open. A seller who took the offer has already locked the sale amount."},
  {id:"seller-funded",group:"Secure",label:"Sale amount locked",state:"matched",description:"Both traders can chat while the buyer’s wallet prepares payment."},
  {id:"funding-pending",group:"Secure",label:"Deposit pending",state:"matched",description:"A saved deposit is awaiting observation."},
  {id:"verifying",group:"Secure",label:"Verifying funds",state:"funded",description:"Payment readiness is being verified."},
  {id:"funded",group:"Payment",label:"Ready for payment",state:"funded",description:"Secured trade with payment instructions and chat."},
  {id:"payment_sent",group:"Payment",label:"Payment reported",state:"payment_sent",description:"Seller checks receipt before releasing Bitcoin."},
  {id:"releasing",group:"Payment",label:"Releasing Bitcoin",state:"releasing",description:"Approved payout awaiting observation."},
  {id:"completed",group:"Payment",label:"Trade complete",state:"completed",description:"Personal amount, deposit return and fee."},
  {id:"urgent",group:"Payment",label:"Window nearly closed",state:"funded",description:"Five minutes remain in the accepted window."},
  {id:"expired",group:"Payment",label:"Window closed",state:"funded",description:"Expired terms do not prove fiat nonpayment."},
  {id:"expired-payment-sent",group:"Payment",label:"Late payment reported",state:"payment_sent",description:"Elapsed terms preserve the seller's payment review and release."},
  {id:"early-cancelled",group:"Cancellation",label:"Early cancellation",state:"refunding",description:"Cancelling trader forfeits their deposit; the peer collects independently."},
  {id:"early-returned",group:"Cancellation",label:"Early cancellation receipt",state:"refunded",description:"Exact penalty split and returned principal."},
  {id:"cancel-requested",group:"Cancellation",label:"You requested cancellation",state:"cancelling",description:"Retract the request or keep talking."},
  {id:"cancel-received",group:"Cancellation",label:"Partner requested cancellation",state:"cancelling",description:"Explicit agreement or decline."},
  {id:"refunding",group:"Cancellation",label:"Returning funds",state:"refunding",description:"Approved exact returns in progress."},
  {id:"refunded",group:"Cancellation",label:"Trade cancelled",state:"refunded",description:"Locked funds returned without a fee."},
  {id:"partial-refund",group:"Cancellation",label:"Unpaired refund",state:"refunded",description:"Both contributions were returned before pairing."},
  {id:"disputed",group:"Arbitration",label:"Prepare a statement",state:"disputed",description:"Choose a statement and all chat or no chat."},
  {id:"evidence-shared",group:"Arbitration",label:"Statement received",state:"disputed",description:"Frozen evidence awaits arbiter review."},
  {id:"ruling-buyer",group:"Arbitration",label:"Ruling for buyer",state:"disputed",description:"Buyer can authorize the exact award."},
  {id:"ruling-seller",group:"Arbitration",label:"Ruling for seller",state:"disputed",description:"Seller can authorize the exact award."},
  {id:"adjudicating",group:"Arbitration",label:"Settling the ruling",state:"adjudicating",description:"Authorized allocation awaiting observation."},
  {id:"resolved",group:"Arbitration",label:"Dispute settled",state:"resolved",description:"Split award with an explicit platform dispute fee."},
  {id:"service-outage",group:"Interruptions",label:"Service unavailable",state:"funded",description:"Saved operation and chat survive an outage."},
  {id:"outcome-unknown",group:"Interruptions",label:"Outcome unverified",state:"matched",description:"Pending evidence retains exact reservations."},
] as const satisfies readonly {id:string;group:string;label:string;state:Trade["state"];description:string;makerOnly?:boolean}[];
export type SceneID = typeof LAB_SCENES[number]["id"];
export type TraderRole = Trade["maker_role"];
export const VIEWPORTS = {phone:{label:"Phone",width:390,height:844},small:{label:"Small phone",width:320,height:740},tablet:{label:"Tablet",width:768,height:1024},desktop:{label:"Desktop",width:1440,height:900}} as const;
export type Viewport = keyof typeof VIEWPORTS;
export const LAB_SURFACES={market:"Market",offers:"Your offers",progress:"In progress",room:"Trade room",history:"Trade history",wallet:"Wallet activity",templates:"Offer templates",arbitration:"Ruling review",backups:"Backup status",updates:"Trade updates"} as const;
export const LAB_SCENARIOS={loaded:"Loaded",empty:"Empty",loading:"Loading",unknown:"Unknown action",failed:"Action refused",taken:"Taken before pause",stale:"Stale taker review",retired:"Retired provider key",paused:"All paused",mixed:"Mixed history"} as const;
export type LabSelection = {scene:SceneID;viewer:TraderRole;maker:TraderRole;viewport:Viewport;surface:keyof typeof LAB_SURFACES;scenario:keyof typeof LAB_SCENARIOS;seed:string;count:0|5|50|250};
export const LAB_DEFAULTS={surface:"room",scenario:"loaded",seed:"arket",count:5} as const;
export const LAB_TIME=Date.UTC(2026,10,14,12);

export const sceneInfo = (id:SceneID) => LAB_SCENES.find(scene=>scene.id===id)!;
export function normalizeSelection(value:LabSelection):LabSelection {
  return value.surface==="room"&&"makerOnly" in sceneInfo(value.scene)?{...value,viewer:value.maker}:value;
}
export function readSelection(search:string):LabSelection {
  const query=new URLSearchParams(search),scene=query.get("state"),viewport=query.get("viewport");
  const surface=query.get("surface"),scenario=query.get("scenario"),count=Number(query.get("count")??5);
  return normalizeSelection({
    surface:surface&&Object.hasOwn(LAB_SURFACES,surface)?surface as LabSelection["surface"]:"room",
    scenario:scenario&&Object.hasOwn(LAB_SCENARIOS,scenario)?scenario as LabSelection["scenario"]:"loaded",
    seed:(query.get("seed")??"arket").replace(/[^a-zA-Z0-9_-]/g,"").slice(0,24)||"arket",
    count:[0,5,50,250].includes(count)?count as LabSelection["count"]:5,
    scene:LAB_SCENES.some(item=>item.id===scene)?scene as SceneID:"draft",
    viewer:query.get("viewer")==="seller"?"seller":"buyer",
    maker:query.get("maker")==="seller"?"seller":"buyer",
    viewport:viewport&&Object.hasOwn(VIEWPORTS,viewport)?viewport as Viewport:(globalThis.innerWidth??1100)<700?"phone":"desktop",
  });
}
export function selectionQuery(value:LabSelection) {
  return new URLSearchParams({state:value.scene,viewer:value.viewer,maker:value.maker,viewport:value.viewport,surface:value.surface,scenario:value.scenario,seed:value.seed,count:String(value.count)});
}

const publicKey = (n:number) => hex(schnorr.getPublicKey(new Uint8Array(32).fill(n)));
const person = (n:number):Participant => ({actor:publicKey(n),key:publicKey(n+2),chat:publicKey(n+4),payoutKey:publicKey(n+6),address:"lab-preview-not-a-payment-address",bitcoinAddress:"lab-preview-not-a-payment-address",appearance:String(n).repeat(64)});
const LAB_PEOPLE = {buyer:person(1),seller:person(2)};
const rateKey=new Uint8Array(32).fill(9);
export function labRate(currency="USD",now=Date.now(),value="100000"):ExchangeRate {
  const rate:ExchangeRate={currency,rate:value,as_of:new Date(now).toISOString(),source:"market",signature:""};
  rate.signature=hex(schnorr.sign(sha256(rateBytes(rate)),rateKey,new Uint8Array(32)));
  return rate;
}
export function labCommand(action:SignedTradeCommand["command"]["action"],actor:string,payload:unknown={}):SignedTradeCommand {
  return {command:{command_id:`lab-${action}`,trade_id:"lab-only-334772",actor,expected_revision:"1",network:NETWORK,coordinator:COORDINATOR,action,payload:JSON.stringify(payload)},signature:"preview-only-not-an-authorization"};
}
export function labFixture(selection:Pick<LabSelection,"scene"|"maker"|"viewer">&Partial<Pick<LabSelection,"scenario">>,now=LAB_TIME,rate=labRate("USD",now)) {
  const scene=sceneInfo(selection.scene),maker=LAB_PEOPLE[selection.maker],taker=LAB_PEOPLE[selection.maker==="buyer"?"seller":"buyer"],actor=LAB_PEOPLE[selection.viewer].actor;
  const unmatched=["draft","listed","paused","withdrawing","withdrawn"].includes(scene.state);
  const mixed=selection.scene==="mixed-offer";
  if(mixed)rate=labRate("EUR",now);
  const paymentOptions:TradeDetails["paymentOptions"]=mixed?[
    {method:"sepa-instant",class:"instant",seconds:21600},{method:"sepa",class:"regular",seconds:172800},{method:"swift",class:"slow",seconds:259200}
  ]:[{method:"ach",class:"regular",seconds:86400}];
  const window=paymentOptions[0].seconds,fundingWindow=labOfferPolicy.fundingWindows[mixed?"instant":"regular"].default;
  const noShow=["maker-absent","bond-pending","bond-settled"].includes(selection.scene);
  const matchedAt=Math.floor(now/1000)-(noShow?fundingWindow+600:600);
  const d:TradeDetails={reserve:labOfferPolicy.escrowReserve,minimumFiat:"10000",paymentOptions,...(mixed?{swift:{currency:"EUR",route:"EUR wire",hours:72}}:{}),publicDuration:86400,draftExpiresAt:Math.floor(now/1000)+1800,...(scene.state!=="draft"?{publicUntil:Math.floor(now/1000)+86400}:{}),paymentMethod:paymentOptions[0].method,latestMatchAt:unmatched?Math.floor(now/1000)+86400+1800:matchedAt+(selection.scene==="bond-settled"?300:86400),directFunding:{fundingWindow,...(selection.maker==="buyer"?{autoPairBuyer:true}:{})},rate,generation:"lab-not-a-funding-generation",maker,...(!unmatched?{taker,acceptedRate:rate,matchedAt,deadline:matchedAt+window,fundingDeadline:matchedAt+fundingWindow,takerConsent:labCommand("match",taker.actor),...(!noShow&&selection.scene!=="partial-refund"&&(scene.state!=="matched"||selection.scene==="seller-funded")?{makerBondPaired:true as const}:{})}:{}),arbiter:hex(schnorr.getPublicKey(rateKey)),operator:publicKey(10),feeAddress:"lab-not-a-fee-address",delay:4096,locks:[],makerConsent:labCommand("draft",maker.actor)};
  if(selection.scene==="funding-pending"||selection.scene==="outcome-unknown")d.funding={[actor]:{operation:"lab-saved-deposit",locks:[]}};
  if(scene.state==="withdrawing"||scene.state==="withdrawn")d.outcome="withdrawal";
  if(scene.state==="withdrawing"&&selection.scenario==="stale"){
    const at=Math.floor(now/1000)-1200;
    d.latestMatchAt=at-fundingWindow;
    d.publicUntil=d.latestMatchAt-1800;
    d.expiryReturn={at,operation:"lab-expiry",arkTx:"lab-only",checkpoint:"lab-only",timelockRetryAt:at+1800};
  }
  if(scene.state==="cancelling"){
    const requester=selection.scene==="cancel-requested"?actor:(actor===maker.actor?taker:maker).actor;
    d.cancellation=labCommand("cancel",requester);d.cancellationState="funded";
  }
  if(scene.state==="refunding"||scene.state==="refunded")d.outcome="refund";
  if(scene.state==="matched")delete d.deadline;
  if(scene.state==="payment_sent")d.paymentReport=labCommand("paid",LAB_PEOPLE.buyer.actor);
  if(selection.scene==="early-cancelled"||selection.scene==="early-returned"){
    delete d.deadline;d.outcome="early_refund";
    const consent=labCommand("cancel_early",maker.actor,{previousState:"matched"});
    const payout={signedArkTx:"lab-only",pendingProof:"lab-only",checkpointTxs:[]};
    d.earlyCancellation={consent,returns:{[maker.actor]:{consent,payout,observed:"lab-observed-penalty"}}};
    if(selection.scene==="early-returned")d.earlyCancellation.returns[taker.actor]={consent:labCommand("return_cancelled",taker.actor),payout,observed:"lab-observed-return"};
  }
  if(selection.scene==="urgent")d.deadline=Math.floor(now/1000)+300;
  if(selection.scene==="expired"||selection.scene==="expired-payment-sent")d.deadline=Math.floor(now/1000)-60;
  if(d.deadline){
    d.paymentReadyAt=d.deadline-window;
    if(d.matchedAt&&d.paymentReadyAt<d.matchedAt){
      d.matchedAt=d.paymentReadyAt;
      d.fundingDeadline=d.matchedAt+fundingWindow;
    }
  }
  if(noShow&&scene.state!=="matched"){
    delete d.deadline;delete d.paymentReadyAt;
    d.outcome="early_refund";
    const consent=labCommand("cancel_early",taker.actor,{makerTimeout:true});
    d.earlyCancellation={makerTimeout:true,consent,returns:{[taker.actor]:{consent,payout:{signedArkTx:"lab-only",pendingProof:"lab-only",checkpointTxs:[]},observed:"lab-taker-return"}},
      penalty:{at:d.latestMatchAt!+fundingWindow,operation:"lab-maker-penalty",arkTx:"lab-only",checkpoint:"lab-only",observed:selection.scene==="bond-settled"}};
  }
  if(["disputed","adjudicating","resolved"].includes(scene.state)){
    d.dispute=labCommand("dispute",LAB_PEOPLE.buyer.actor);d.outcome="dispute";
    d.statementDeadline=Math.floor(now/1000)+(selection.scenario==="stale"?-60:23*3600+42*60);
    if(selection.scene!=="disputed")d.evidence={[actor]:labCommand("evidence",actor,{chatDisclosure:"all"})};
    if(["ruling-buyer","ruling-seller","adjudicating","resolved"].includes(selection.scene)){
      const signer=selection.scene==="ruling-seller"?"seller":"buyer";d.approvers=signer;
      if(["adjudicating","resolved"].includes(selection.scene))d.executor=signer;
      d.allocation=contributionRoles.map(role=>({role,...(selection.scene==="resolved"?{buyerBps:6000,sellerBps:3500,arbiterBps:500}:signer==="buyer"?{buyerBps:10000,sellerBps:0,arbiterBps:0}:{buyerBps:0,sellerBps:10000,arbiterBps:0})}));
      d.ruling=labCommand("ruling",d.arbiter,{allocation:d.allocation,approvers:d.approvers});
    }
  }
  const trade:Trade={id:"lab-only-334772",revision:"1",state:scene.state,maker_role:selection.maker,maker:maker.actor,...(!unmatched?{taker:taker.actor}:{}),principal_sats:"100000",minimum_sats:"100000",maximum_sats:"100000",maximum_fiat_minor:"10000",trade_window:window,fiat_currency:rate.currency,fiat_minor:"10000",policy_id:POLICY,maker_bond_sats:"5000",taker_bond_sats:"5000",maker_fee_sats:"500",taker_fee_sats:"1000",fixture:true,details:JSON.stringify(d)};
  if(scene.state==="completed") trade.event_at=new Date(now).toISOString();
  const roles:TradeDetails["locks"][number]["role"][]=scene.state==="draft"?[]:unmatched?["maker_bond"]:["maker_bond","taker_bond"];
  d.locks=roles.map((role,i)=>({role,txid:String(i+1).repeat(64),vout:0,value:lockValue(trade,d,role),script:"00"}));
  const retired=unmatched&&selection.scenario==="retired";
  if(retired)d.operator=CHAIN.retiredSigners[0].slice(2);
  trade.details=JSON.stringify(d);
  const state:WalletState={status:"unlocked",connected:true,sessionActor:actor,accountID:"lab-account",availableSats:retired||selection.scene==="insufficient-funds"?"1000":"500000"};
  if(d.funding)state.tradeFeedback={[trade.id]:{id:trade.id,pending:true,funding:true,stage:selection.scene==="outcome-unknown"
    ?"Waiting for confirmation. Your funds are still reserved."
    :selection.viewer==="seller"?"Locking your Bitcoin and deposit…":"Locking your deposit…"}};
  if(selection.scene==="matched"&&selection.scenario==="failed")state.tradeFeedback={[trade.id]:{id:trade.id,stage:"Offer accepted",pending:false,funding:true,error:"Your offer was accepted. Continue the saved contribution when the wallet reconnects."}};
  return {trade,state,actor};
}

export function labMessages(trade:Trade) {
  const d=details(trade);
  const seller=trade.maker_role==="seller"?d.maker:d.taker,buyer=trade.maker_role==="buyer"?d.maker:d.taker;
  if(trade.state==="matched")return [];
  return [
    {id:"lab-instructions",actor:seller?.actor??d.maker.actor,text:`The agreed amount is ${fiat(trade.fiat_minor,trade.fiat_currency)} ${trade.fiat_currency}. Please use the reference from our trade.`,pending:false},
    {id:"lab-reply",actor:buyer?.actor??d.maker.actor,text:"I’ll use that reference and let you know when I’ve sent the payment.",pending:false},
  ].filter(message=>d.taker||message.actor===trade.maker);
}
