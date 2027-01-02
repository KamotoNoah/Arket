import {type Snapshot,type Trade} from "../web/src/protocol";
import {digest} from "../web/src/service";
import {currencyMinor,minorText,satsForFiat,type ExchangeRate} from "../web/src/trade/catalog";
import {sendChat} from "../web/src/trade/chat-delivery";
import {fetchRate,request} from "../web/src/trade/client";
import {details,roleOf,selectTradeAmount,verifyTradeConsent} from "../web/src/trade/model";
import {personaGrants} from "../web/src/trade/persona-grants";
import {savedOfferChange,type AvailabilityState} from "../web/src/trade/offer-actions";
import {freshRate,takeRateUsable,verifyRate} from "../web/src/trade/rates";
import {captureTradeReview,depositTerms,tradeReviewIsCurrent} from "../web/src/trade/signing";
import {contributionOwner,depositSats,makerFeeSats} from "../web/src/trade/terms";
import {closedTrade} from "../web/src/trade/view";
import {hasBothEscrowLocks,paymentConflict,rotationTarget} from "../web/src/trade/lifecycle";
import {freshPersonaAppearance} from "../web/src/ui/animals/identity.mjs";
import {syncThroughPairing} from "../web/src/wallet/buyer-sync";
import {wallet} from "../web/src/wallet/client";
import {checkInstructions} from "../web/src/wallet/payment-instructions";
import type {ChatResult,TradeActionRequest,WalletState} from "../web/src/wallet/types";
import {draftTerms,room as roomView,signing,summary,takeRecoveries} from "./market-view";
import {listenForTrade} from "./trade-wait";

type Args=Record<string,string>;

function room(trade:Trade,actor:string,now=Date.now(),availability?:AvailabilityState){
  return roomView(trade,actor,now,availability,wallet.snapshot().escrowConflicts);
}

export async function participantPage(args:Args,session:string,activity?:Promise<Snapshot|undefined>){
  const [{tradeIDs=[],pendingTradeIDs=[],pendingAvailability},recent]=await Promise.all([wallet.tradeIDs(),activity]);
  const history=args.history==="true";
  const ids=tradeIDs.filter(id=>!args.after||id>args.after).sort();
  // Trade lists have their own membership cursor. Activity uses a transfer
  // cursor and must keep checking older memberships for active locks.
  const grant=activity?ids:ids.slice(0,50);
  const through=ids.length>grant.length?grant.at(-1):undefined;
  const pending=new Set(pendingTradeIDs);
  // The account read already supplies these final receipts. A withdrawn
  // offer can be relisted, and pending commands always need a fresh grant.
  const final=new Set(recent?.trades.filter(t=>closedTrade(t)&&t.state!=="withdrawn").map(t=>t.id));
  const actors=new Map<string,string>();
  // Keep accessible trades visible if a single saved identity cannot be granted.
  const current=()=>wallet.snapshot().sessionActor===session;
  let unavailableTradeIDs:string[]=[];
  const grants=personaGrants({
    current,authorize:id=>wallet.authorizeTrade(id,session),
    accepted:batch=>batch.forEach((actor,id)=>actors.set(id,actor)),
    failures:errors=>{unavailableTradeIDs=[...errors.keys()];},
  });
  await grants.request(grant.filter(id=>pending.has(id)||!final.has(id))
    .sort((a,b)=>Number(pending.has(b))-Number(pending.has(a))));
  if(!current())throw new Error("Wallet session changed.");
  async function snapshot(after?:string){
    const page=await request<Snapshot>("snapshot",{listed:false,history,after,through:history?through:undefined});
    if(page.next&&(page.next!==page.trades.at(-1)?.id||after&&page.next<=after))
      throw new Error("Invalid trade page boundary.");
    return page;
  }
  const trades:Trade[]=[];
  let next=through,page=actors.size?await snapshot(args.after):undefined;
  // A session can retain grants outside this membership window. Never let
  // those rows or the coordinator's cursor skip the next saved membership.
  for(let remaining=ids.length;page;remaining--){
    trades.push(...page.trades.filter(t=>actors.has(t.id)));
    next=page.next&&(!through||page.next<through)?page.next:through;
    // Activity has no trade cursor of its own. Follow byte and row cuts with
    // the same grants, keeping earlier rows and a partial result on failure.
    if(!activity||!next||!remaining)break;
    page=await snapshot(next).catch(()=>undefined);
  }
  return {trades,actors,next,pendingTradeIDs,pendingAvailability,
    ...(unavailableTradeIDs.length?{partial:true,unavailableTradeIDs,notice:"Some saved trades could not be authorized. Retry this page."}:{})};
}

// Quotes and binding fields stay in the command host. Confirmations fetch the
// current trade again, including signed terms, even if the revision is unchanged.
function approval(op:string,args:Args,session:string,view:object,trade?:Trade,extra:Args={}){
  const review={action:op,...view};
  const check=digest(JSON.stringify([session,review,trade,extra]));
  if(args.confirm!=="true")return {review,bind:{...extra,marketCheck:check}};
  if(args.marketCheck!==check)throw new Error("The trade, session or quote changed. Review the current terms again.");
}

async function quote(currency:string,args:Args,authority?:string){
  const rate:ExchangeRate=args.confirm==="true"?JSON.parse(args.marketRate):await fetchRate(currency,new AbortController().signal);
  if(rate.currency!==currency||!freshRate(rate))throw new Error("Refresh the price and review again.");
  if(authority)verifyRate(rate,authority,true);
  return rate;
}

async function create(args:Args,session:string){
  const currency=args.currency.toUpperCase();
  const policy=await wallet.offerPolicy(true);
  const rate=await quote(currency,args);
  const appearance=args.appearance??freshPersonaAppearance();
  const t=draftTerms(args,policy,rate,appearance);
  const review=approval("offer.create",args,session,{
    effect:"Sign a draft. No deposit is locked until you publish it.",role:t.role,currency,
    minimum:minorText(t.minimumFiat,currency),amount:minorText(t.fiat,currency),
    minimumSats:t.minimum,sats:t.principal,rate:rate.rate,premium:(t.premiumBps??0)/100,
    depositSats:String(depositSats(BigInt(t.principal),t.economics)),maxFeeSats:String(makerFeeSats(BigInt(t.principal),t.economics)),
    duration:t.publicDuration,fundingWindow:t.fundingWindow,paymentOptions:t.paymentOptions,
    description:t.contractDescription,swift:t.swift,escrowReserve:t.reserve,economics:t.economics,
  },undefined,{appearance,marketRate:JSON.stringify(rate)});
  if(review)return review;
  const {trade}=await wallet.tradeStart(t);
  if(!trade)throw new Error("Draft status is unknown. Check trades before creating another offer.");
  return room(trade,trade.maker);
}

function sellerNote(args:Args,seller:boolean){
  if(args.instructions===undefined)return;
  if(!seller)throw new Error("Only a seller can attach payment instructions when funding a trade.");
  const note={text:args.instructions.trim(),remember:false};
  checkInstructions(note);
  return note;
}

function noteReview(note:TradeActionRequest["paymentInstructions"]){
  if(note)return {sendToBuyer:note.text,delivery:"Once escrow is ready and this wallet is unlocked, while the payment and chat windows are open."};
}

async function take(trade:Trade,actor:string,session:string,args:Args){
  const paymentInstructions=sellerNote(args,trade.maker_role==="buyer");
  const d=details(trade),method=args.method??(d.paymentOptions.length===1?d.paymentMethod:"");
  const option=d.paymentOptions.find(p=>p.method===method);
  if(!option)throw new Error("Select one of the listed payment methods.");
  if(!args.amount&&trade.maximum_fiat_minor!==d.minimumFiat)throw new Error("Choose a fiat amount in the offered range.");
  const fiat=args.amount?currencyMinor(args.amount,trade.fiat_currency):d.minimumFiat;
  const rate=await quote(trade.fiat_currency,args,d.arbiter);
  if(!takeRateUsable(rate))throw new Error("Wait for a newer quote and review again.");
  const selected=selectTradeAmount(trade,fiat,rate,d);
  const appearance=args.appearance??freshPersonaAppearance();
  const captured=captureTradeReview(selected,actor,session,{action:"match",offer:trade,choice:{method,appearance}});
  if(!tradeReviewIsCurrent(captured,trade,actor,session))throw new Error("Offer can no longer be taken.");
  const review=approval("offer.take",args,session,{
    ...summary(selected),role:trade.maker_role==="buyer"?"seller":"buyer",estimated:false,method,rate:rate.rate,
    paymentSeconds:option.seconds,chatSeconds:option.chatSeconds,swiftRoute:method==="swift"?d.swift?.route:undefined,
    automaticReturn:captured.jointTerms?
      "Return both contributions if joint funding settles without a match. Separate funding keeps the usual returns for a lost offer, early maker cancellation or missed funding deadline.":
      "Return my full contribution automatically if someone else accepts first, or if the maker cancels early or misses the funding deadline.",
    fundingWindow:d.directFunding.fundingWindow,acceptMakerInstructions:d.contractDescription,...signing(captured),...noteReview(paymentInstructions),
  },trade,{appearance,marketRate:JSON.stringify(rate)});
  if(review)return review;
  return act({action:"match",trade,paymentMethod:method,fiat,rate,appearance,...(paymentInstructions&&{paymentInstructions}),
    acceptedDescription:d.contractDescription?d.makerConsent.signature:undefined},actor);
}

async function perform(command:TradeActionRequest){
  const reply=await wallet.tradeAction(command);
  if(reply.availabilityFailure)throw new Error(reply.availabilityFailure);
  const saved=savedOfferChange(command.trade.id,reply.pendingAvailability);
  if(saved)throw new Error(`Check the saved result with offer ${saved.action} before changing the offer.`);
  // A saved receipt may predate the current trade, including a later match.
  if(reply.trade)return command.retryRevision!==undefined&&BigInt(reply.trade.revision)<BigInt(command.trade.revision)?command.trade:reply.trade;
  // An unchanged sync intentionally omits the trade in the worker reply.
  if(command.action==="sync")return command.trade;
  throw new Error("Result is pending. Check trades before retrying.");
}

async function act(command:TradeActionRequest,actor:string,availability?:AvailabilityState){
  const latest=await perform(command);
  // A returned or refused contribution leaves the original listing in the
  // reply. It grants no membership and must not invite another take.
  if(command.action==="match"&&!roleOf(latest,actor)){
    const recovery=takeRecoveries(wallet.snapshot())?.find(item=>item.id===command.trade.id);
    if(recovery)return recovery;
    throw new Error("Check wallet status and history before trying to take this offer again.");
  }
  return room(latest,actor,Date.now(),command.action===availability?.action?undefined:availability);
}

async function caseChat(trade:Trade,after?:string,text?:string){
  const page=await wallet.caseChat(trade,after,text?{id:crypto.randomUUID(),text}:undefined);
  return {id:trade.id,...page,cursor:page.messages.at(-1)?.id??after,actions:page.closed?[]:["trade.reply"]};
}

// A chat command is durably queued before delivery. Give one-shot processes a
// chance to receive the ack, and distinguish a saved message from delivery.
async function message(trade:Trade,text:string){
  const delivery=await sendChat(wallet,trade,text);
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
    const result=await new Promise<ChatResult|undefined>(resolve=>{
      timer=setTimeout(()=>resolve(undefined),20_000);
      delivery.onResult(resolve);
    });
    if(result?.status==="refused")throw new Error(result.message);
    return {id:trade.id,messageID:delivery.id,status:result?.status==="delivered"?"sent":"pending",actions:["trade.chat"]};
  }finally{delivery.stop();clearTimeout(timer);}
}

const operations={
  "offer.publish":"publish","offer.pause":"pause","offer.resume":"resume","offer.discard":"discard",
  "offer.withdraw":"withdraw","offer.renew":"renew_offer","trade.lock":"lock","trade.sync":"sync",
  "trade.paid":"paid","trade.release":"release","trade.cancel":"cancel","trade.refund":"refund",
  "trade.decline":"decline","trade.retract":"retract","trade.accept-ruling":"accept_ruling",
  "trade.dispute":"dispute","trade.cancel-early":"cancel_early","trade.return-cancelled":"return_cancelled",
  "trade.close-funding":"cancel_early",
} as const satisfies Record<string,TradeActionRequest["action"]>;

async function execute(op:string,args:Args,session:string,trade:Trade,actor:string,availability?:AvailabilityState,availableSats?:string){
  const action=operations[op as keyof typeof operations];
  const d=details(trade),base={...summary(trade,actor,d),description:d.contractDescription};
  if(action==="renew_offer"){
    const rate=await quote(trade.fiat_currency,args,d.arbiter);
    const principal=satsForFiat(trade.maximum_fiat_minor!,rate,d.premiumBps);
    const newDepositSats=String(depositSats(BigInt(principal),trade.economics));
    if(trade.state!=="withdrawn"&&newDepositSats!==trade.maker_bond_sats)
      throw new Error("The new price changes your deposit. Withdraw it before renewing at this price.");
    const review=approval(op,args,session,{...base,rate:rate.rate,newSats:principal,duration:d.publicDuration,
      newDepositSats,depositTerms:depositTerms("maker",trade.economics),fundingWindow:d.directFunding.fundingWindow,
      effect:trade.state==="withdrawn"?"Lock a new deposit and renew.":"Roll the existing deposit into the new offer."},
      trade,{marketRate:JSON.stringify(rate)});
    if(review)return review;
    return act({action,trade,rate},actor);
  }
  if(action==="sync"||action==="pause"||action==="resume"||action==="discard"||action==="decline"||action==="retract"){
    const retryRevision=availability?.action===action?availability.retryRevision:undefined;
    const effect=retryRevision!==undefined?`Check the saved ${action} command from revision ${retryRevision}.`:
      action==="sync"?"Resume saved work, including authorized funding, buyer payout approval and settlement.":undefined;
    const review=approval(op,args,session,{...base,effect,retryRevision},trade);
    if(review)return review;
    if(action==="sync"){
      const latest=await syncThroughPairing(trade,actor,d,{
        current:()=>wallet.snapshot().sessionActor===session,
        sync:value=>perform({trade:value,action}),
        observe:async pending=>{
          if(trade.event_seq)await listenForTrade(trade.id,trade.event_seq,10,{afterRevision:pending.revision});
          return request<Trade>("trade",{id:trade.id});
        },
      });
      return room(latest,actor,Date.now(),availability);
    }
    return act({trade,action,retryRevision},actor,availability);
  }
  const captured=captureTradeReview(trade,actor,session,{action,automatic:args.automatic!=="false",availableSats});
  if(!tradeReviewIsCurrent(captured,trade,actor,session))throw new Error("Trade changed. Review it again.");
  const paymentInstructions=sellerNote(args,action==="lock"&&roleOf(trade,actor)==="seller");
  const {autoPairLimitSats}=captured;
  if(args.automatic==="true"&&!autoPairLimitSats)throw new Error("Automatic approval requires a new buy offer or a fixed-amount sell offer.");
  const review=approval(op,args,session,{
    ...base,...signing(captured),...noteReview(paymentInstructions),paymentOptions:d.paymentOptions,fundingWindow:d.directFunding.fundingWindow,
    duration:d.publicDuration,deadline:d.deadline,
    check:action==="paid"?"Only confirm after actually sending the fiat payment.":
      action==="release"?"Only confirm after independently verifying full receipt of fiat.":
      action==="refund"?"Only agree if no payment is owed.":undefined,
  },trade);
  if(review)return review;
  return act({trade,action,fundingClosure:captured.earlyReturn?.kind==="closure",
    ...(autoPairLimitSats&&{autoPairLimitSats}),...(captured.deferSale&&{deferSale:true}),...(paymentInstructions&&{paymentInstructions})},actor,availability);
}

// Use the chat admission check alone. Never fetch or return chat content
// and show outpoints only with a wallet check for this exact escrow.
async function escrow(trade:Trade,state:()=>WalletState){
  const d=details(trade),sellerMaker=trade.maker_role==="seller";
  const agreed={id:trade.id,state:trade.state,actions:["trade.show"],saleSats:trade.principal_sats,
    sellerDepositSats:sellerMaker?trade.maker_bond_sats:trade.taker_bond_sats,
    buyerDepositSats:sellerMaker?trade.taker_bond_sats:trade.maker_bond_sats};
  if(trade.state==="matched"||!d.makerBondPaired||!hasBothEscrowLocks(d))
    return {...agreed,status:"Payment is not open yet."};
  const conflict=()=>paymentConflict(trade,d,state().escrowConflicts);
  const check=!d.dispute&&!rotationTarget(d)&&!conflict()&&(await wallet.tradeChat(trade,undefined,true)).escrowCheck;
  const warning=conflict();
  if(warning||!check||check.expiresAt&&Date.now()>=check.expiresAt*1000||d.escrowExpiresAt&&Date.now()>=d.escrowExpiresAt*1000)
    return {...agreed,status:warning??"Agreed amounts only. No current wallet check is available."};
  return {...agreed,checkedAt:check.at,expiresAt:check.expiresAt,
    signingRule:"Two of buyer, seller and arbitrator. The Ark provider also signs online.",
    outputs:d.locks.map(lock=>({owner:contributionOwner(lock.role,trade.maker_role),sats:String(lock.value),outpoint:lock.txid+":"+lock.vout})),
    ...(d.readinessProof&&{renewals:[d.readinessProof,...(d.renewalHistory??[]).map(item=>item.proof)].map(p=>({renewedAt:p.refreshedAt}))})};
}

export async function market(op:string,args:Args,state:()=>WalletState):Promise<unknown>{
  const current=state(),session=current.sessionActor;
  if(!session)throw new Error("Unlock a wallet first.");
  // A losing taker cannot read the winning participants' trade. Recovery
  // feedback can already be available or arrive during wallet preparation.
  const recovery=(s:WalletState)=>op==="trade.show"&&s.sessionActor===session&&takeRecoveries(s)?.find(item=>item.id===args.id);
  const saved=recovery(current);
  if(saved)return saved;
  await wallet.prepareMarketplace();
  const resumed=recovery(state());
  if(resumed)return resumed;
  await request("authenticate",{public_key:session});
  if(op==="trades"){
    const {trades,actors,...page}=await participantPage(args,session);
    return {items:trades.map(t=>summary(t,actors.get(t.id))),...page};
  }
  if(op==="offer.create")return create(args,session);
  const {id}=args;
  const trade=await request<Trade>(op==="offer.take"?"listing":"trade",{id});
  if(trade.id!==id)throw new Error("Trade identifier mismatch.");
  verifyTradeConsent(trade);
  const {actor,pendingAvailability}=await wallet.tradeIdentity(id,trade.maker);
  if(op==="offer.take")return take(trade,actor,session,args);
  if(!roleOf(trade,actor))throw new Error("This wallet is not a participant.");
  const availability=savedOfferChange(id,pendingAvailability);
  const view=room(trade,actor,Date.now(),availability);
  if(op==="trade.show"){
    // A recipient may first reconnect after settlement. Hand the verified
    // record to the existing recovery and reputation owners.
    if(closedTrade(trade,actor))await wallet.tradeObserved(trade);
    return view;
  }
  if(op!=="trade.sync"&&!view.actions.includes(op))throw new Error("This action is unavailable. Check trade show for the current actions.");
  if(op==="trade.escrow")return escrow(trade,state);
  if(op==="trade.chat"){
    const terms=details(trade),frozen=!!terms.dispute;
    const {messages=[],chatReads}=await wallet.tradeChat(trade,frozen?undefined:args.after);
    const read=new Set(state().readReceipts!==false?chatReads?.read:[]);
    const warning=paymentConflict(trade,terms,state().escrowConflicts);
    return {id,frozen,...(warning&&{warning}),cursor:frozen?undefined:messages.findLast(m=>!m.pending)?.id??args.after,
      messages:messages.map(m=>({id:m.id,author:m.actor===actor?"trader":"peer",text:m.text,pending:m.pending,
        ...(m.actor===actor&&!frozen&&{status:m.pending?"pending":read.has(m.id)?"read":"sent"})})),
      actions:view.actions.filter(a=>a==="trade.message")};
  }
  if(op==="trade.case")return caseChat(trade,args.after);
  if(op==="trade.message"||op==="trade.reply"||op==="trade.evidence"){
    const disclosure=args.disclosure??"none",text=args.text.trim();
    if(disclosure!=="none"&&disclosure!=="all")throw new Error("Use none or all for disclosure.");
    if(!text)throw new Error("Enter a non-empty message.");
    if(op==="trade.reply"&&new TextEncoder().encode(text).length>2000)throw new Error("Use up to 2,000 bytes for a private reply.");
    if(text.length>(op==="trade.evidence"?4000:2000))throw new Error("Message exceeds the conversation limit.");
    const review=approval(op,args,session,{id,text,to:op==="trade.message"?"peer":"arbiter",
      effect:op==="trade.evidence"?"Submit your statement. You cannot replace it later.":undefined,
      shareChat:op==="trade.evidence"?disclosure:undefined},trade);
    if(review)return review;
    if(op==="trade.message")return message(trade,text);
    if(op==="trade.reply")return caseChat(trade,undefined,text);
    const result=await wallet.tradeEvidence(trade,text,disclosure);
    if(!result.trade)throw new Error("Check your statement in trade show before trying again.");
    return room(result.trade,actor,Date.now(),availability);
  }
  if(op==="trade.renew-escrow"){
    const review=approval(op,args,session,{id,effect:"Check and apply a free escrow renewal. Any wallet fee requires further approval."},trade);
    if(review)return review;
    const result=await wallet.escrowRenewal(trade,args.renewalID);
    if(result.renewalFeeReview){
      const {id:renewalID,fee,change}=result.renewalFeeReview;
      return {review:{action:op,id,feeSats:fee,changeSats:change,
        effect:trade.state==="adjudicating"?"Renew escrow and replace the accepted payout.":"Renew escrow using the quoted wallet fee."},
        bind:{marketCheck:args.marketCheck,renewalID}};
    }
    return result.trade?room(result.trade,actor,Date.now(),availability):{...view,renewal:"No renewal needed."};
  }
  return execute(op,args,session,trade,actor,availability,state().availableSats);
}
