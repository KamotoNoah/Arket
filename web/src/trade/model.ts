import {ed25519} from "@noble/curves/ed25519.js";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {
  ArkAddress, DefaultVtxo, deriveDescriptorLeafPubKey,
  Intent, OperatorKeyTweak, setArkPsbtField,
  MultisigTapscript,
  P2A,
  Transaction,
  buildOffchainTx,
  matchServerCheckpoints,
  verifyTapscriptSignatures,
  type ExtendedVirtualCoin,
  type Wallet,
} from "@arkade-os/sdk";
import {escrowContract, type EscrowBinding} from "../wallet/contracts";
import {
  financialPSBT,
  selectedInputs,
  verifySubmissionResponse,
  withholdCheckpoints,
  type PendingTx,
  type Submit,
} from "../wallet/psbt";
import {POLICY,NETWORK,COORDINATOR,hex,unhex,type Trade} from "../protocol";
import {releaseIdentity} from "../release";
import {CHAIN} from "../deployment";
import type {components} from "../api.gen";
import {ESCROW_RESERVE,paymentTiming,paymentWindowCap,type SWIFTProfile} from "./payment-timing";
import {allocateContributions,contributionOwner,depositSats,settlementOutputs,makerFeeSats,takerFeeSats,takeAmountIssue,MAX_PRINCIPAL,MIN_PUBLIC_DURATION,MIN_PRINCIPAL,MIN_WINDOW,validFundingWindow,type Allocation} from "./terms";

import {currencyInfo,paymentMethod,validPaymentMethods,validContractDescription,satsForFiat,type ExchangeRate} from "./catalog";
import {verifyRate} from "./rates";
import {participantRole,readTradeDetails} from "./lifecycle";
export type TradeCommand=components["schemas"]["TradeCommand"];
export type SignedTradeCommand=components["schemas"]["SignedTradeCommand"];
export type DirectFundingTerms=components["schemas"]["DirectFundingTerms"];
export type TakeTerms=components["schemas"]["TakeTerms"];
export type Payout=Submit&{pendingProof:string};
export type RulingApprovers="buyer"|"seller"|"either";
export const approverRoles=(choice?:RulingApprovers):("buyer"|"seller")[]=>choice==="either"?["buyer","seller"]:choice==="buyer"||choice==="seller"?[choice]:[];
export type TradeMember={protocol:"arket.market.v1";coordinator:{network:typeof NETWORK;authority:string};
  id:string;generation:string;actor:string;address:string;type?:"default"|"delegate";descriptor:string;params:Record<string,string>};
export type Participant={actor:string;key:string;chat:string;address:string;bitcoinAddress:string;appearance?:string};
// Both records contain only scalar JSON fields. The signature covers the
// original command bytes, while stored JSON objects can reorder their keys.
export function sameSignedFields(left:unknown,right:unknown):boolean{
  if(left===right)return true;
  if(!left||!right||typeof left!=="object"||typeof right!=="object"||Array.isArray(left)||Array.isArray(right))return false;
  const keys=Object.keys(left);
  return keys.length===Object.keys(right).length&&keys.every(key=>
    Object.hasOwn(right,key)&&Reflect.get(left,key)===Reflect.get(right,key));
}

export type LockedOutput={role:EscrowBinding["role"];txid:string;vout:number;value:number;script:string};
export function sameEscrowLocks(candidate: unknown, locks: readonly LockedOutput[]): boolean {
  return Array.isArray(candidate) && candidate.length === locks.length &&
    locks.every(({role, txid, vout, value, script}, index) => {
      const lock = candidate[index];
      return lock?.role === role && lock.txid === txid && lock.vout === vout &&
        lock.value === value && lock.script === script;
    });
}
export type DisputeRefresh={proof:string;message:string;forfeits:string[];feeSats?:number};
export type EscrowRenewalSponsor={coin:ExtendedVirtualCoin;script:string;feeSats:number};
export type DisputeRefreshProof={commitmentTxid:string;locks:LockedOutput[];refreshedAt:number;signature:string};
// The coordinator's JSON field names are checked against this recorded shape.
// Settlement plans may attach their own transient choices below.
type RecordedTradeDetails={latestMatchAt?:number;paymentOptions?:import("./payment-timing").PaymentOption[];reserve?:number;swift?:SWIFTProfile;escrowExpiresAt?:number;followUpAt?:number;followUpFlaggedAt?:number;contractDescription?:string;minimumFiat:string;premiumBps?:number;window?:number;directFunding?:DirectFundingTerms;fundingDeadline?:number;
  // The one payment clock: stamped by the verified payout transition that
  // first funds the trade, never by matching, reload or configuration.
  paymentReadyAt?:number;deadline?:number;
  timingProof?:{method?:string;sendBy?:number;window:number;readyAt:number;deadline:number;signature:string};
  matchedAt?:number;
  matchProof?:{window:number;matchedAt:number;signature:string};
  paymentMethods:string[];publicDuration:number;publicUntil?:number;draftExpiresAt?:number;discardedAt?:number;
  makerStanding?:string;takerStanding?:string;paymentMethod:string;rate:ExchangeRate;acceptedRate?:ExchangeRate;generation:string;maker:Participant;taker?:Participant;arbiter:string;operator:string;
  makerBondPaired?:true;pairingConsent?:SignedTradeCommand;
  bitcoin?:{handoff?:string;progress?:{stage:string;txid?:string;step:number;total:number};operation:string;digest:string;generation:string;ruling:string;preparation:string;wallet:string;parent:string;child:string;feeSats:number;feeRate:number;feeAddress:string;feeRoots:Record<string,string>;consent:SignedTradeCommand;
    ancestors?:{feeSats:number;children:string[];budget:{id:string;limit:number}};
    observed?:{txid:string;blockHash:string;height:number}[]};
  outcome?:"withdrawal"|"refund"|"dispute"|"pairing"|"early_refund";
  rollover?:{operation:string};
  expiryReturn?:{at:number;operation:string;arkTx:string;checkpoint:string;observed?:boolean};
  earlyCancellation?:{penalty?:{at:number;operation:string;arkTx:string;checkpoint:string;observed?:boolean};consent:SignedTradeCommand;sellerDefault?:true;makerTimeout?:true;returns:Record<string,{batch?:true;consent:SignedTradeCommand;payout:Payout;preparation?:PayoutPreparation;observed?:string}>};
  renewalHistory?:{consent:SignedTradeCommand;proof:DisputeRefreshProof}[];readinessProof?:DisputeRefreshProof;readinessRenewal?:SignedTradeCommand;dispute?:SignedTradeCommand;renewal?:SignedTradeCommand;refreshProof?:DisputeRefreshProof;disputeTranscript?:string[];disputeTranscriptDigest?:string;evidence?:Record<string,SignedTradeCommand>;priorRuling?:SignedTradeCommand;priorRulingConsent?:SignedTradeCommand;priorRulingSelection?:TradeDetails["rulingSelection"];ruling?:SignedTradeCommand;
  bitcoinRecoveryRuling?:string;approvers?:RulingApprovers;rulingSelection?:{consentDigest:string;signature:string};executor?:"buyer"|"seller";allocation?:Allocation;rulingConsents?:Record<string,SignedTradeCommand>;
  retiredCancellation?:SignedTradeCommand;cancellation?:SignedTradeCommand;refundConsent?:SignedTradeCommand;
  cancellationState?:"matched"|"funded"|"payment_sent";
  funding?:Record<string,{operation:string;locks:LockedOutput[]|null;admittedAt?:number}>;
  makerConsent:SignedTradeCommand;takerConsent?:SignedTradeCommand;
  releaseConsent?:SignedTradeCommand;
  feeIndex?:number;feeAddress:string;delay:number;locks:LockedOutput[];payout?:Payout;released?:Payout;
  preparation?:PayoutPreparation};
export type TradeDetails=RecordedTradeDetails&{sellerDefault?:true;makerTimeout?:true};
export type PayoutPreparation={response:PendingTx;checkpoints:string[]};

const settlementPlanBrand=Symbol("SettlementPlan");
export type SettlementPlan={
  readonly [settlementPlanBrand]:true;
  readonly id:string;
  readonly trade:Trade;
  readonly details:TradeDetails;
  readonly state:Trade["state"];
  readonly outcome:TradeDetails["outcome"];
  readonly locks:LockedOutput[];
  snapshot():Trade;
};
export type SettlementPlanOptions={
  state?:Trade["state"];
  outcome?:TradeDetails["outcome"];
  actor?:string;
  executor?:"buyer"|"seller";
  allocation?:Allocation;
  approvers?:RulingApprovers;
  locks?:LockedOutput[];
  released?:Payout;
  releaseConsent?:SignedTradeCommand;
  pairingConsent?:SignedTradeCommand;
  preparation?:PayoutPreparation;
  parsed?:TradeDetails;
};
export type TradeInput=Trade|SettlementPlan;
export function isSettlementPlan(value:unknown):value is SettlementPlan{
  return !!value&&typeof value==="object"&&settlementPlanBrand in value;
}
function tradeOf(value:TradeInput):Trade{
  return isSettlementPlan(value)?value.trade:value;
}
// A retained external authorization is evidence only, never an Ark plan.
export function retiredTradeHeld(trade:Trade){
  if(!trade.details)return false;
  const value=JSON.parse(trade.details) as {bitcoinReleaseChoice?:unknown;bitcoinTakeTiming?:unknown;
    directFunding?:{advancePairing?:boolean};earlyCancellation?:{sellerProtected?:boolean};funding?:Record<string,{boarding?:unknown;lightning?:unknown}>};
  return value.directFunding?.advancePairing===true||value.bitcoinReleaseChoice!==undefined||value.bitcoinTakeTiming!==undefined||value.earlyCancellation?.sellerProtected===true||
    Object.values(value.funding??{}).some(held=>held.boarding!==undefined||held.lightning!==undefined);
}
export const tradeMembershipRequired = "Financial trade membership must be recovered before continuing.";

export function currentEscrowRenewal(d: TradeDetails): boolean {
  if (!d.renewal) return false;
  const {locks} = JSON.parse(d.renewal.command.payload);
  return sameEscrowLocks(locks, d.locks);
}
export function quietPaymentEscrow(trade:Trade,d:TradeDetails){
  return !!d.paymentReadyAt&&!!d.readinessRenewal&&!d.outcome&&!d.dispute&&["funded","payment_sent","cancelling"].includes(trade.state);
}
// A prompt only depends on the displayed trade. Signing additionally
// requires verified executor consent and fresh wallet observations.
export function escrowRenewalPolicy(trade:Trade,d:TradeDetails,actor:string){
  const role=roleOf(trade,actor);
  const quiet=quietPaymentEscrow(trade,d);
  const disputed=trade.state==="disputed"&&!d.executor;
  const selected=trade.state==="adjudicating"&&!!role&&role===d.executor&&!!d.released&&
    !d.preparation&&!d.bitcoin&&!rulingUsesBitcoin(trade,d);
  return {
    quiet,
    prompt:!!role&&!!d.dispute&&(disputed&&!d.ruling||selected),
    get automatic(){
      return !currentEscrowRenewal(d)&&(disputed&&!!d.dispute&&!!d.refreshProof||quiet&&!!d.readinessProof);
    },
    get eligible(){return disputed||selected&&rulingConsent(trade,actor,d);},
  };
}
export function needsEscrowRenewal(trade:Trade,parsed?:TradeDetails):boolean{
  if(!trade.details||!["disputed","funded","payment_sent","cancelling"].includes(trade.state))return false;
  const d=parsed??details(trade);
  return escrowRenewalPolicy(trade,d,"").automatic;
}
export const details=(value:TradeInput):TradeDetails=>{
  if(isSettlementPlan(value))return value.details;
  return readTradeDetails(value);
};
export function settlementPlan(value:TradeInput,options?:SettlementPlanOptions):SettlementPlan{
  if(isSettlementPlan(value)&&!options)return value;
  const baseTrade=tradeOf(value),baseDetails=options?.parsed??details(value);
  const outcome=options&&"outcome" in options?options.outcome:baseDetails.outcome;
  let state=options?.state??(isSettlementPlan(value)?value.state:baseTrade.state);
  let nextDetails:TradeDetails;
  if(outcome==="early_refund"&&options?.actor!==undefined){
    const role=roleOf(baseTrade,options.actor);
    if(!role)throw new Error("Financial early return belongs to another trader.");
    if(baseDetails.earlyCancellation?.makerTimeout&&options.actor===baseTrade.maker)throw new Error("The maker deposit is reserved for the timeout claim.");
    const leg=baseDetails.earlyCancellation?.returns[options.actor];
    state=options?.state??"refunding";
    nextDetails={
      ...baseDetails,
      outcome:"early_refund",
      executor:role,
      locks:options.locks??(baseDetails.sellerDefault||baseDetails.earlyCancellation?.sellerDefault
        ?baseDetails.locks:baseDetails.locks.filter(lock=>binding(baseTrade,lock.role,baseDetails).owner===role)),
      payout:undefined,
      released:options.released??(leg?.batch?undefined:leg?.payout),
      releaseConsent:options.releaseConsent??leg?.consent,
      preparation:options.preparation??leg?.preparation,
    };
  }else if(outcome==="pairing"&&(options?.outcome==="pairing"||options?.locks!==undefined||options?.pairingConsent!==undefined)){
    nextDetails={
      ...baseDetails,
      outcome:"pairing",
      ...(options?.locks?{makerBondPaired:undefined,locks:options.locks}:{locks:baseDetails.locks.filter(lock=>lock.role==="maker_bond")}),
      ...(options?.pairingConsent?{pairingConsent:options.pairingConsent}:{}),
    };
  }else if(options){
    nextDetails={
      ...baseDetails,
      ...("outcome" in options?{outcome:options.outcome}:{}),
      ...(options.allocation!==undefined?{allocation:options.allocation}:{}),
      ...(options.approvers!==undefined?{approvers:options.approvers}:{}),
      ...(options.executor!==undefined?{executor:options.executor}:{}),
      ...(options.locks!==undefined?{locks:options.locks}:{}),
      ...(options.released!==undefined?{released:options.released}:{}),
      ...(options.releaseConsent!==undefined?{releaseConsent:options.releaseConsent}:{}),
      ...(options.pairingConsent!==undefined?{pairingConsent:options.pairingConsent}:{}),
      ...(options.preparation!==undefined?{preparation:options.preparation}:{}),
    };
  }else{
    nextDetails=baseDetails;
  }
  let cachedSnapshot:Trade|undefined;
  const tradeRef=state===baseTrade.state?baseTrade:{...baseTrade,state};
  return {
    [settlementPlanBrand]:true,
    id:tradeRef.id,
    trade:tradeRef,
    details:nextDetails,
    state,
    outcome:nextDetails.outcome,
    locks:nextDetails.locks,
    snapshot(){
      return cachedSnapshot??={...tradeRef,details:JSON.stringify(nextDetails)};
    },
  };
}
export function bondPairingTrade(trade:Trade,parsed?:TradeDetails):Trade {
  return settlementPlan(trade,{outcome:"pairing",parsed}).snapshot();
}
// The exact bytes the coordinator signs once at the matched transition.
// These forms are shared byte-for-byte with the Go proof bytes.
export function matchProofBytes(tradeID:string,terms:TradeDetails):Uint8Array{
  const {paymentMethod:method,window=0,swift,reserve=ESCROW_RESERVE}=terms;
  const route=method==="swift"?swift:undefined;
  const cap=terms.paymentOptions?.find(o=>o.method===method)?.seconds??paymentWindowCap(method,window,swift);
  return new TextEncoder().encode(["arket.match.v4",COORDINATOR,NETWORK,POLICY,tradeID,terms.generation,
    window,terms.matchedAt,method,cap,reserve,route?.currency??"",route?.route??""].join("|"));
}
export function timingProofBytes(tradeID:string,generation:string,proof:{window:number;readyAt:number;deadline:number;method?:string;sendBy?:number}):Uint8Array{
  return new TextEncoder().encode(`arket.timing.v2|${COORDINATOR}|${NETWORK}|${POLICY}|${tradeID}|${generation}|${proof.window}|${proof.readyAt}|${proof.deadline}|${proof.method??""}|${proof.sendBy??0}`);
}
// Four hours, matching the coordinator's product floor for new offers.
export function takeAccountBinding(account:string,tradeID:string,generation:string){
  return hex(sha256(new TextEncoder().encode(JSON.stringify(["arket.take-account.v1",account,tradeID,generation]))));
}
export function tradeCommandSlot(command:Pick<TradeCommand,"trade_id"|"action"|"expected_revision"|"payload">){
  const payloadDigest=hex(sha256(new TextEncoder().encode(command.payload)));
  return `${command.trade_id}:${command.action}:${command.expected_revision}:${payloadDigest}`;
}
export function verifyTakeObservation(signed:SignedTradeCommand,authority:string,fundingWindow:number,paymentWindow:number,at:number,reserve=ESCROW_RESERVE){
  const proof=signed.take_observation;
  if(!proof||!Number.isSafeInteger(proof.observedAt)||!Number.isSafeInteger(proof.usableUntil)||
    proof.observedAt<=0||proof.observedAt>at||proof.usableUntil-at<fundingWindow+paymentWindow+reserve||
    !/^[0-9a-f]{128}$/.test(proof.signature))throw new Error("The take observation lacks exact escrow coverage.");
  const body=["arket.take-observation.v1",hex(sha256(tradeCommandBytes(signed.command))),String(proof.observedAt),String(proof.usableUntil)];
  if(!schnorr.verify(unhex(proof.signature),sha256(new TextEncoder().encode(JSON.stringify(body))),unhex(authority)))
    throw new Error("The take observation does not authenticate this exact contribution.");
}
export function checkpointTrade(value:TradeInput):Trade{
  const trade=tradeOf(value),d=details(value);
  // Signed terms/key locators are essential consent. Encrypted exchange,
  // display state and previous PSBT responses are reconstructible elsewhere;
  // copying them here also wastes the bounded recovery budget.
  return {...trade,details:JSON.stringify({contractDescription:d.contractDescription,minimumFiat:d.minimumFiat,premiumBps:d.premiumBps,window:d.window,directFunding:d.directFunding,fundingDeadline:d.fundingDeadline,paymentReadyAt:d.paymentReadyAt,deadline:d.deadline,timingProof:d.timingProof,matchedAt:d.matchedAt,matchProof:d.matchProof,latestMatchAt:d.latestMatchAt,paymentOptions:d.paymentOptions,paymentMethods:d.paymentMethods,swift:d.swift,reserve:d.reserve,escrowExpiresAt:d.escrowExpiresAt,publicDuration:d.publicDuration,publicUntil:d.publicUntil,followUpAt:d.followUpAt,followUpFlaggedAt:d.followUpFlaggedAt,draftExpiresAt:d.draftExpiresAt,discardedAt:d.discardedAt,paymentMethod:d.paymentMethod,rate:d.rate,acceptedRate:d.acceptedRate,generation:d.generation,makerBondPaired:d.makerBondPaired,pairingConsent:d.pairingConsent,maker:d.maker,taker:d.taker,arbiter:d.arbiter,
    operator:d.operator,feeIndex:d.feeIndex,feeAddress:d.feeAddress,delay:d.delay,locks:d.locks,makerConsent:d.makerConsent,takerConsent:d.takerConsent,outcome:d.outcome,
    cancellation:d.cancellation,cancellationState:d.cancellationState,refundConsent:d.refundConsent,expiryReturn:d.expiryReturn,rollover:d.rollover,earlyCancellation:d.earlyCancellation,renewalHistory:d.renewalHistory,readinessProof:d.readinessProof,readinessRenewal:d.readinessRenewal,dispute:d.dispute,refreshProof:d.refreshProof,
    disputeTranscriptDigest:d.disputeTranscriptDigest,
    priorRuling:d.priorRulingConsent?d.priorRuling:undefined,priorRulingConsent:d.priorRulingConsent,priorRulingSelection:d.priorRulingSelection,
    ruling:d.ruling,approvers:d.approvers,rulingSelection:d.rulingSelection,executor:d.executor,allocation:d.allocation,rulingConsents:d.rulingConsents,bitcoin:d.bitcoin})};
}
export const roleOf=(value:TradeInput,actor:string)=>participantRole(tradeOf(value),actor);
export function validateTradePolicy(value:TradeInput,parsed?:TradeDetails){
  const trade=tradeOf(value);
  if(!/^[1-9][0-9]{4,6}$/.test(trade.principal_sats))throw new Error("Financial trade principal is outside the allowed range.");
  if(!trade.minimum_sats||!trade.maximum_sats||!trade.maximum_fiat_minor)throw new Error("Financial current offer range is missing.");
  const d=parsed??details(value);
  const sats=BigInt(trade.principal_sats);
  const minimum=BigInt(trade.minimum_sats!),maximum=BigInt(trade.maximum_sats!);
  if(sats<MIN_PRINCIPAL||sats>MAX_PRINCIPAL||trade.policy_id!==POLICY||!currencyInfo(trade.fiat_currency)||(!Number.isSafeInteger(d.publicDuration)||d.publicDuration<MIN_PUBLIC_DURATION||d.publicDuration>86400||d.publicDuration%60!==0)||!validPaymentMethods(d.paymentMethods,8)||!paymentMethod(d.paymentMethod)||!d.paymentMethods.includes(d.paymentMethod)||
    minimum<MIN_PRINCIPAL||maximum>MAX_PRINCIPAL||minimum>maximum||
    trade.maker_bond_sats!==depositSats(maximum).toString()||trade.taker_bond_sats!==depositSats(sats).toString()||
    trade.maker_fee_sats!==makerFeeSats(sats).toString()||trade.taker_fee_sats!==takerFeeSats(sats).toString())
    throw new Error("Financial trade amount, bond or fee policy differs.");
  if(!/^[1-9][0-9]*$/.test(d.minimumFiat)||BigInt(d.minimumFiat)>BigInt(trade.maximum_fiat_minor)||BigInt(trade.maximum_fiat_minor)>1_000_000_000n||BigInt(trade.fiat_minor)<BigInt(d.minimumFiat)||BigInt(trade.fiat_minor)>BigInt(trade.maximum_fiat_minor)||d.rate.currency!==trade.fiat_currency||d.acceptedRate&&d.acceptedRate.currency!==trade.fiat_currency||satsForFiat(d.minimumFiat,d.rate,d.premiumBps)!==trade.minimum_sats||satsForFiat(trade.maximum_fiat_minor,d.rate,d.premiumBps)!==trade.maximum_sats||satsForFiat(trade.fiat_minor,d.acceptedRate??d.rate,d.premiumBps)!==trade.principal_sats)throw new Error("Financial price differs from the signed currency amount and rate.");
}
export type TradeVerificationOptions={
  wallet?:Pick<Wallet,"serverUnrollScript">;
  operator?:string;
  arbiter?:string;
  feeAddress?:string;
  delay?:number;
  verifiedPairings?:Set<string>;
};
export function verifyTradeConsent(value:TradeInput,parsed?:TradeDetails,options?:TradeVerificationOptions){
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);
  if(d.directFunding&&d.taker
    ? !Number.isSafeInteger(d.fundingDeadline)||d.fundingDeadline!==(d.matchedAt??0)+d.directFunding.fundingWindow
    : d.fundingDeadline!==undefined)throw new Error("Financial trade changed its funding deadline.");
  verifyRate(d.rate,d.arbiter);
  if(d.taker){if(!d.acceptedRate)throw new Error("The accepted exchange rate is missing.");verifyRate(d.acceptedRate,d.arbiter);}
  if(d.maker.actor!==trade.maker||d.taker?.actor!==trade.taker)throw new Error("Financial trade participant roles differ.");
  if(!d.paymentOptions||d.paymentOptions.length!==d.paymentMethods.length||d.paymentOptions.some((o,i)=>o.method!==d.paymentMethods[i]||!["instant","regular","slow"].includes(o.class)||!Number.isInteger(o.seconds/3600)||o.seconds<MIN_WINDOW||o.seconds>604800||(o.method==="sepa"&&o.seconds<172800))) throw new Error("Invalid signed payment options.");
  const reserve=d.reserve??ESCROW_RESERVE;
  if(reserve<ESCROW_RESERVE||reserve>30*86400||reserve%3600!==0)
    throw new Error("The signed escrow reserve differs.");
  if(d.swift && !d.paymentMethods.includes("swift"))throw new Error("Unexpected SWIFT profile.");
  if(d.paymentMethods.some(method=>method==="sepa"||method==="sepa-instant") && trade.fiat_currency!=="EUR")
    throw new Error("SEPA requires EUR.");
  if(d.paymentMethods.includes("swift") && (!d.swift || d.paymentOptions.find(o=>o.method==="swift")?.seconds!==d.swift.hours*3600 || d.swift.currency!==trade.fiat_currency ||
    !d.swift.route || d.swift.route.length>100 || !Number.isInteger(d.swift.hours) || d.swift.hours<24 || d.swift.hours>168))
    throw new Error("The SWIFT route is missing or invalid.");
  for(const [person,proof,action]of [[d.maker,d.makerConsent,"draft"],[d.taker,d.takerConsent,"match"]] as const){
    if(!person)continue;
    const c=proof?.command;
    if(!c||c.action!==action||c.trade_id!==trade.id||c.actor!==person.actor||c.network!==NETWORK||c.coordinator!==COORDINATOR||
      !ed25519.verify(consentBytes(proof.signature),tradeCommandBytes(c),consentBytes(c.actor)))
      throw new Error("Financial trade participant consent is invalid.");
    const p=JSON.parse(c.payload);
    const description=d.contractDescription??"";
    if(!validContractDescription(description)||
      (action==="draft"?(p.contractDescription??"")!==description:
        (p.acceptedDescription??"")!==(description?d.makerConsent.signature:"")))
      throw new Error("Maker instructions differ from signed participant consent.");
    const direct=d.directFunding;
    if(direct){
      if(!validFundingWindow(direct.fundingWindow)||
        p.directFunding?.fundingWindow!==direct.fundingWindow||
        !!p.directFunding?.autoPairBuyer!==!!direct.autoPairBuyer||
        direct.autoPairBuyer&&trade.maker_role!=="buyer")
        throw new Error("Financial trade changed its signed funding terms.");
      if(action==="match"){
        if(p.generation!==d.generation||p.take?.rail!=="ark"||p.take.role!==roleOf(trade,c.actor)||
          p.take.returnAddress!==person.address||!/^[0-9a-f]{64}$/.test(p.take.accountBinding))
          throw new Error("Financial trade changed the take payer or return terms.");
        verifyTakeObservation(proof,d.arbiter,direct.fundingWindow,d.paymentOptions.find(o=>o.method===d.paymentMethod)!.seconds,d.matchedAt??0,d.reserve);
        const roles=trade.maker_role==="buyer"?["taker_bond","principal"] as const:["taker_bond"] as const;
        const locks=Array.isArray(p.locks)?p.locks as LockedOutput[]:[];
        const current=d.outcome==="early_refund"&&d.executor
          ? JSON.parse(d.earlyCancellation?.consent.command.payload??"{}").locks as LockedOutput[]|undefined
          : originalDisputeLocks(trade,d);
        if(!/^[0-9a-f]{64}$/.test(p.operation)||locks.length!==roles.length||roles.some((role,vout)=>{
          const l=locks[vout],expected=role==="principal"?trade.principal_sats:trade.taker_bond_sats;
          return !l||l.role!==role||l.txid!==p.operation||l.vout!==vout||String(l.value)!==expected||
            l.script!==hex(escrowContract(binding(trade,role,d)).pkScript)||
            !current?.some(c=>c.role===l.role&&c.txid===l.txid&&c.vout===l.vout&&c.value===l.value&&c.script===l.script);
        }))throw new Error("Financial trade changed the observed take outputs.");
      }
    }else if(p.directFunding!==undefined||p.take!==undefined||proof.take_observation!==undefined){
      throw new Error("Financial trade lost its signed funding terms.");
    }
    if(p.policy!==POLICY||p.currency!==trade.fiat_currency||JSON.stringify(p.paymentMethods)!==JSON.stringify(d.paymentMethods)||p.latestMatchAt!==d.latestMatchAt||(d.latestMatchAt!==undefined&&(!Number.isSafeInteger(d.latestMatchAt)||(d.publicUntil??0)>d.latestMatchAt||(d.matchedAt??0)>d.latestMatchAt))||p.publicDuration!==d.publicDuration||(action==="match"?p.paymentMethod!==d.paymentMethod:p.paymentMethod!==d.paymentMethods[0])||(p.premiumBps??0)!==(d.premiumBps??0))throw new Error("Financial trade changed its signed settlement policy.");
    // Both participants sign the exact settlement window; the match consent
    // carries the same duration the taker reviewed.
    if((p.reserve??0)!==(d.reserve??0))throw new Error("The signed escrow reserve differs.");
    if(!Array.isArray(p.paymentOptions)||p.paymentOptions.length!==d.paymentOptions.length||d.paymentOptions.some((o,i)=>p.paymentOptions[i]?.method!==o.method||p.paymentOptions[i]?.class!==o.class||p.paymentOptions[i]?.seconds!==o.seconds))throw new Error("Signed payment options differ.");
    if(p.swift?.currency!==d.swift?.currency||p.swift?.route!==d.swift?.route||p.swift?.hours!==d.swift?.hours)
      throw new Error("The signed SWIFT route differs.");
    if(Number(p.window??0)!==Number(d.window??0))throw new Error("Financial trade changed its signed settlement policy.");
    if(!person.bitcoinAddress||!sameSignedFields(p.person,person)||action==="draft"&&(p.generation!==d.generation||p.principal!==trade.maximum_sats||p.fiat!==trade.maximum_fiat_minor||p.makerRole!==trade.maker_role||p.minimum!==trade.minimum_sats||p.minimumFiat!==d.minimumFiat||!sameSignedFields(p.rate,d.rate))||
      action==="match"&&(p.principal!==trade.principal_sats||p.fiat!==trade.fiat_minor||!sameSignedFields(p.rate,d.acceptedRate)))
      throw new Error("Financial trade terms differ from signed participant consent.");
  }
  // A matched trade carries the coordinator's authenticated match stamp:
  // one BIP340 signature over the exact window and match time,
  // made once at the matched transition with the same authority that signs
  // rates. Arithmetic agreement alone is not authentication — matchedAt and
  // deadline can always be moved together — so the proof must verify, its
  // fields must equal the summary's, and the advertised row window must be
  // present and identical. Incomplete current-format terms are never
  // executable.
  if(d.taker){
    const window=Number(d.window??0),matchedAt=Number(d.matchedAt??0),proof=d.matchProof;
    if(window<MIN_WINDOW||!Number.isFinite(matchedAt)||matchedAt<=0)throw new Error("Financial trade window differs from its signed terms.");
    if(Number(trade.trade_window)!==window)throw new Error("Financial trade changed its signed settlement policy.");
    if(!proof||proof.window!==window||proof.matchedAt!==matchedAt||
      !/^[0-9a-f]{128}$/.test(proof.signature)||
      !schnorr.verify(unhex(proof.signature),sha256(matchProofBytes(trade.id,d)),unhex(d.arbiter)))
      throw new Error("The platform's match stamp could not be verified.");
  }
  // Before payment readiness a missing clock means "not started". Once the
  // trade is funded, the clock must be the coordinator's authenticated one:
  // missing or invalid proof is invalid state, never permission to execute.
  // The agreed time having passed does not invalidate it — expiry proves
  // neither payment nor nonpayment.
  const readyAt=Number(d.paymentReadyAt??0),deadline=Number(d.deadline??0),timing=d.timingProof;
  // Only the active cancellation/refund lineage can explain a missing clock.
  // A genuine but superseded request says nothing about a later funded state.
  const preFundingCancel=(()=>{
    if(d.outcome==="early_refund"){verifyEarlyCancellation(trade,d);return true;}
    const pending=trade.state==="cancelling"&&d.outcome===undefined;
    const refunded=["refunding","refunded"].includes(trade.state)&&d.outcome==="refund";
    if(!pending&&!refunded)return false;
    const valid=(proof:SignedTradeCommand|undefined,action:string)=>{
      const c=proof?.command;
      return !!c&&c.action===action&&c.trade_id===trade.id&&c.network===NETWORK&&c.coordinator===COORDINATOR&&
        !!roleOf(trade,c.actor)&&ed25519.verify(consentBytes(proof.signature),tradeCommandBytes(c),consentBytes(c.actor));
    };
    const cancel=d.cancellation;
    if(!valid(cancel,"cancel"))return false;
    try{
      const payload=JSON.parse(cancel!.command.payload);
      if(payload.previousState!=="matched"||!payload.payout)return false;
      if(pending)return BigInt(trade.revision)===BigInt(cancel!.command.expected_revision)+1n;
      const refund=d.refundConsent;
      if(!valid(refund,"refund")||refund!.command.actor===cancel!.command.actor||
        BigInt(refund!.command.expected_revision)!==BigInt(cancel!.command.expected_revision)+1n)return false;
      const proposed=payload.payout,approved=JSON.parse(refund!.command.payload).payout;
      // Signing adds signatures, but cannot change the exact transactions.
      return !!approved&&["signedArkTx","pendingProof"].every(field=>
        financialPSBT(proposed[field]).id===financialPSBT(approved[field]).id)&&
        proposed.checkpointTxs.length===approved.checkpointTxs.length&&
        proposed.checkpointTxs.every((cp:string,i:number)=>financialPSBT(cp).id===financialPSBT(approved.checkpointTxs[i]).id);
    }catch{return false;}
  })();
  const funded=!preFundingCancel&&["funded","payment_sent","releasing","cancelling","refunding","disputed","adjudicating","completed","refunded","resolved"].includes(trade.state);
  if(readyAt||timing||funded){
    const window=d.paymentOptions.find(o=>o.method===d.paymentMethod)!.seconds;
    if(window<MIN_WINDOW||window%3600!==0||!Number.isFinite(readyAt)||readyAt<=0||!Number.isSafeInteger(deadline))throw new Error("Financial trade payment window differs from its signed terms.");
    const expected=paymentTiming(d.paymentMethod,window,readyAt);
    if(!timing||deadline!==expected.deadline||timing.method!==d.paymentMethod||(timing.sendBy??0)!==expected.sendBy||timing.window!==window||timing.readyAt!==readyAt||timing.deadline!==deadline||!/^[0-9a-f]{128}$/.test(timing.signature)||
      !schnorr.verify(unhex(timing.signature),sha256(timingProofBytes(trade.id,d.generation,timing)),unhex(d.arbiter)))
      throw new Error("The platform's payment window could not be verified.");
  }
  const descriptor=releaseIdentity?.treasuryDescriptor;
  let expectedFee=options?.feeAddress;
  if(d.feeIndex!==undefined){
    if(!descriptor || !Number.isSafeInteger(d.feeIndex) || d.feeIndex<0 || d.feeIndex>=0x80000000) throw new Error("Invalid treasury allocation.");
    const pubKey=deriveDescriptorLeafPubKey(descriptor.replace("/*)",`/${d.feeIndex})`));
    const serverPubKey=unhex(CHAIN.signer.slice(2));
    expectedFee=new DefaultVtxo.Script({pubKey,serverPubKey,csvTimelock:{type:"seconds",value:BigInt(CHAIN.exitDelay)}}).address(CHAIN.hrp,serverPubKey).encode();
  } else if(descriptor) throw new Error("Missing treasury allocation.");
  if((options?.operator!==undefined&&d.operator!==options.operator)||(options?.arbiter!==undefined&&d.arbiter!==options.arbiter)||(expectedFee!==undefined&&d.feeAddress!==expectedFee)||(options?.delay!==undefined&&d.delay!==options.delay))
    throw new Error("The platform or fee terms differ from the saved trade.");
  if((d.makerBondPaired||d.outcome==="pairing")&&(options?.wallet!==undefined||d.pairingConsent!==undefined||d.outcome==="pairing")){
    const proof=d.pairingConsent,c=proof?.command;
    if(!c||c.action!=="pair_bond"||c.actor!==trade.maker||c.trade_id!==trade.id||c.network!==NETWORK||c.coordinator!==COORDINATOR)
      throw new Error("Financial paired deposit is missing its exact maker authorization.");
    const lock=originalDisputeLocks(trade,d).find(item=>item.role==="maker_bond");
    const key=JSON.stringify([trade.id,trade.maker,trade.maker_role,trade.maker_bond_sats,d.generation,d.operator,d.arbiter,!!d.makerBondPaired,proof,lock]);
    if(!options?.verifiedPairings?.has(key)){
      if(!ed25519.verify(consentBytes(proof.signature),tradeCommandBytes(c),consentBytes(c.actor)))
        throw new Error("Financial paired deposit is missing its exact maker authorization.");
      const p=JSON.parse(c.payload);
      if(p.generation!==d.generation||!p.payout)throw new Error("Financial paired deposit changed its original generation.");
      if(p.securePrincipal!==undefined&&(!postMatchPairing(d)||trade.maker_role!=="seller"||p.securePrincipal!==trade.principal_sats))
        throw new Error("Financial trade changed the approved seller principal.");
      if(options?.wallet){
        const original=settlementPlan(trade,{state:"matched",outcome:"pairing",locks:p.locks,parsed:d});
        const {arkTx:tx}=validatePayoutBundle(original,p.payout,payoutTemplate(options.wallet,original),d.directFunding?[d.maker.key]:[]);
        if(d.makerBondPaired&&(!lock||lock.txid!==tx.id||lock.vout!==0||lock.value!==Number(tx.getOutput(0).amount)||lock.script!==hex(tx.getOutput(0).script!)))
          throw new Error("Financial paired deposit differs from its exact authorized output.");
        options.verifiedPairings?.add(key);
      }
    }
  }
  if((d.outcome!==undefined&&d.outcome!=="withdrawal"&&d.outcome!=="refund"&&d.outcome!=="dispute"&&d.outcome!=="pairing"&&d.outcome!=="early_refund")||d.outcome==="pairing"&&trade.state!=="matched"||
    (d.outcome==="withdrawal")!==["withdrawing","withdrawn"].includes(trade.state)||
    (["refund","early_refund"].includes(d.outcome??""))!==["refunding","refunded"].includes(trade.state)||
    (d.outcome==="dispute"&&!(["disputed","adjudicating","resolved"].includes(trade.state))))
    throw new Error("Financial trade withdrawal state differs from its authorization.");
  if(d.outcome==="early_refund"){
    verifyEarlyCancellation(trade,d);
    if(options?.wallet){
      for(const actor of Object.keys(d.earlyCancellation!.returns)){
        const plan=settlementPlan(trade,{outcome:"early_refund",actor,parsed:d});
        if(d.earlyCancellation!.returns[actor].batch)continue;
        validatePayoutBundle(plan,plan.details.released!,payoutTemplate(options.wallet,plan),[d.arbiter]);
      }
    }
  }
  if(["disputed","adjudicating","resolved"].includes(trade.state)){
    if(d.ruling)verifyRuling(trade,undefined,d);
    else verifyDispute(trade,d);
  }
  if(trade.state==="cancelling"||d.outcome==="refund"){
    const proposed=JSON.parse(d.cancellation?.command.payload??"{}").payout;
    if(!proposed)throw new Error("Financial refund proposal is missing.");
    if(trade.state==="cancelling"){
      const previous=JSON.parse(d.cancellation!.command.payload).previousState;
      if(d.outcome!==undefined||previous!=="matched"&&!d.payout||!d.cancellationState||!["matched","funded","payment_sent"].includes(previous)||d.cancellationState!==previous)
        throw new Error("Financial pending cancellation changed its prior state or approval.");
      verifyRefundConsent(settlementPlan(trade,{outcome:"refund",parsed:d}),proposed,false);
    }else verifyRefundConsent(trade,proposed,true,d);
  }
  if(["releasing","completed","withdrawing","withdrawn"].includes(trade.state)){
    if(d.expiryReturn){
      const claim=d.expiryReturn,bond=d.locks[0];
      if(d.outcome!=="withdrawal"||trade.taker||d.taker||d.makerBondPaired||d.releaseConsent||d.released||!d.publicUntil||!d.latestMatchAt||!d.directFunding||claim.at!==d.latestMatchAt+d.directFunding.fundingWindow||d.locks.length!==1||bond.role!=="maker_bond"||BigInt(bond.value)!==BigInt(trade.maker_bond_sats)||!!claim.observed!==(trade.state==="withdrawn"))
        throw new Error("Invalid expired offer return.");
      const tx=financialPSBT(claim.arkTx),cp=financialPSBT(claim.checkpoint);
      const inputs=selectedInputs({signedArkTx:claim.arkTx,checkpointTxs:[claim.checkpoint]});
      if(tx.id!==claim.operation||tx.lockTime!==claim.at||cp.lockTime!==claim.at||inputs.length!==1||inputs[0].txid!==bond.txid||inputs[0].vout!==bond.vout||inputs[0].script!==bond.script||inputs[0].value!==BigInt(bond.value)||tx.outputsLength!==2||tx.getOutput(0).amount!==BigInt(bond.value)||hex(tx.getOutput(0).script!)!==hex(ArkAddress.decode(d.maker.address).pkScript)||tx.getOutput(1).amount!==0n||hex(tx.getOutput(1).script!)!==hex(P2A.script))
        throw new Error("Expired offer return differs from the original deposit.");
    }else if(d.outcome==="withdrawal"&&!d.released){
      const consent=d.releaseConsent,command=consent?.command;
      if(!command||command.action!=="withdraw"||command.actor!==trade.maker||command.trade_id!==trade.id||
        command.network!==NETWORK||command.coordinator!==COORDINATOR||
        !ed25519.verify(unhex(consent.signature),tradeCommandBytes(command),unhex(trade.maker)))
        throw new Error("Financial batch withdrawal approval is missing.");
      const p=JSON.parse(command.payload);
      if(p.generation!==d.generation||JSON.stringify(p.locks)!==JSON.stringify(d.locks))
        throw new Error("Financial batch withdrawal differs from the reviewed bond.");
      validateDisputeRefresh(trade,d,d.locks,trade.maker,p.refresh);
    }else{
      if(!d.released)throw new Error("Financial trade release is missing.");
      verifyReleaseConsent(trade,d.released,d);
    }
  }
}
export function selectTradeAmount(trade:Trade,value:string,rate?:ExchangeRate,parsed?:TradeDetails):Trade {
  const d=parsed??details(trade);
  const activeRate=rate??d.acceptedRate??d.rate;
  validateTradePolicy(trade,d);
  if(!/^[1-9][0-9]*$/.test(value)||BigInt(value)<BigInt(d.minimumFiat)||BigInt(value)>BigInt(trade.maximum_fiat_minor!))throw new Error("Choose a currency amount within this offer’s range.");
  if(activeRate.currency!==trade.fiat_currency)throw new Error("The exchange-rate currency changed.");
  const amount=BigInt(satsForFiat(value,activeRate,d.premiumBps));
  const issue=takeAmountIssue(amount,BigInt(trade.maker_bond_sats),trade.maker_role==="seller");
  if(issue==="belowMinimum"||issue==="aboveMaximum")throw new Error("The current rate puts this amount outside the 22,000–5,000,000-sat beta range.");
  const nextDetails:TradeDetails={...d,acceptedRate:activeRate};
  const selected={...trade,principal_sats:amount.toString(),fiat_minor:value,details:JSON.stringify(nextDetails),
    taker_bond_sats:depositSats(amount).toString(),maker_fee_sats:makerFeeSats(amount).toString(),taker_fee_sats:takerFeeSats(amount).toString()};
  validateTradePolicy(selected,nextDetails);
  if(issue==="makerFee")throw new Error("The maker deposit cannot cover the fee at this rate.");
  if(issue==="payoutDust")
    throw new Error("The current rate leaves a settlement output below 330 sats.");
  return selected;
}
export const participant=(value:TradeInput,role:"buyer"|"seller",parsed?:TradeDetails)=>{
  const trade=tradeOf(value),d=parsed??details(value),person=trade.maker_role===role?d.maker:d.taker;
  if(!person)throw new Error("Financial trade has no matched participant.");return person;
};
export function binding(value:TradeInput,role:EscrowBinding["role"],parsed?:TradeDetails):EscrowBinding {
  const trade=tradeOf(value),d=parsed??details(value),owner=contributionOwner(role,trade.maker_role);
  const unpaired=role==="maker_bond"&&!d.makerBondPaired;
  return {tradeID:trade.id,generation:d.generation,role,...(unpaired&&d.latestMatchAt&&d.directFunding?{penaltyAt:d.latestMatchAt+d.directFunding.fundingWindow}:{}),maker:trade.maker_role,owner,...(role==="maker_bond"&&d.makerBondPaired?{paired:true as const}:{}),
    keys:{buyer:unpaired?(trade.maker_role==="buyer"?d.maker.key:""):participant(trade,"buyer",d).key,
      seller:unpaired?(trade.maker_role==="seller"?d.maker.key:""):participant(trade,"seller",d).key,
      arbiter:d.arbiter,operator:d.operator},delaySeconds:d.delay};
}
export function fundingContributions(value:TradeInput,actor:string,parsed?:TradeDetails,prospectiveTaker=false) {
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);
  const role=prospectiveTaker&&trade.state==="listed"&&actor!==trade.maker
    ? (trade.maker_role==="buyer"?"seller":"buyer")
    : roleOf(trade,actor);
  if(!role)throw new Error("Financial trade belongs to another identity.");
  const roles:EscrowBinding["role"][]=trade.state==="draft"?["maker_bond"]:
    prospectiveTaker||actor===trade.taker?(role==="seller"?["taker_bond","principal"]:["taker_bond"]):role==="seller"?["principal"]:[];
  return roles.filter(role=>!d.locks.some(coin=>coin.role===role)).map(role=>({role,
    amount:BigInt(role==="principal"?trade.principal_sats:role==="taker_bond"?trade.taker_bond_sats:trade.maker_bond_sats)}));
}
export function contributionTotal(rows:ReadonlyArray<{amount:bigint}>){
  return rows.reduce((total,row)=>total+row.amount,0n);
}
export function fundingTargets(value:TradeInput,actor:string,parsed?:TradeDetails) {
  const d=parsed??details(value);
  return fundingContributions(value,actor,d).map(({role,amount})=>({binding:binding(value,role,d),value:Number(amount)}));
}
export function payoutAmounts(value:TradeInput,parsed?:TradeDetails){
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);return payoutValues(trade,d);
}
function payoutValues(trade:Trade,d:TradeDetails):{amount:bigint;owner:"buyer"|"seller"|"arbiter"|"coordinator"|"escrow"}[]{
  if(d.outcome==="withdrawal")return [{amount:BigInt(trade.maker_bond_sats),owner:trade.maker_role}];
  if(d.outcome==="pairing")return [{amount:BigInt(trade.maker_bond_sats),owner:"escrow"}];
  if(d.outcome==="dispute"){
    const totals=allocateContributions(d.locks,d.allocation!);
    return (["buyer","seller","arbiter"] as const).filter(owner=>totals[owner]>0n).map(owner=>({amount:totals[owner],owner}));
  }
  if(d.outcome==="refund"||d.outcome==="early_refund"){
    const amounts={buyer:0n,seller:0n,coordinator:0n};
    for(const lock of d.locks)amounts[contributionOwner(lock.role,trade.maker_role)]+=BigInt(lock.value);
    if(d.outcome==="early_refund"){
      if(d.sellerDefault||d.earlyCancellation?.sellerDefault){
        const penalty=makerPenalty(trade);
        amounts.coordinator=penalty/2n;
        amounts.seller-=penalty;
        if(amounts.seller<0n||(amounts.seller>0n&&amounts.seller<330n))throw new Error("Maker bond cannot cover the agreed penalty and change.");
        amounts.buyer+=penalty-amounts.coordinator;
      }else if(!d.makerTimeout&&!d.earlyCancellation?.makerTimeout){
        const role=d.executor!;
        const canceller=d.earlyCancellation?.consent.command.actor??participant(trade,role,d).actor;
        if(roleOf(trade,canceller)===role){
          const bond=role===trade.maker_role?makerPenalty(trade):d.locks.filter(lock=>lock.role!=="principal").reduce((sum,lock)=>sum+BigInt(lock.value),0n);
          amounts[role]-=bond;
          amounts.coordinator=bond/2n;
          amounts[role==="buyer"?"seller":"buyer"]=bond-amounts.coordinator;
        }
      }
    }
    return (["buyer","seller","coordinator"] as const).filter(owner=>amounts[owner]>0n).map(owner=>({amount:amounts[owner],owner}));
  }
  if(d.outcome!==undefined)throw new Error("Financial trade outcome is unsupported.");
  return settlementValues(trade);
}

function settlementValues(trade:Trade){
  return settlementOutputs(BigInt(trade.principal_sats),BigInt(trade.maker_bond_sats),BigInt(trade.taker_bond_sats),
    BigInt(trade.maker_fee_sats),BigInt(trade.taker_fee_sats),trade.maker_role==="seller");
}
function payoutOutputs(trade:Trade,d:TradeDetails){
 return payoutValues(trade,d).map(({amount,owner})=>({amount,script:ArkAddress.decode(owner==="buyer"||owner==="seller"?participant(trade,owner,d).address:d.feeAddress).pkScript,owner:owner==="buyer"||owner==="seller"?owner:undefined}));
}
export function payouts(value:TradeInput,parsed?:TradeDetails) {
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);
  if(d.outcome==="early_refund"){
    const role=d.executor;
    const sellerDefault=d.sellerDefault||d.earlyCancellation?.sellerDefault;
    if(!role||!d.taker||!d.locks.length||d.locks.length>2||new Set(d.locks.map(l=>l.role)).size!==d.locks.length||new Set(d.locks.map(l=>`${l.txid}:${l.vout}`)).size!==d.locks.length)
      throw new Error("Financial early return needs this trader's exact contribution.");
    let bond=0n;
    for(const lock of d.locks){
      const policy=binding(trade,lock.role,d);
      if(!["maker_bond","taker_bond","principal"].includes(lock.role)||!sellerDefault&&policy.owner!==role||lock.value!==Number(lock.role==="principal"?trade.principal_sats:lock.role==="maker_bond"?trade.maker_bond_sats:trade.taker_bond_sats)||lock.script!==hex(escrowContract(policy).pkScript))throw new Error("Financial early return changes a contribution.");
      if(lock.role!=="principal")bond=BigInt(lock.value);
    }
    const canceller=d.earlyCancellation?.consent.command.actor??participant(trade,role,d).actor;
    if(sellerDefault&&(role!=="buyer"||trade.maker_role!=="seller"||!d.makerBondPaired||
      d.locks.length!==2||d.locks.some(lock=>lock.role==="principal")))throw new Error("Financial seller default needs the two paired deposits.");
    if(roleOf(trade,canceller)===role&&!bond)throw new Error("Your deposit must be confirmed before cancelling.");
    return payoutOutputs(trade,d);
  }
  if(d.outcome==="pairing"){
    const lock=d.locks[0];
    if(d.makerBondPaired||trade.state!=="matched"||!d.taker||d.locks.length!==1||lock.role!=="maker_bond"||
      lock.value!==Number(trade.maker_bond_sats)||lock.script!==hex(escrowContract(binding(trade,"maker_bond",d)).pkScript))
      throw new Error("Financial bond pairing must preserve the original publication deposit.");
    const pairedDetails:TradeDetails={...d,makerBondPaired:true};
    return [{script:escrowContract(binding(trade,"maker_bond",pairedDetails)).pkScript,amount:BigInt(lock.value),owner:undefined}];
  }
  if(d.outcome==="withdrawal"){
    if(!["listed","paused","withdrawing","withdrawn"].includes(trade.state)||trade.taker||d.taker||d.locks.length!==1||
      d.locks[0].role!=="maker_bond"||d.locks[0].value!==Number(trade.maker_bond_sats))
      throw new Error("Financial withdrawal requires only the unmatched maker bond.");
    return payoutOutputs(trade,d);
  }
  if(d.outcome==="refund"||d.outcome==="dispute"){
    // Matched: maker bond alone; seller-makers can add either contribution;
    // seller-takers fund bond + principal together. Every subset still needs
    // both exact persona consents; no absent contribution or penalty is invented.
    if(!["matched","funded","payment_sent","cancelling","refunding","refunded","disputed","adjudicating","resolved"].includes(trade.state)||!d.taker||
      !d.locks.length||d.locks.length>3||!d.locks.some(l=>l.role==="maker_bond")||
      new Set(d.locks.map(l=>l.role)).size!==d.locks.length||new Set(d.locks.map(l=>`${l.txid}:${l.vout}`)).size!==d.locks.length||
      trade.maker_role==="buyer"&&d.locks.length===2)
      throw new Error("Financial refund requires a reachable exact set of locked contributions.");
    for(const lock of d.locks){
      if(!["maker_bond","taker_bond","principal"].includes(lock.role)||lock.value!==Number(lock.role==="principal"?trade.principal_sats:lock.role==="maker_bond"?trade.maker_bond_sats:trade.taker_bond_sats)||
        lock.script!==hex(escrowContract(binding(trade,lock.role,d)).pkScript))
        throw new Error("Financial refund lock differs from its original owner, script or amount.");
    }
    if(d.outcome==="dispute"){
      if(!d.allocation||!d.makerBondPaired||d.locks.length!==3)throw new Error("Financial percentage allocation requires fully secured paired escrow.");
    }
    return payoutOutputs(trade,d);
  }
  if(d.outcome!==undefined)throw new Error("Financial trade outcome is unsupported.");
  return payoutOutputs(trade,d);
}

export const ownedPayouts=(value:TradeInput,role:"buyer"|"seller",parsed?:TradeDetails)=>payouts(value,parsed).flatMap((out,i)=>out.owner===role?[i]:[]);
export const escrowAddress=(value:TradeInput,role:EscrowBinding["role"],parsed?:TradeDetails)=>{
  const trade=tradeOf(value),d=parsed??details(value);
  return new ArkAddress(unhex(d.operator),escrowContract(binding(trade,role,d)).pkScript.slice(2),CHAIN.hrp).encode();
};
// Match Go encoding/json's escaping on the signed outer array only.
export const tradeCommandBytes=(c:TradeCommand)=>new TextEncoder().encode(JSON.stringify([
  "arket.trade-command.v1",c.network,c.coordinator,c.action,c.command_id,c.actor,c.trade_id,c.expected_revision,c.payload,
]).replace(/[<>&\u2028\u2029]/g,char=>"\\u"+char.charCodeAt(0).toString(16).padStart(4,"0")));

export const payoutExecutor=(value:TradeInput,parsed?:TradeDetails):"buyer"|"seller"=>{
 const trade=tradeOf(value),d=parsed??details(value);if(d.outcome==="pairing")return trade.maker_role;
 if(d.outcome==="early_refund"){if(!d.executor)throw new Error("Financial early return owner is missing.");return d.executor;}
 if(d.outcome!=="dispute")return "seller";
 if(!d.makerBondPaired||!d.executor)throw new Error("Financial dispute needs its exact paired escrow and settling trader.");return d.executor;
};
export const payoutPeer=(value:TradeInput,parsed?:TradeDetails)=>payoutExecutor(value,parsed)==="buyer"?"seller":"buyer";

export function canCancelEarly(value:TradeInput,actor:string,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),role=roleOf(trade,actor);
 return !!role&&trade.state==="matched"&&!!d.taker&&!d.outcome&&!d.payout&&!d.released&&!d.earlyCancellation&&
  !d.paymentReadyAt&&!d.deadline&&!d.timingProof&&!Object.keys(d.funding??{}).length&&
  d.locks.some(lock=>lock.role!=="principal"&&contributionOwner(lock.role,trade.maker_role)===role);
}
export function disputeWindowOpen(d:Pick<TradeDetails,"fundingDeadline">,now:number){
 return !!d.fundingDeadline && d.fundingDeadline>0 && now>=d.fundingDeadline*1000;
}
export function postMatchPairing(d:TradeDetails){
 return !!d.directFunding;
}
export function sellerPrincipalApproved(trade:Trade,d=details(trade)){
 return postMatchPairing(d)&&trade.maker_role==="seller"&&!!d.pairingConsent&&
  JSON.parse(d.pairingConsent.command.payload).securePrincipal===trade.principal_sats;
}
// Local eligibility over recorded terms. The existing action verification and
// the locked coordinator transition still authenticate the signed match.
function fundingClosureDue(trade:Trade,actor:string,now:number,d:TradeDetails){
 return !!d.directFunding&&!!d.takerConsent&&!!d.matchedAt&&!!d.fundingDeadline&&
  d.fundingDeadline===d.matchedAt+d.directFunding.fundingWindow&&now>=d.fundingDeadline*1000&&canCancelEarly(trade,actor,d);
}
export function canCloseMakerTimeout(trade:Trade,actor:string,now:number,d=details(trade)){
 return !d.makerBondPaired&&trade.taker===actor&&fundingClosureDue(trade,actor,now,d);
}
export function canCloseSellerDefault(trade:Trade,actor:string,now:number,d=details(trade)){
 return trade.maker_role==="seller"&&roleOf(trade,actor)==="buyer"&&!!d.makerBondPaired&&
  d.locks.length===2&&d.locks.some(lock=>lock.role==="taker_bond")&&d.locks.some(lock=>lock.role==="maker_bond")&&fundingClosureDue(trade,actor,now,d);
}
export function fundingClosurePlan(trade:Trade,actor:string,now:number,d=details(trade)){
 const closure=canCloseMakerTimeout(trade,actor,now,d)?{makerTimeout:true as const}:
  canCloseSellerDefault(trade,actor,now,d)?{sellerDefault:true as const}:undefined;
 if(closure)return settlementPlan(trade,{outcome:"early_refund",actor,parsed:{...d,...closure}});
}

export function earlyReturnAmounts(plan:SettlementPlan){
 const amounts={buyer:0n,seller:0n,coordinator:0n};
 for(const {owner,amount} of payoutValues(plan.trade,plan.details)){
  if(owner==="buyer"||owner==="seller"||owner==="coordinator")amounts[owner]+=amount;
 }
 return amounts;
}

export function makerPenalty(trade:Trade){
  const posted=BigInt(trade.maker_bond_sats), selected=BigInt(trade.fiat_minor), maximum=BigInt(trade.maximum_fiat_minor!);
  if(selected===maximum)return posted;
  const proportional=posted*selected/maximum;
  if(proportional>posted-330n)return posted-330n;
  return proportional<660n?660n:proportional;
}
export function makerTimeoutSplit(trade:Trade){
 const matchedDeposit=makerPenalty(trade),platformFee=matchedDeposit/2n;
 return {compensation:matchedDeposit-platformFee,platformFee};
}

export function earlyReturnSummary(trade:Trade,actor:string,d=details(trade)){
 const early=d.earlyCancellation,role=roleOf(trade,actor);
 if(!early||!role)return;
 const opener=early.consent.command.actor,openerRole=roleOf(trade,opener);
 if(!openerRole)return;
 const opening=earlyReturnAmounts(settlementPlan(trade,{outcome:"early_refund",actor:opener,parsed:d}));
 if(early.makerTimeout){
   const {compensation,platformFee}=makerTimeoutSplit(trade);
   const retained=BigInt(trade.maker_bond_sats)-compensation-platformFee;
   const openingObserved=!!early.returns[opener]?.observed;
   const observedAmount=(actor===opener&&openingObserved?opening[role]:0n)+(early.penalty?.observed?(actor===opener?compensation:retained):0n);
   return {ownReturn:actor===opener?opening[role]:0n,observedAmount,openingObserved,compensation,platformFee};
 }
 const otherRole=openerRole==="buyer"?"seller":"buyer";
 const independent=d.locks.some(lock=>contributionOwner(lock.role,trade.maker_role)===role);
 const ownReturn=actor===opener?opening[role]:early.sellerDefault||!independent?0n:
  earlyReturnAmounts(settlementPlan(trade,{outcome:"early_refund",actor,parsed:d}))[role];
 const openingObserved=!!early.returns[opener]?.observed;
 const compensation=early.sellerDefault?makerPenalty(trade)-opening.coordinator:opening[otherRole];
 const observedAmount=(early.returns[actor]?.observed?ownReturn:0n)+
  (actor!==opener&&openingObserved?opening[otherRole]:0n);
 return {ownReturn,observedAmount,openingObserved,compensation,platformFee:opening.coordinator};
}

// Only this participant's inputs enter their existing SDK payment journal.
// Canonical trade details retain both contributions and independent receipts.
export function earlyReturnTrade(trade:Trade,actor:string,parsed?:TradeDetails):Trade{
 return settlementPlan(trade,{outcome:"early_refund",actor,parsed}).snapshot();
}
export function verifyEarlyCancellation(value:TradeInput,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),early=d.earlyCancellation,opening=early?.consent;
 if(d.outcome!=="early_refund"||!["refunding","refunded"].includes(trade.state)||!opening||d.paymentReadyAt||d.deadline||d.timingProof||Object.keys(d.funding??{}).length)
  throw new Error("Financial early cancellation is not before payment readiness.");
 const validate=(proof:SignedTradeCommand,action:string)=>{
  const c=proof.command;
  if(c.action!==action||c.trade_id!==trade.id||c.network!==NETWORK||c.coordinator!==COORDINATOR||!roleOf(trade,c.actor)||
   !ed25519.verify(consentBytes(proof.signature),tradeCommandBytes(c),consentBytes(c.actor)))throw new Error("Financial early return consent is invalid.");
  const p=JSON.parse(c.payload);
  if(p.generation!==d.generation||(!p.payout&&!(action==="return_cancelled"&&p.refresh))||!Array.isArray(p.locks))throw new Error("Financial early return changes its generation or inputs.");
  return p;
 };
 const p=validate(opening,"cancel_early");
 const original=p.locks as LockedOutput[],sameLock=(a:LockedOutput,b:LockedOutput)=>
  a.role===b.role&&a.txid===b.txid&&a.vout===b.vout&&a.value===b.value&&a.script===b.script;
 const sellerDefault=early.sellerDefault===true,makerTimeout=early.makerTimeout===true;
 if(!!p.makerTimeout!==makerTimeout||makerTimeout&&(sellerDefault||!postMatchPairing(d)||d.makerBondPaired||opening.command.actor!==trade.taker))
  throw new Error("Financial maker timeout differs from the matched taker's consent.");
 if(makerTimeout&&d.latestMatchAt){
   const claim=early.penalty,bond=original.find(lock=>lock.role==="maker_bond");
   if(!claim||!bond||!d.directFunding||claim.at!==d.latestMatchAt+d.directFunding.fundingWindow||!d.taker)
     throw new Error("The maker penalty differs from the signed funding deadline.");
   const tx=financialPSBT(claim.arkTx),cp=financialPSBT(claim.checkpoint);
   const inputs=selectedInputs({signedArkTx:claim.arkTx,checkpointTxs:[claim.checkpoint]});
   const amount=makerPenalty(trade);
   const outputs=([[d.taker.address,amount-amount/2n],[d.feeAddress,amount/2n],[d.maker.address,BigInt(bond.value)-amount]] as const).filter(([,value])=>value!==0n);
   if(tx.id!==claim.operation||tx.lockTime!==claim.at||cp.lockTime!==claim.at||inputs.length!==1||
     inputs[0].txid!==bond.txid||inputs[0].vout!==bond.vout||inputs[0].script!==bond.script||inputs[0].value!==BigInt(bond.value)||
     tx.outputsLength!==outputs.length+1||outputs.some(([address,value],i)=>value<330n||tx.getOutput(i).amount!==value||hex(tx.getOutput(i).script!)!==hex(ArkAddress.decode(address).pkScript))||
     tx.getOutput(outputs.length).amount!==0n||hex(tx.getOutput(outputs.length).script!)!==hex(P2A.script))
     throw new Error("The maker penalty changes its authorized input or allocation.");
 }
 const expected=d.executor&&!sellerDefault?original.filter(lock=>binding(trade,lock.role,d).owner===d.executor):original;
 if(!!p.sellerDefault!==sellerDefault||sellerDefault&&
  (trade.maker_role!=="seller"||!d.makerBondPaired||roleOf(trade,opening.command.actor)!=="buyer"||
   original.length!==2||original.some(lock=>lock.role==="principal")||Object.keys(early.returns).length!==1))
  throw new Error("Financial seller-default authority differs from the exact buyer consent.");
 if(p.previousState!=="matched"||!early.returns[opening.command.actor]||Object.keys(early.returns).length>2||
  !original.length||original.length>3||!original.some(lock=>lock.role==="maker_bond")||
  expected.length!==d.locks.length||d.locks.some((lock,i)=>!sameLock(lock,expected[i])))throw new Error("Financial early cancellation changes its original contributions.");
 for(const [actor,leg]of Object.entries(early.returns)){
  const payload=validate(leg.consent,actor===opening.command.actor?"cancel_early":"return_cancelled");
  if(leg.consent.command.actor!==actor||!!payload.sellerDefault!==sellerDefault||!!payload.makerTimeout!==(actor===opening.command.actor&&makerTimeout)||JSON.stringify(payload.locks)!==JSON.stringify(p.locks))throw new Error("Financial early return changes its owner or contributions.");
  if(!!leg.batch!==!!payload.refresh)throw new Error("Financial return transport differs from consent.");
  if(leg.batch){
    if(actor===opening.command.actor||payload.payout||leg.preparation||leg.observed&&!/^[0-9a-f]{64}$/.test(leg.observed))throw new Error("Invalid independent batch return.");
    const plan=settlementPlan(trade,{outcome:"early_refund",actor,parsed:{...d,locks:original}});
    validateDisputeRefresh(trade,plan.details,plan.locks,actor,payload.refresh);
    continue;
  }
  const approved=payload.payout as Payout;
  if(approved.checkpointTxs.length!==leg.payout.checkpointTxs.length||
   [approved.signedArkTx,approved.pendingProof,...approved.checkpointTxs].some((item,i)=>financialPSBT(item).id!==financialPSBT([leg.payout.signedArkTx,leg.payout.pendingProof,...leg.payout.checkpointTxs][i]).id)||
   leg.observed&&leg.observed!==financialPSBT(leg.payout.signedArkTx).id)throw new Error("Financial early return differs from exact approval.");
 }
}

// A losing taker contributes no Bitcoin signature to the winner+arbiter leaves.
// Its output still joins the existing independent recovery acknowledgement.
export function requiredRulingExecutor(value:TradeInput,d=details(value)){
 return d.executor??(d.priorRulingConsent?roleOf(value,d.priorRulingConsent.command.actor):undefined);
}
export const rulingSigner=(value:TradeInput,role:"buyer"|"seller",d=details(value))=>{
 const executor=requiredRulingExecutor(value,d);
 return approverRoles(d.approvers).includes(role)&&(!executor||executor===role);
};
export const rulingBundle=(value:TradeInput,parsed?:TradeDetails):Payout=>{
 const trade=tradeOf(value),d=parsed??details(value),role=payoutExecutor(trade,d);
 const bundle=d.ruling&&JSON.parse(d.ruling.command.payload).bundles?.[role];
 if(!bundle)throw new Error("Financial selected ruling bundle is missing.");return bundle;
};
export function rulingSelectionBytes(value:TradeInput,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value);return new TextEncoder().encode(`arket.ruling-selection.v1|${COORDINATOR}|${NETWORK}|${POLICY}|${trade.id}|${d.generation}|${rulingDigest(d.ruling!)}|${d.executor}|${d.rulingSelection?.consentDigest}`);
}

const consentBytes=unhex;
// An ID provides idempotency; it cannot authorize changed signed ruling bytes.
export function rulingDigest(signed:SignedTradeCommand){
 return hex(sha256(new Uint8Array([...tradeCommandBytes(signed.command),...consentBytes(signed.signature)])));
}
export function sameSignedRuling(a:TradeDetails,b:TradeDetails){
 return a.generation===b.generation&&!!a.ruling&&!!b.ruling&&a.ruling.signature===b.ruling.signature&&
  sameSignedFields(a.ruling.command,b.ruling.command);
}
export function rulingConsent(value:TradeInput,actor:string,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),signed=d.rulingConsents?.[actor],c=signed?.command;
 if(!c||!d.ruling||!d.executor||roleOf(trade,actor)!==d.executor||!approverRoles(d.approvers).includes(d.executor)||!d.rulingSelection||c.action!=="accept_ruling"||c.trade_id!==trade.id||c.actor!==actor||c.network!==NETWORK||c.coordinator!==COORDINATOR)return false;
 try{
  const p=JSON.parse(c.payload);
  if(p.bitcoinSelection!==undefined&&typeof p.bitcoinSelection!=="boolean")return false;
  if(p.generation!==d.generation||p.ruling!==d.ruling.command.command_id||p.rulingDigest!==rulingDigest(d.ruling)||p.executor!==d.executor||d.rulingSelection.consentDigest!==rulingDigest(signed!))return false;
  if(!schnorr.verify(consentBytes(d.rulingSelection.signature),sha256(rulingSelectionBytes(trade,d)),consentBytes(d.arbiter)))return false;
  return ed25519.verify(consentBytes(signed.signature),tradeCommandBytes(c),consentBytes(actor));
 }catch{return false;}
}
// The selected command binds the settlement choice too. Bitcoin preparation
// cannot reuse an Ark approval or elect a replacement after an uncertain result.
export function rulingUsesBitcoin(value:TradeInput,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),actor=d.executor&&participant(trade,d.executor,d).actor;
 try{return !!actor&&JSON.parse(d.rulingConsents?.[actor]?.command.payload??"{}").bitcoinSelection===true&&rulingConsent(trade,actor,d);}
 catch{return false;}
}

const defaultForfeitScript=unhex(CHAIN.forfeitScript);
const verifiedDisputeRefreshes=new Set<string>();

export function disputeRefreshTemplate(value:TradeInput,actor:string,parsed?:TradeDetails,forfeitOutputScript=defaultForfeitScript,dust=330n,sponsor?:EscrowRenewalSponsor){
  const trade=tradeOf(value),d=parsed??details(value),role=roleOf(trade,actor);
  const withdrawal=d.outcome==="withdrawal";
  const independent=d.outcome==="early_refund"&&role===d.executor&&!d.earlyCancellation?.sellerDefault&&d.earlyCancellation?.consent.command.actor!==actor;
  if(!role||d.outcome==="early_refund"&&!independent||(independent&&(d.locks.length<1||d.locks.length>2||d.locks.some(l=>binding(trade,l.role,d).owner!==role)))||(!independent&&!withdrawal&&(!d.makerBondPaired||d.locks.length!==3))||
    (withdrawal&&(actor!==trade.maker||d.makerBondPaired||d.locks.length!==1)))
    throw new Error("Financial batch needs its exact escrow contributors.");
  for(const lock of d.locks){
    if(lock.script!==hex(escrowContract(binding(trade,lock.role,d)).pkScript))
      throw new Error("Financial dispute refresh lock script differs from the trade policy.");
  }
  const plan=settlementPlan(trade,{outcome:independent?"early_refund":withdrawal?"withdrawal":"dispute",executor:role,parsed:d}),inputs=tradeInputs(plan,plan.details);
  const outputs=independent?[{script:ArkAddress.decode(participant(trade,role,d).address).pkScript,amount:d.locks.reduce((sum,l)=>sum+BigInt(l.value),0n)}]:withdrawal?payouts(plan):d.locks.map(lock=>({amount:BigInt(lock.value),script:unhex(lock.script)}));
  const messageObj={type:"register" as const,onchain_output_indexes:[] as number[],valid_at:0,expire_at:0,cosigners_public_keys:["02"+d.arbiter]};
  const message=Intent.encodeMessage(messageObj);
  const proofInputs=inputs.map(input=>({...input,createdAt:new Date(),isUnrolled:false,virtualStatus:{state:"settled" as const},
    status:{confirmed:true},proofTapLeafScript:input.tapLeafScript,forfeitTapLeafScript:input.tapLeafScript}));
  if(sponsor){
    const {coin,script,feeSats}=sponsor;
    if(withdrawal||independent||!Number.isSafeInteger(feeSats)||feeSats<=0||!Number.isSafeInteger(coin.value)||coin.value-feeSats<Number(dust)||
      !/^5120[0-9a-f]{64}$/.test(script)||inputs.some(input=>input.txid===coin.txid&&input.vout===coin.vout))
      throw new Error("Financial renewal needs a separate wallet input and exact fee.");
    outputs.push({amount:BigInt(coin.value-feeSats),script:unhex(script)});
  }
  const proof=Intent.create(messageObj,sponsor?[...proofInputs,sponsor.coin]:proofInputs,outputs);
  const forfeits=inputs.map(input=>{
    const tx=new Transaction({version:3,lockTime:0});
    tx.addInput({txid:input.txid,index:input.vout,sequence:0xffffffff,witnessUtxo:{amount:BigInt(input.value),script:unhex(input.script)},
      sighashType:0x81,tapLeafScript:[input.tapLeafScript]});
    tx.addOutput({script:forfeitOutputScript,amount:BigInt(input.value)+dust});
    tx.addOutput(P2A);
    return tx;
  });
  if(sponsor){
    const {coin,script}=sponsor,pkScript=unhex(script);
    const tx=new Transaction({version:3,lockTime:0});
    tx.addInput({txid:coin.txid,index:coin.vout,sequence:0xffffffff,witnessUtxo:{amount:BigInt(coin.value),script:pkScript},
      sighashType:0x81,tapLeafScript:[coin.forfeitTapLeafScript]});
    if(coin.operatorKeyTweaks?.length)setArkPsbtField(tx,0,OperatorKeyTweak,coin.operatorKeyTweaks);
    tx.addOutput({script:forfeitOutputScript,amount:BigInt(coin.value)+dust});
    tx.addOutput(P2A);
    forfeits.push(tx);
  }
  return {proof,message,forfeits};
}

export function validateDisputeRefresh(value:TradeInput,parsed:TradeDetails|undefined,locks:LockedOutput[],actor:string,refresh:DisputeRefresh,required?:string[],sponsor?:EscrowRenewalSponsor&{ownerKey:string}){
  const trade=tradeOf(value),d=parsed??details(value),role=roleOf(trade,actor);
  const count=locks.length+(sponsor?1:0);
  if(!role||!refresh||typeof refresh.proof!=="string"||typeof refresh.message!=="string"||!Array.isArray(refresh.forfeits)||d.outcome!=="early_refund"&&locks.length!==(d.outcome==="withdrawal"?1:3)||refresh.forfeits.length!==count||refresh.feeSats!==sponsor?.feeSats)
    throw new Error("Financial dispute refresh is incomplete.");
  const cacheKey=!required&&!sponsor?JSON.stringify([trade.id,trade.maker,trade.taker,trade.maker_role,trade.principal_sats,trade.maker_bond_sats,trade.taker_bond_sats,d.generation,d.operator,d.arbiter,d.delay,d.makerBondPaired,d.outcome,d.maker.address,d.maker.key,d.taker?.address,d.taker?.key,d.executor,d.earlyCancellation?.consent.command.actor,d.earlyCancellation?.sellerDefault,actor,locks,refresh]):undefined;
  if(cacheKey&&verifiedDisputeRefreshes.has(cacheKey))return;
  const baseDetails:TradeDetails={...d,locks};
  const template=disputeRefreshTemplate(trade,actor,baseDetails,undefined,undefined,sponsor);
  if(refresh.message!==template.message)throw new Error("Financial dispute refresh message differs.");
  const proof=financialPSBT(refresh.proof);
  if(proof.id!==template.proof.id||proof.inputsLength!==count+1||proof.outputsLength!==template.proof.outputsLength)
    throw new Error("Financial dispute refresh proof differs from the exact escrow inputs.");
  const inputBinding=(signed:Transaction,expected:Transaction,index:number)=>{
    const actual=signed.getInput(index),base=expected.getInput(index);
    if(actual.witnessUtxo?.amount!==base.witnessUtxo?.amount||!actual.witnessUtxo||!base.witnessUtxo||
      hex(actual.witnessUtxo.script)!==hex(base.witnessUtxo.script)||actual.tapLeafScript?.length!==1||
      !base.tapLeafScript||hex(actual.tapLeafScript[0][1])!==hex(base.tapLeafScript[0][1]))
      throw new Error("Financial dispute refresh signing metadata differs.");
  };
  inputBinding(proof,template.proof,0);
  const check=required??[participant(trade,role,d).key];
  if(check.length||proof.getInput(0).tapScriptSig?.length)verifyTapscriptSignatures(proof,0,check,[],[1]);
  for(let i=0;i<count;i++){
    const signers=sponsor&&i===locks.length?[sponsor.ownerKey]:check;
    inputBinding(proof,template.proof,i+1);
    if(signers.length||proof.getInput(i+1).tapScriptSig?.length)verifyTapscriptSignatures(proof,i+1,signers,[],[1]);
    const forfeit=financialPSBT(refresh.forfeits[i]);
    if(forfeit.id!==template.forfeits[i].id||forfeit.inputsLength!==1||forfeit.outputsLength!==2||forfeit.getInput(0).sighashType!==0x81)
      throw new Error("Financial dispute refresh forfeit transaction differs.");
    inputBinding(forfeit,template.forfeits[i],0);
    if(signers.length||forfeit.getInput(0).tapScriptSig?.length)verifyTapscriptSignatures(forfeit,0,signers,[],[0x81]);
  }
  if(cacheKey){
    if(verifiedDisputeRefreshes.size>=256)verifiedDisputeRefreshes.clear();
    verifiedDisputeRefreshes.add(cacheKey);
  }
}

export function disputeRefreshProofBytes(value:TradeInput,parsed?:TradeDetails,proof?:Pick<DisputeRefreshProof,"commitmentTxid"|"refreshedAt"|"locks">){
  const trade=tradeOf(value),d=parsed??details(value),p=proof??d.refreshProof!;
  return new TextEncoder().encode(JSON.stringify([
    "arket.dispute-refresh.v1",COORDINATOR,NETWORK,POLICY,trade.id,d.generation,
    d.dispute!.command.command_id,rulingDigest(d.dispute!),p.commitmentTxid,p.refreshedAt,p.locks,
  ]));
}

export function verifyDisputeRefreshProof(value:TradeInput,parsed:TradeDetails|undefined,originalLocks:LockedOutput[],refresh?:DisputeRefresh){
  const trade=tradeOf(value),d=parsed??details(value),proof=d.refreshProof;
  if(!proof||!refresh||!/^[0-9a-f]{64}$/.test(proof.commitmentTxid)||!Number.isSafeInteger(proof.refreshedAt)||proof.refreshedAt<=0||
    !/^[0-9a-f]{128}$/.test(proof.signature)||!Array.isArray(proof.locks)||proof.locks.length!==3||
    JSON.stringify(proof.locks)!==JSON.stringify(d.locks))
    throw new Error("Financial dispute refresh proof is incomplete.");
  const leafTxid=d.locks[0].txid;
  if(!/^[0-9a-f]{64}$/.test(leafTxid)||originalLocks.some(lock=>lock.txid===leafTxid))
    throw new Error("Financial dispute refresh output transaction is invalid.");
  for(let i=0;i<3;i++){
    const orig=originalLocks[i],curr=d.locks[i];
    if(!orig||curr.role!==orig.role||curr.value!==orig.value||curr.script!==orig.script||curr.txid!==leafTxid||curr.vout!==i)
      throw new Error("Financial dispute refresh changes an escrow contribution.");
  }
  if(!schnorr.verify(consentBytes(proof.signature),sha256(disputeRefreshProofBytes(trade,d,proof)),consentBytes(d.arbiter)))
    throw new Error("The platform's dispute refresh proof signature is invalid.");
}

export function originalDisputeLocks(value:TradeInput,parsed?:TradeDetails):LockedOutput[]{
  const trade=tradeOf(value),d=parsed??details(value);
  let locks=d.locks;
  if(d.refreshProof&&d.dispute){
    verifyDispute(trade,d);
    locks=JSON.parse(d.dispute.command.payload).locks as LockedOutput[];
  }
  if(!d.readinessProof)return locks;
  for(const record of [...(d.renewalHistory??[])].reverse()){
    locks=verifyQuietRenewal(trade,d,locks,record.consent,record.proof,"renew_escrow");
  }
  return verifyQuietRenewal(trade,d,locks,d.readinessRenewal,d.readinessProof,d.readinessRenewal?.command.action==="renew_escrow"?"renew_escrow":"payout");
}

function verifyQuietRenewal(trade:Trade,d:TradeDetails,locks:LockedOutput[],consent:SignedTradeCommand|undefined,proof:DisputeRefreshProof,action:"payout"|"renew_escrow"){
  const c=consent?.command;
  if(!consent||!c||c.action!==action||c.trade_id!==trade.id||c.coordinator!==COORDINATOR||c.network!==NETWORK||
    (!roleOf(trade,c.actor)||action==="payout"&&roleOf(trade,c.actor)!=="buyer")||!ed25519.verify(consentBytes(consent.signature),tradeCommandBytes(c),consentBytes(c.actor)))
    throw new Error("The renewed escrow is missing its signed participant authorization.");
  const p=JSON.parse(c.payload);
  if(p.generation!==d.generation||!Array.isArray(p.locks)||p.locks.length!==3||!p.refresh||
    JSON.stringify(proof.locks)!==JSON.stringify(locks)||locks.length!==3||
    locks.some((l,i)=>l.role!==p.locks[i].role||l.value!==p.locks[i].value||l.script!==p.locks[i].script||
      l.vout!==i||l.txid!==locks[0].txid||p.locks.some((old:LockedOutput)=>old.txid===l.txid)))
    throw new Error("Renewal changed the secured contributions.");
  const message=JSON.stringify(["arket.readiness-refresh.v1",COORDINATOR,NETWORK,POLICY,trade.id,d.generation,c.command_id,rulingDigest(consent),proof.commitmentTxid,proof.refreshedAt,proof.locks]);
  if(!schnorr.verify(consentBytes(proof.signature),sha256(new TextEncoder().encode(message)),consentBytes(d.arbiter)))
    throw new Error("The renewed escrow has an invalid coordinator signature.");
  if(p.refresh.feeSats){
    // Replay the signed intent against the observed replacements. The sponsor
    // was verified separately at admission. Only its input may pay the fee.
    const tx=financialPSBT(p.refresh.proof),fee=p.refresh.feeSats;
    const input=tx.getInput(4),change=tx.getOutput(3);
    if(action!=="renew_escrow"||!Number.isSafeInteger(fee)||fee<=0||tx.inputsLength!==5||tx.outputsLength!==4||
      !input.witnessUtxo||!change.script||hex(change.script)!==hex(input.witnessUtxo.script)||change.amount!==input.witnessUtxo.amount-BigInt(fee))
      throw new Error("Invalid sponsored escrow renewal.");
    for(const [i,lock] of (p.locks as LockedOutput[]).entries()){
      const source=tx.getInput(i+1),out=tx.getOutput(i);
      if(!source.txid||hex(source.txid)!==lock.txid||source.index!==lock.vout||!out.script||hex(out.script)!==lock.script||out.amount!==BigInt(lock.value))
        throw new Error("Sponsored renewal changed an escrow contribution.");
      verifyTapscriptSignatures(tx,i+1,[participant(trade,roleOf(trade,c.actor)!,d).key],[],[1]);
    }
  }else validateDisputeRefresh(trade,{...d,outcome:undefined},p.locks,c.actor,p.refresh);
  return p.locks;
}

export function verifyDispute(value:TradeInput,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),s=d.dispute,c=s?.command;
 if(!c||c.action!=="dispute"||c.trade_id!==trade.id||c.network!==NETWORK||c.coordinator!==COORDINATOR||!roleOf(trade,c.actor)||
  !ed25519.verify(consentBytes(s.signature),tradeCommandBytes(c),consentBytes(c.actor)))throw new Error("Financial dispute opening authorization is invalid.");
 const p=JSON.parse(c.payload);
 if(p.generation!==d.generation||!Array.isArray(p.locks)||p.locks.length!==3||!["matched","funded","payment_sent","cancelling"].includes(p.previousState))
  throw new Error("Financial dispute changed its funding generation or exact inputs.");
 if(p.refresh!==undefined)validateDisputeRefresh(trade,d,p.locks,c.actor,p.refresh);
 if(d.refreshProof){
  verifyDisputeRefreshProof(trade,d,p.locks,p.refresh);
 }else if(JSON.stringify(p.locks)!==JSON.stringify(d.locks)){
  throw new Error("Financial dispute changed its funding generation or exact inputs.");
 }
}

function verifyPriorRuling(trade:Trade,d:TradeDetails,evidenceIDs:unknown){
 if(!d.priorRulingSelection&&!d.priorRulingConsent)return;
 const consent=d.priorRulingConsent,prior=d.priorRuling;
 const actor=consent?.command.actor,executor=actor&&roleOf(trade,actor);
 if(!actor||!consent||!prior||!executor||!d.priorRulingSelection)
  throw new Error("The previously accepted ruling proof is incomplete.");
 const terms=JSON.parse(prior.command.payload);
 if(!Array.isArray(terms.evidenceIDs)||JSON.stringify(evidenceIDs)!==JSON.stringify(terms.evidenceIDs))
  throw new Error("The renewed ruling changes the accepted evidence.");
 const original={...d,ruling:prior,approvers:terms.approvers,executor,rulingSelection:d.priorRulingSelection,rulingConsents:{[actor]:consent}};
 if(!rulingConsent(trade,actor,original)||rulingUsesBitcoin(trade,original)||d.executor&&d.executor!==executor||
  terms.approvers!==d.approvers||!d.allocation||!Array.isArray(terms.allocation)||terms.allocation.length!==d.allocation.length||d.allocation.some((row,i)=>
    ["role","buyerBps","sellerBps","arbiterBps"].some(key=>terms.allocation[i]?.[key]!==row[key as keyof typeof row])))
  throw new Error("The renewed ruling changes the accepted award or executor.");
}
export function verifyRuling(value:TradeInput,payout?:Payout,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value);
 verifyDispute(trade,d);
 const s=d.ruling,c=s?.command;
 if(!c||c.action!=="ruling"||c.actor!==d.arbiter||c.trade_id!==trade.id||c.network!==NETWORK||c.coordinator!==COORDINATOR||
  !schnorr.verify(consentBytes(s.signature),sha256(tradeCommandBytes(c)),consentBytes(d.arbiter)))throw new Error("The platform's ruling signature is invalid.");
 const p=JSON.parse(c.payload);
 verifyPriorRuling(trade,d,p.evidenceIDs);
 if(trade.policy_id!==POLICY||!d.makerBondPaired||d.locks.length!==3||d.outcome!=="dispute"||p.generation!==d.generation||p.dispute!==d.dispute!.command.command_id||
  p.executor!==undefined||p.payout!==undefined||p.penaltySats!=="0"||p.reviewed!==true||!Array.isArray(p.evidenceIDs)||!p.evidenceIDs.length||!p.bundles)
  throw new Error("Financial ruling changes its allocation, fees, penalties or evidence.");
 const roles=approverRoles(p.approvers);
 if(!roles.length||p.approvers!==d.approvers||Object.keys(p.bundles).length!==roles.length||roles.some(role=>!p.bundles[role]))throw new Error("Financial ruling changes its permitted trader signatures.");
 if(!d.allocation||!Array.isArray(p.allocation)||d.allocation.length!==p.allocation.length||d.allocation.some((row,i)=>["role","buyerBps","sellerBps","arbiterBps"].some(key=>p.allocation[i]?.[key]!==row[key as keyof typeof row])))throw new Error("Financial ruling contribution allocation differs.");
 const amounts=allocateContributions(d.locks,d.allocation);
 if(p.feeSats!==amounts.arbiter.toString())throw new Error("Financial platform dispute fee differs from the exact award.");
 if(d.executor&&(!roles.includes(d.executor)||!rulingConsent(trade,participant(trade,d.executor,d).actor,d)))throw new Error("Financial ruling selection is not authenticated.");
 if(!d.executor&&(d.rulingSelection||d.released||d.preparation))throw new Error("Financial ruling has no accepted trader selection.");
 if(payout){const approved=p.bundles[d.executor!] as Payout;
  if(!approved||financialPSBT(approved.signedArkTx).id!==financialPSBT(payout.signedArkTx).id||financialPSBT(approved.pendingProof).id!==financialPSBT(payout.pendingProof).id||
   approved.checkpointTxs.length!==payout.checkpointTxs.length||approved.checkpointTxs.some((cp,i)=>financialPSBT(cp).id!==financialPSBT(payout.checkpointTxs[i]).id))
   throw new Error("Financial ruling differs from the exact selected settlement.");
 }
}

export function verifyRefundConsent(value:TradeInput,payout:Payout,accepted=true,parsed?:TradeDetails){
  const trade=tradeOf(value),d=parsed??details(value),proofs=accepted?[d.cancellation,d.refundConsent]:[d.cancellation];
  if(d.outcome!=="refund"||accepted&&d.cancellation?.command.actor===d.refundConsent?.command.actor)
    throw new Error("Financial refund needs both participants' exact cancellation consent.");
  for(const [i,proof]of proofs.entries()){
    const c=proof?.command;
    if(!c||c.action!==(i===0?"cancel":"refund")||!roleOf(trade,c.actor)||c.trade_id!==trade.id||c.network!==NETWORK||
      c.coordinator!==COORDINATOR||!ed25519.verify(unhex(proof.signature),tradeCommandBytes(c),unhex(c.actor)))
      throw new Error("Financial refund cancellation consent is missing or invalid.");
    const approved=JSON.parse(c.payload).payout as Payout;
    if(!approved||financialPSBT(approved.signedArkTx).id!==financialPSBT(payout.signedArkTx).id||
      approved.checkpointTxs.length!==payout.checkpointTxs.length||approved.checkpointTxs.some((cp,j)=>financialPSBT(cp).id!==financialPSBT(payout.checkpointTxs[j]).id)||
      financialPSBT(approved.pendingProof).id!==financialPSBT(payout.pendingProof).id)
      throw new Error("Financial refund differs from the participants' exact cancellation consent.");
  }
}

export function verifyReleaseConsent(value:TradeInput,payout:Payout,parsed?:TradeDetails){
  // The coordinator owns the arbiter key. Its hints/partial signatures cannot
  // authorize automatic seller signing: require the seller's exact signed intent.
  const trade=tradeOf(value),d=parsed??details(value);
  if(d.outcome==="early_refund"){
    verifyEarlyCancellation(trade,d);const leg=d.earlyCancellation!.returns[participant(trade,payoutExecutor(trade,d),d).actor];
    if(!leg||leg.batch||[payout.signedArkTx,payout.pendingProof,...payout.checkpointTxs].length!==[leg.payout.signedArkTx,leg.payout.pendingProof,...leg.payout.checkpointTxs].length||
      [payout.signedArkTx,payout.pendingProof,...payout.checkpointTxs].some((item,i)=>financialPSBT(item).id!==financialPSBT([leg.payout.signedArkTx,leg.payout.pendingProof,...leg.payout.checkpointTxs][i]).id))throw new Error("Financial early return changed after approval.");
    return;
  }
  if(d.outcome==="dispute"){verifyRuling(trade,payout,d);return;}
  if(d.outcome==="refund"){verifyRefundConsent(trade,payout,true,d);return;}
  const withdrawal=d.outcome==="withdrawal",pairing=d.outcome==="pairing",proof=pairing?d.pairingConsent:d.releaseConsent,c=proof?.command,owner=withdrawal||pairing?d.maker:participant(trade,"seller",d);
  if(!c||c.action!==(pairing?"pair_bond":withdrawal?"withdraw":"release")||c.actor!==owner.actor||c.trade_id!==trade.id||c.network!==NETWORK||c.coordinator!==COORDINATOR||
    !ed25519.verify(unhex(proof.signature),tradeCommandBytes(c),unhex(owner.actor)))
    throw new Error(withdrawal?"Financial trade maker withdrawal authorization is missing or invalid.":"Financial trade seller release authorization is missing or invalid.");
  const approved=JSON.parse(c.payload).payout as Payout;
  if(!approved||financialPSBT(approved.signedArkTx).id!==financialPSBT(payout.signedArkTx).id||approved.checkpointTxs.length!==payout.checkpointTxs.length||
    approved.checkpointTxs.some((cp,i)=>financialPSBT(cp).id!==financialPSBT(payout.checkpointTxs[i]).id)||
    financialPSBT(approved.pendingProof).id!==financialPSBT(payout.pendingProof).id)
    throw new Error(withdrawal?"Financial trade withdrawal differs from the maker's exact authorization.":"Financial trade release differs from the seller's exact authorization.");
}

export function tradeInputs(value:TradeInput,parsed?:TradeDetails){
  const trade=tradeOf(value),d=parsed??details(value);
  return d.locks.map(coin=>{
    const policy=binding(trade,coin.role,d),contract=escrowContract(policy),keys=policy.keys;
    const pubkeys=(coin.role==="maker_bond"&&!policy.paired?[keys[trade.maker_role],keys.arbiter,keys.operator]:(["dispute","early_refund"].includes(d.outcome??"")?[keys[payoutExecutor(trade,d)],keys.arbiter,keys.operator]:[keys.buyer,keys.seller,keys.operator]))
      .map(unhex);
    const cooperative=MultisigTapscript.encode({pubkeys});
    return {txid:coin.txid,vout:coin.vout,value:coin.value,script:coin.script,tapTree:contract.encode(),
      tapLeafScript:contract.findLeaf(hex(cooperative.script))};
  });
}

export function payoutTemplate(wallet:Pick<Wallet,"serverUnrollScript">,value:TradeInput){
  const plan=settlementPlan(value);
  return payoutTransactions(wallet,tradeInputs(plan,plan.details),payouts(plan,plan.details));
}

export function rolloverTemplate(wallet:Pick<Wallet,"serverUnrollScript">,trade:Trade,fresh:TradeDetails){
  const d=details(trade),bond=d.locks[0];
  if(d.locks.length!==1||bond.role!=="maker_bond"||bond.value!==Number(trade.maker_bond_sats)||
    bond.script!==hex(escrowContract(binding(trade,"maker_bond",d)).pkScript))
    throw new Error("The original offer deposit differs from its signed terms.");
  return payoutTransactions(wallet,tradeInputs(trade,d),[{
    script:escrowContract(binding(trade,"maker_bond",fresh)).pkScript,amount:BigInt(bond.value)
  }]);
}

export function takeReturnTemplate(wallet:Pick<Wallet,"serverUnrollScript">,candidate:Trade,payer:string,locks:LockedOutput[]){
  const d=details(candidate),role=roleOf(candidate,payer);
  if(candidate.state!=="listed"||candidate.taker!==payer||!d.taker||!d.directFunding||!role)
    throw new Error("A take return needs the exact prospective payer.");
  const targets=fundingTargets(candidate,payer,d);
  if(locks.length!==targets.length||!locks.length||locks.some((lock,i)=>lock.vout!==i||lock.txid!==locks[0].txid||
    lock.role!==targets[i].binding.role||lock.value!==targets[i].value||lock.script!==hex(escrowContract(targets[i].binding).pkScript)))
    throw new Error("The take return differs from the selected contribution.");
  // This projection selects the existing payer + arbiter leaf. The return
  // itself is separate from early cancellation and returns the entire take.
  const inputs=tradeInputs(candidate,{...d,locks,outcome:"early_refund",executor:role});
  const script=ArkAddress.decode(d.taker.address).pkScript;
  return payoutTransactions(wallet,inputs,[{script,amount:locks.reduce((sum,lock)=>sum+BigInt(lock.value),0n)}]);
}

function payoutTransactions(wallet:Pick<Wallet,"serverUnrollScript">,inputs:ReturnType<typeof tradeInputs>,
  outputs:Parameters<typeof buildOffchainTx>[1]){
  // Public SDK state follows its signer-rotation policy. An independent info
  // read adds a round trip and can mix epochs with the existing wallet.
  const txs=buildOffchainTx(inputs,outputs,wallet.serverUnrollScript);
  const message={type:"get-pending-tx" as const,expire_at:0};
  const proof=Intent.create(message,inputs.map(input=>({...input,createdAt:new Date(),isUnrolled:false,virtualStatus:{state:"settled" as const},
    status:{confirmed:true},proofTapLeafScript:input.tapLeafScript,forfeitTapLeafScript:input.tapLeafScript})),[]);
  return {...txs,proof};
}

export function validatePayoutBundle(value:TradeInput,payout:Payout,template:Awaited<ReturnType<typeof payoutTemplate>>,required:string[]){
  const plan=settlementPlan(value),trade=plan.trade,d=plan.details;
  const tx=financialPSBT(payout.signedArkTx),proof=financialPSBT(payout.pendingProof);
  if(tx.id!==template.arkTx.id||proof.id!==template.proof.id||payout.checkpointTxs.length!==template.checkpoints.length)throw new Error("Financial trade payout bytes differ from the approved template.");
  const inputBinding=(signed:Transaction,expected:Transaction,index:number)=>{
    const actual=signed.getInput(index),base=expected.getInput(index);
    // Transaction IDs omit PSBT signing metadata. Bind the original value,
    // script and exact cooperative leaf before adding any signature.
    if(actual.witnessUtxo?.amount!==base.witnessUtxo?.amount||!actual.witnessUtxo||!base.witnessUtxo||
      hex(actual.witnessUtxo.script)!==hex(base.witnessUtxo.script)||actual.tapLeafScript?.length!==1||
      !base.tapLeafScript||hex(actual.tapLeafScript[0][1])!==hex(base.tapLeafScript[0][1]))
      throw new Error("Financial trade signing metadata differs from the approved template.");
  };
  inputBinding(proof,template.proof,0);
  const checkpoints:Transaction[]=[];
  const executor=["dispute","early_refund"].includes(d.outcome??"")?payoutExecutor(plan,d):undefined;
  for(let i=0;i<d.locks.length;i++){
    const cp=financialPSBT(payout.checkpointTxs[i]),bind=binding(trade,d.locks[i].role,d),keys=bind.keys;
    if(cp.id!==template.checkpoints[i].id)throw new Error("Financial trade checkpoint differs.");
    inputBinding(tx,template.arkTx,i);inputBinding(cp,template.checkpoints[i],0);inputBinding(proof,template.proof,i+1);
    const signers=d.locks[i].role==="maker_bond"&&!bind.paired?[keys[trade.maker_role],keys.arbiter,keys.operator]:(executor?[keys[executor],keys.arbiter,keys.operator]:[keys.buyer,keys.seller,keys.operator]);
    const check=required.filter(key=>signers.includes(key));
    if(check.length||tx.getInput(i).tapScriptSig?.length)verifyTapscriptSignatures(tx,i,check);
    if(check.length||cp.getInput(0).tapScriptSig?.length)verifyTapscriptSignatures(cp,0,check);
    if(check.length||proof.getInput(i+1).tapScriptSig?.length)verifyTapscriptSignatures(proof,i+1,check,[],[1]); // Public Intent uses SIGHASH_ALL.
    if(i===0&&(check.length||proof.getInput(0).tapScriptSig?.length))verifyTapscriptSignatures(proof,0,check,[],[1]);
    checkpoints.push(cp);
  }
  return {arkTx:tx,checkpoints,proof};
}

export function verifyPayoutPreparation(wallet:Pick<Wallet,"serverUnrollScript">,value:TradeInput,preparation:PayoutPreparation){
  const plan=settlementPlan(value),d=plan.details;
  if(!d.released||!preparation?.response||!Array.isArray(preparation.checkpoints))throw new Error("Financial exact payout preparation is missing.");
  const required=[d.arbiter,...(!["dispute","early_refund"].includes(d.outcome??"")?[participant(plan,payoutPeer(plan,d),d).key]:[])];
  validatePayoutBundle(plan,d.released,payoutTemplate(wallet,plan),required);
  verifyReleaseConsent(plan,d.released,d);
  const request=withholdCheckpoints(d.released);
  verifySubmissionResponse(request,preparation.response,d.operator);
  const complete=(tx:Transaction,index:number)=>{
    const leaf=tx.getInput(index).tapLeafScript?.[0]?.[1];
    if(!leaf)throw new Error("Financial payout recovery leaf is missing.");
    verifyTapscriptSignatures(tx,index,MultisigTapscript.decode(leaf.slice(0,-1)).params.pubkeys.map(hex));
  };
  const final=financialPSBT(preparation.response.finalArkTx);
  for(let i=0;i<final.inputsLength;i++)complete(final,i);
  for(const {server} of matchServerCheckpoints(preparation.checkpoints,request.checkpointTxs.map(financialPSBT),"trade payout recovery"))complete(server,0);
}

export function verifyTradePayment(
  request:Submit,
  payment:{
    destination:string;
    owned:number[];
    trade?:{
      member:TradeMember;
      snapshot:Trade;
      pendingProof:string;
      checkpointTxs?:string[];
      purpose?:"recipient-approval";
      takeFunding?:string;
    };
  },
){
  if(!payment.trade)return;
  if(payment.trade.checkpointTxs){
    const withheld=withholdCheckpoints({...request,checkpointTxs:payment.trade.checkpointTxs});
    if(JSON.stringify(withheld)!==JSON.stringify(request))throw new Error("Financial trade checkpoint shares differ from the exact unsigned request.");
  }
  const {member,snapshot}=payment.trade,plan=settlementPlan(snapshot),d=plan.details;
  if(payment.trade.takeFunding){
    const tx=financialPSBT(request.signedArkTx),inputs=selectedInputs(request),targets=fundingTargets(snapshot,member.actor,d),out=tx.getOutput(0);
    if(!d.directFunding||snapshot.state!=="listed"||snapshot.taker!==member.actor||d.taker?.address!==member.address||
      d.generation!==member.generation||snapshot.id!==member.id||!targets.length||inputs.length!==targets.length||
      JSON.stringify(payment.owned)!=="[0]"||tx.outputsLength!==2||hex(tx.getOutput(1).script!)!==hex(P2A.script)||tx.getOutput(1).amount!==0n||
      hex(out.script!)!==hex(ArkAddress.decode(member.address).pkScript)||out.amount!==targets.reduce((sum,t)=>sum+BigInt(t.value),0n)||
      targets.some((target,vout)=>!inputs.some(input=>input.txid===payment.trade!.takeFunding&&input.vout===vout&&
        input.value===BigInt(target.value)&&input.script===hex(escrowContract(target.binding).pkScript))))
      throw new Error("Financial losing take return differs from its exact inputs or payer.");
    return;
  }
  const role=roleOf(plan,member.actor),expected=payouts(plan,d),inputs=selectedInputs(request),tx=financialPSBT(request.signedArkTx);
  if(payment.trade.purpose!==undefined&&(payment.trade.purpose!=="recipient-approval"||
    d.outcome==="withdrawal"||role!==payoutPeer(plan,d)||role===payoutExecutor(plan,d)))
    throw new Error("Financial recipient approval cannot authorize this wallet's dispatch.");
  if(d.outcome==="withdrawal"){
    const locked=d.locks[0],input=inputs[0],out=tx.getOutput(0);
    if(member.actor!==snapshot.maker||member.address!==d.maker.address||member.id!==snapshot.id||member.generation!==d.generation||
      !payment.destination||payment.owned.length!==1||payment.owned[0]!==0||tx.outputsLength!==2||inputs.length!==1||
      hex(out.script!)!==hex(expected[0].script)||out.amount!==BigInt(snapshot.maker_bond_sats)||input.txid!==locked.txid||input.vout!==locked.vout||
      input.script!==locked.script||input.value!==BigInt(snapshot.maker_bond_sats)||hex(escrowContract(binding(plan,"maker_bond",d)).pkScript)!==locked.script||
      hex(tx.getOutput(1).script!)!==hex(P2A.script)||tx.getOutput(1).amount!==0n)
      throw new Error("Financial withdrawal must return the exact maker bond to its wallet.");
    return;
  }
  if(!role||member.id!==snapshot.id||member.generation!==d.generation||!payment.destination||
    JSON.stringify(payment.owned)!==JSON.stringify(ownedPayouts(plan,role,d))||tx.outputsLength!==expected.length+1||inputs.length!==d.locks.length||
    d.outcome!=="refund"&&d.outcome!=="dispute"&&d.outcome!=="pairing"&&d.outcome!=="early_refund"&&d.locks.length!==3||
    d.outcome==="pairing"&&role!==payoutExecutor(plan,d))
    throw new Error("Financial trade payout consent differs.");
  const bundle:Payout={...request,checkpointTxs:payment.trade.checkpointTxs??request.checkpointTxs,pendingProof:payment.trade.pendingProof};
  if(d.outcome==="pairing"&&d.directFunding)verifyReleaseConsent(plan,bundle,d);
  if(d.outcome==="dispute"){
    verifyRuling(plan,bundle,d);
    if(role===payoutExecutor(plan,d)&&!rulingConsent(plan,member.actor,d))throw new Error("Financial dispute selection is not authenticated.");
  }
  if(d.outcome==="early_refund"){
    if(role!==payoutExecutor(plan,d)&&payment.trade.purpose!=="recipient-approval")throw new Error("Financial early return belongs to another trader.");
    verifyReleaseConsent(plan,bundle,d);
  }
  if(d.outcome==="refund")verifyRefundConsent(plan,bundle,true,d);
  for(let i=0;i<d.locks.length;i++){
    const locked=d.locks[i],input=inputs[i];
    if(input.txid!==locked.txid||input.vout!==locked.vout||
      input.script!==locked.script||input.value!==BigInt(locked.value)||hex(escrowContract(binding(plan,locked.role,d)).pkScript)!==locked.script)
      throw new Error("Financial trade payout inputs or allocation differ.");
  }
  if(expected.some((out,i)=>hex(tx.getOutput(i).script!)!==hex(out.script)||tx.getOutput(i).amount!==out.amount)||
    hex(tx.getOutput(expected.length).script!)!==hex(P2A.script)||tx.getOutput(expected.length).amount!==0n||
    inputs.reduce((sum,input)=>sum+input.value,0n)!==expected.reduce((sum,out)=>sum+out.amount,0n))
    throw new Error("Financial trade payout allocation must conserve all funds.");
}

export function chatCommitment(value:TradeInput,actor:string,text:string,salt:string,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value);
 if(!roleOf(trade,actor)||typeof text!=="string"||text.length>2000||!/^[0-9a-f]{64}$/.test(salt))
  throw new Error("Financial chat opening is invalid.");
 return hex(sha256(new TextEncoder().encode(JSON.stringify(["arket.chat-opening.v1",NETWORK,COORDINATOR,trade.id,d.generation,actor,text,salt]))));
}

export function chatTranscriptDigest(proofs:SignedTradeCommand[]){
 const hashes=proofs.map(proof=>{
  if(!proof||!/^[0-9a-f]{128}$/.test(proof.signature))throw new Error("Financial frozen chat signature is invalid.");
  return hex(sha256(new Uint8Array([...tradeCommandBytes(proof.command),...consentBytes(proof.signature)])));
 });
 return hex(sha256(new TextEncoder().encode(JSON.stringify(hashes))));
}
