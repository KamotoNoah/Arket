import {verifyRenewalQueue, type RenewalQueue} from "./renewal-queue";
import {verifyActorMessage,verifyAuthorityMessage} from "./signatures";
import {equalBytes} from "@noble/curves/utils.js";
import {sha256} from "@noble/hashes/sha2.js";
import {
  ArkAddress, CSVMultisigTapscript, DefaultVtxo, VtxoScript,
  Proof, OperatorKeyTweak, VtxoTaprootTree, getArkPsbtFields, setArkPsbtField,
  MultisigTapscript,
  P2A,
  Transaction,
  buildOffchainTx,
  verifyTapscriptSignatures,
  type ProofInput,
  type Wallet,
} from "@arkade-os/sdk";
import {escrowPath,offerPath,releasePolicy} from "../wallet/contracts.gen";
import {jointOperation,offlineOperation,pairingBinding,pairingTree,type SaleSource} from "../wallet/offline-pairing-contract";
import {clearEscrowTrees, escrowContract, escrowScript, escrowRecipient, type EscrowBinding} from "../wallet/contracts";
import {
  financialPSBT,
  parseSubmit,
  matchCheckpoints,
  verifySubmissionResponse,
  withholdCheckpoints,
  type PendingTx,
  type Submit,
} from "../wallet/psbt";
import {POLICY,NETWORK,COORDINATOR,TradeValidationError,hex,unhex,type Trade} from "../protocol";
import {secp256k1} from "@noble/curves/secp256k1.js";
import {CHAIN,knownSigner,signerSuccessor} from "../deployment";
import type {components} from "../api.gen";
import {validEscrowReserve,optionCoverage,selectedPayment,validPaymentDuration,type SWIFTProfile} from "./payment-timing";
import {validListingDuration} from "./offer-limits";
import {allocateContributions,contributionAmount,contributionOwner,lockRoles,type LockRole,type ContributionRole,depositSats,settlementOutputs,makerFeeSats,takerFeeSats,takeAmountIssue,DEFAULT_ECONOMICS,validEconomics,tradeRange,matchedPenalty,penaltySats,platformPenaltySats,publishedSaleLimit,type Allocation} from "./terms";

import {currencyInfo,validStoredPaymentMethods,validContractDescription,satsForFiat,type ExchangeRate} from "./catalog";
import {verifyRate} from "./rates";
import {
  completeLock,escrowSigner,currentEscrowRenewal,hasBothEscrowLocks,jointPaymentReady,makerBondMaturity,canCloseMakerTimeout,offlineBuyerPaired,
  needsEscrowRenewal,participantRole,quietPaymentEscrow,readTradeDetails,sameEscrowLocks,sameSignedFields,sellerFunded,
} from "./lifecycle";
export type TradeCommand=components["schemas"]["TradeCommand"];
export type SignedTradeCommand=components["schemas"]["SignedTradeCommand"];
type DirectFundingTerms=components["schemas"]["DirectFundingTerms"];
export type TakeTerms=components["schemas"]["TakeTerms"];
export type Payout=Submit&{pendingProof:string};
export type RulingApprovers="buyer"|"seller"|"either";
export const approverRoles=(choice?:RulingApprovers):("buyer"|"seller")[]=>choice==="either"?["buyer","seller"]:choice==="buyer"||choice==="seller"?[choice]:[];
export type TradeMember={protocol:"arket.market.v1";coordinator:{network:typeof NETWORK;authority:string};
  id:string;generation:string;actor:string;address:string;descriptor:string;params:Record<string,string>};
export type Participant={actor:string;key:string;chat:string;address:string;payoutKey:string;bitcoinAddress:string;appearance?:string};
export type LockedOutput={role:EscrowBinding["role"];txid:string;vout:number;value:number;script:string;signer?:string};
export type DisputeRefresh={proof:string;message:string;forfeits:string[];feeSats?:number;queue?:RenewalQueue;nextSigner?:string};
export type EscrowRenewalSponsor={coin:ProofInput;script:string;feeSats:number};
type DisputeRefreshProof={commitmentTxid:string;locks:LockedOutput[];refreshedAt:number;signature:string};
export type BitcoinAncestorFees={feeSats:number;children:string[];budget:{id:string;limit:number}};
// Retry timing is advisory. Only the original lock and observed payout
// determine whether the maker's deposit has actually been spent.
type MakerBondClaim={at:number;operation:string;arkTx:string;checkpoint:string;observed?:boolean;timelockRetryAt?:number};
// The coordinator's JSON field names are checked against this recorded shape.
// Settlement plans may attach their own transient choices below.
type RecordedTradeDetails={latestMatchAt:number;paymentOptions:import("./payment-timing").PaymentOption[];reserve:number;swift?:SWIFTProfile;escrowExpiresAt?:number;followUpAt?:number;followUpFlaggedAt?:number;contractDescription?:string;minimumFiat:string;premiumBps?:number;directFunding:DirectFundingTerms;fundingDeadline?:number;
  // The single authenticated clock starts at the funded transition, which
  // can be the joint match itself. Later payout approval never restarts it.
  paymentReadyAt?:number;deadline?:number;
  timingProof?:{method:string;window:number;readyAt:number;deadline:number;signature:string};
  matchedAt?:number;
  matchProof?:{window:number;matchedAt:number;signature:string};
  publicDuration:number;publicUntil?:number;draftExpiresAt?:number;discardedAt?:number;
  makerStanding?:string;takerStanding?:string;paymentMethod:string;rate:ExchangeRate;acceptedRate?:ExchangeRate;generation:string;maker:Participant;taker?:Participant;arbiter:string;operator:string;
  offlinePairing?:components["schemas"]["OfflinePairing"];
  buyerPermit?:string;
  salePermit?:string;
  makerBondPaired?:true;pairingConsent?:SignedTradeCommand;pairingSignatures?:string;
  bitcoin?:{handoff?:string;progress?:{stage:string;txid?:string;step:number;total:number};operation:string;digest:string;generation:string;ruling:string;preparation:string;parent:string;child:string;feeSats:number;feeRate:number;feeAddress:string;feeRoots:Record<string,string>;consent:SignedTradeCommand;
    ancestors:BitcoinAncestorFees;
    observed?:{txid:string;blockHash:string;height:number}[]};
  outcome?:"withdrawal"|"refund"|"dispute"|"pairing"|"early_refund";
  rollover?:{operation:string};
  expiryReturn?:MakerBondClaim;
  jointReturn?:{take:SignedTradeCommand;approval:SignedTradeCommand};
  earlyCancellation?:{penalty?:MakerBondClaim;consent:SignedTradeCommand;makerTimeout?:true;returns:Record<string,{automatic?:true;swept?:true;batch?:true;consent:SignedTradeCommand;payout:Payout;preparation?:PayoutPreparation;observed?:string}>};
  paymentReport?:SignedTradeCommand;renewedRelease?:true;
  renewalHistory?:{consent:SignedTradeCommand;proof:DisputeRefreshProof}[];readinessProof?:DisputeRefreshProof;readinessRenewal?:SignedTradeCommand;dispute?:SignedTradeCommand;renewal?:SignedTradeCommand;refreshProof?:DisputeRefreshProof;disputeRotations?:SignedTradeCommand[];statementDeadline?:number;disputeTranscript?:string[];disputeTranscriptDigest?:string;evidence?:Record<string,SignedTradeCommand>;priorRuling?:SignedTradeCommand;priorRulingConsent?:SignedTradeCommand;priorRulingSelection?:TradeDetails["rulingSelection"];ruling?:SignedTradeCommand;
  bitcoinRecoveryRuling?:string;approvers?:RulingApprovers;rulingSelection?:{consentDigest:string;signature:string};executor?:"buyer"|"seller";allocation?:Allocation;rulingConsents?:Record<string,SignedTradeCommand>;
  cancellation?:SignedTradeCommand;refundConsent?:SignedTradeCommand;
  cancellationState?:"matched"|"funded"|"payment_sent";
  funding?:Record<string,{operation:string;locks:LockedOutput[]|null}>;
  makerConsent:SignedTradeCommand;takerConsent?:SignedTradeCommand;
  releaseConsent?:SignedTradeCommand;
  feeIndex?:number;feeAddress:string;feeKey?:string;delay:number;locks:LockedOutput[];payout?:Payout;released?:Payout;
  preparation?:PayoutPreparation};
export type TradeDetails=RecordedTradeDetails&{makerTimeout?:true};
type PayoutPreparation={response:PendingTx;checkpoints:string[]};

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
type SettlementPlanOptions={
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
function isSettlementPlan(value:unknown):value is SettlementPlan{
  return !!value&&typeof value==="object"&&settlementPlanBrand in value;
}
function tradeOf(value:TradeInput):Trade{
  return isSettlementPlan(value)?value.trade:value;
}
export const tradeMembershipRequired = "Financial trade membership must be recovered before continuing.";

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
      return needsEscrowRenewal(trade,d);
    },
    get eligible(){return disputed||selected&&rulingConsent(trade,actor,d);},
  };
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
      locks:options.locks??baseDetails.locks.filter(lock=>binding(baseTrade,lock.role,baseDetails).owner===role),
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
  const {paymentMethod:method,swift,reserve}=terms;
  const route=method==="swift"?swift:undefined;
  const cap=selectedPayment(terms).seconds,window=terms.paymentOptions[0].seconds;
  return new TextEncoder().encode(["arket.match.v4",COORDINATOR,NETWORK,POLICY,tradeID,terms.generation,
    window,terms.matchedAt,method,cap,reserve,route?.currency??"",route?.route??""].join("|"));
}
export function timingProofBytes(tradeID:string,generation:string,proof:Omit<NonNullable<TradeDetails["timingProof"]>,"signature">):Uint8Array{
  return new TextEncoder().encode(`arket.timing.v3|${COORDINATOR}|${NETWORK}|${POLICY}|${tradeID}|${generation}|${proof.window}|${proof.readyAt}|${proof.deadline}|${proof.method}`);
}
// Four hours, matching the coordinator's product floor for new offers.
export function takeAccountBinding(account:string,tradeID:string,generation:string){
  return hex(sha256(new TextEncoder().encode(JSON.stringify(["arket.take-account.v1",account,tradeID,generation]))));
}
export function tradeCommandSlot(command:Pick<TradeCommand,"trade_id"|"action"|"expected_revision"|"payload">){
  const payloadDigest=hex(sha256(new TextEncoder().encode(command.payload)));
  return `${command.trade_id}:${command.action}:${command.expected_revision}:${payloadDigest}`;
}
export function verifyTakeObservation(signed:SignedTradeCommand,authority:string,fundingWindow:number,paymentWindow:number,at:number,reserve:number){
  const proof=signed.take_observation;
  if(!proof||!Number.isSafeInteger(proof.observedAt)||!Number.isSafeInteger(proof.usableUntil)||
    proof.observedAt<=0||proof.observedAt>at||proof.usableUntil-at<fundingWindow+paymentWindow+reserve)throw new TradeValidationError("The take observation lacks exact escrow coverage.");
  const body=["arket.take-observation.v1",hex(sha256(tradeCommandBytes(signed.command))),String(proof.observedAt),String(proof.usableUntil)];
  if(!verifyAuthorityMessage(authority,proof.signature,new TextEncoder().encode(JSON.stringify(body))))
    throw new TradeValidationError("The take observation does not authenticate this exact contribution.");
}
export function checkpointTrade(value:TradeInput):Trade{
  const trade=tradeOf(value),d=details(value);
  // Signed terms/key locators are essential consent. Encrypted exchange,
  // display state and previous PSBT responses are reconstructible elsewhere;
  // copying them here also wastes the bounded recovery budget.
  return {...trade,details:JSON.stringify({contractDescription:d.contractDescription,minimumFiat:d.minimumFiat,premiumBps:d.premiumBps,directFunding:d.directFunding,fundingDeadline:d.fundingDeadline,paymentReadyAt:d.paymentReadyAt,deadline:d.deadline,timingProof:d.timingProof,matchedAt:d.matchedAt,matchProof:d.matchProof,latestMatchAt:d.latestMatchAt,paymentOptions:d.paymentOptions,swift:d.swift,reserve:d.reserve,escrowExpiresAt:d.escrowExpiresAt,publicDuration:d.publicDuration,publicUntil:d.publicUntil,followUpAt:d.followUpAt,followUpFlaggedAt:d.followUpFlaggedAt,draftExpiresAt:d.draftExpiresAt,discardedAt:d.discardedAt,paymentMethod:d.paymentMethod,rate:d.rate,acceptedRate:d.acceptedRate,generation:d.generation,offlinePairing:d.offlinePairing,buyerPermit:d.buyerPermit,makerBondPaired:d.makerBondPaired,pairingConsent:d.pairingConsent,maker:d.maker,taker:d.taker,arbiter:d.arbiter,
    salePermit:d.salePermit,operator:d.operator,feeIndex:d.feeIndex,feeAddress:d.feeAddress,feeKey:d.feeKey,delay:d.delay,locks:d.locks,makerConsent:d.makerConsent,takerConsent:d.takerConsent,outcome:d.outcome,jointReturn:d.jointReturn,
    cancellation:d.cancellation,cancellationState:d.cancellationState,refundConsent:d.refundConsent,expiryReturn:d.expiryReturn,rollover:d.rollover,earlyCancellation:d.earlyCancellation,paymentReport:d.paymentReport,renewedRelease:d.renewedRelease,releaseConsent:d.renewedRelease?d.releaseConsent:undefined,renewalHistory:d.renewalHistory,readinessProof:d.readinessProof,readinessRenewal:d.readinessRenewal,dispute:d.dispute,refreshProof:d.refreshProof,disputeRotations:d.disputeRotations,
    disputeTranscriptDigest:d.disputeTranscriptDigest,statementDeadline:d.statementDeadline,
    priorRuling:d.priorRulingConsent?d.priorRuling:undefined,priorRulingConsent:d.priorRulingConsent,priorRulingSelection:d.priorRulingSelection,
    ruling:d.ruling,approvers:d.approvers,rulingSelection:d.rulingSelection,executor:d.executor,allocation:d.allocation,rulingConsents:d.rulingConsents,bitcoin:d.bitcoin})};
}
export const roleOf=(value:TradeInput,actor:string)=>participantRole(tradeOf(value),actor);
export function validateTradePolicy(value:TradeInput,parsed?:TradeDetails){
  const trade=tradeOf(value);
  if(!validEconomics(trade.economics))throw new Error("Financial trade limits, fees or penalties are invalid.");
  const economics=trade.economics??DEFAULT_ECONOMICS;
  if(!/^[1-9][0-9]{2,9}$/.test(trade.principal_sats))throw new Error("Financial trade principal is outside the allowed range.");
  if(!trade.minimum_sats||!trade.maximum_sats||!trade.maximum_fiat_minor)throw new Error("Financial current offer range is missing.");
  const d=parsed??details(value);
  const direct=d.directFunding;
  if(!makerBondMaturity(d))
    throw new Error("Financial trade changed its signed funding terms.");
  const joint=d.offlinePairing?.joint;
  const fixedSale=trade.maker_role==="seller"&&!direct.autoPairBuyer&&direct.autoPairSellerMaxSats===undefined&&
    trade.minimum_sats===trade.maximum_sats&&d.minimumFiat===trade.maximum_fiat_minor&&trade.fiat_minor===d.minimumFiat;
  const automaticBuy=trade.maker_role==="buyer"&&direct.autoPairBuyer===true;
  if(direct.readyOnJoint!==undefined&&(typeof direct.readyOnJoint!=="boolean"||direct.readyOnJoint&&!automaticBuy&&!fixedSale)||
    joint!==undefined&&(typeof joint!=="boolean"||joint&&!automaticBuy&&
      !(fixedSale&&direct.readyOnJoint&&d.offlinePairing?.limitSats===publishedSaleLimit(trade))))
    throw new TradeValidationError("Joint funding requires an automatic buy offer or a fixed sale.");
  // A shared or deferred sale can still pair separately. Only a sale funded
  // alongside the deposit can advertise its permit to a prospective buyer.
  if(d.salePermit!==undefined&&(!fixedSale||!joint||typeof d.salePermit!=="string"||!/^[0-9a-f]{128}$/.test(d.salePermit)))
    throw new TradeValidationError("The seller’s funding approval differs from the offer.");
  if(d.buyerPermit!==undefined
    ?trade.maker_role!=="buyer"||d.offlinePairing?.limitSats!=="0"||!/^[0-9a-f]{128}$/.test(d.buyerPermit)
    :trade.maker_role==="buyer"&&d.offlinePairing&&trade.state!=="draft")
    throw new TradeValidationError("The buyer’s deposit approval differs from the offer.");
  // Only current funding and cancellation shapes can authorize an effect.
  // An unknown settlement choice must never fall through to ordinary release.
  if(Object.keys(d).some(key=>key.startsWith("bitcoin")&&key!=="bitcoin"&&key!=="bitcoinRecoveryRuling")||
    Object.keys(direct).some(key=>key!=="fundingWindow"&&key!=="autoPairBuyer"&&key!=="autoPairSellerMaxSats"&&key!=="readyOnJoint")||
    Object.keys(d.earlyCancellation??{}).some(key=>!["consent","makerTimeout","penalty","returns"].includes(key))||
    Object.values(d.funding??{}).some(f=>Object.keys(f).some(key=>key!=="operation"&&key!=="locks"))||
    !Array.isArray(d.locks)||d.locks.length>1&&!hasBothEscrowLocks(d)||d.locks.some(l=>!lockRoles.includes(l.role)))
    throw new Error("Financial trade has unsupported escrow terms.");
  const sats=BigInt(trade.principal_sats);
  const minimum=BigInt(trade.minimum_sats!),maximum=BigInt(trade.maximum_sats!);
  const cap=direct.autoPairSellerMaxSats;
  if(cap!==undefined&&(trade.maker_role!=="seller"||direct.autoPairBuyer||cap!==trade.maximum_sats||
    minimum!==maximum||d.minimumFiat!==trade.maximum_fiat_minor||trade.fiat_minor!==d.minimumFiat))
    throw new TradeValidationError("The automatic sale limit differs from the original fixed offer.");
  const methods=Array.isArray(d.paymentOptions)&&d.paymentOptions.map(o=>o?.method);
  if(!validStoredPaymentMethods(methods)||!methods.includes(d.paymentMethod))
    throw new TradeValidationError("Invalid signed payment options.");
  if(sats<BigInt(economics.minSats)||sats>BigInt(economics.maxSats)||trade.policy_id!==POLICY||!currencyInfo(trade.fiat_currency)||!validListingDuration(d.publicDuration)||
    minimum<BigInt(economics.minSats)||maximum>BigInt(economics.maxSats)||minimum>maximum||
    trade.maker_bond_sats!==depositSats(maximum,economics).toString()||trade.taker_bond_sats!==depositSats(sats,economics).toString()||
    trade.maker_fee_sats!==makerFeeSats(sats,economics).toString()||trade.taker_fee_sats!==takerFeeSats(sats,economics).toString())
    throw new Error("Financial trade amount, bond or fee policy differs.");
  if(!/^[1-9][0-9]*$/.test(d.minimumFiat)||BigInt(d.minimumFiat)>BigInt(trade.maximum_fiat_minor)||BigInt(trade.maximum_fiat_minor)>1_000_000_000n||BigInt(trade.fiat_minor)<BigInt(d.minimumFiat)||BigInt(trade.fiat_minor)>BigInt(trade.maximum_fiat_minor)||d.rate.currency!==trade.fiat_currency||d.acceptedRate&&d.acceptedRate.currency!==trade.fiat_currency||satsForFiat(d.minimumFiat,d.rate,d.premiumBps)!==trade.minimum_sats||satsForFiat(trade.maximum_fiat_minor,d.rate,d.premiumBps)!==trade.maximum_sats||satsForFiat(trade.fiat_minor,d.acceptedRate??d.rate,d.premiumBps)!==trade.principal_sats)throw new Error("Financial price differs from the signed currency amount and rate.");
}
type TradeVerificationOptions={
  wallet?:Pick<Wallet,"serverUnrollScript">;
  operator?:string;
  arbiter?:string;
  feeAddress?:string;
  delay?:number;
  verifiedPairings?:Set<string>;
};
// Identify the publication output and the transaction that replaces it, even
// after renewal or when the peer cannot see the seller's private spend.
// This reads the recorded terms only. Spending still requires verifyTradeConsent.
export function pairingEvidence(trade:Trade,d=details(trade)){
  const consent=d.pairingConsent;
  if(!consent)return;
  const p=JSON.parse(consent.command.payload);
  if(p.generation!==d.generation||!Array.isArray(p.locks)||p.locks.length!==1||
    p.locks[0]?.role!=="maker_bond"||p.locks[0].signer!==undefined)
    throw new Error("Financial paired deposit changed its original generation or publication output.");
  const publication:LockedOutput=p.locks[0];
  if(d.offlinePairing?.operation!==undefined){
    const {limitSats,operation}=d.offlinePairing;
    if(!d.taker||p.limitSats!==limitSats||p.operation!==undefined||p.shared!==undefined&&p.saleTxid===undefined||
      p.securePrincipal!==undefined||p.payout!==undefined||!/^[0-9a-f]{128}$/.test(p.permit)||
      (trade.maker_role==="buyer"?p.permit!==d.buyerPermit:BigInt(trade.principal_sats)>BigInt(limitSats))||
      trade.maker_role==="seller"&&d.offlinePairing.joint&&p.saleTxid===undefined&&p.permit!==d.salePermit||
      p.saleTxid!==undefined&&(trade.maker_role!=="seller"||typeof p.saleTxid!=="string"||!/^[0-9a-f]{64}$/.test(p.saleTxid)||p.saleTxid===publication.txid)||
      !/^[0-9a-f]{64}$/.test(operation))
      throw new TradeValidationError("This match differs from the approved offer.");
    return {kind:"offline" as const,publication,operation,permit:p.permit as string,source:{saleTxid:p.saleTxid,shared:p.shared} as SaleSource};
  }
  if(trade.maker_role==="seller"){
    if(p.payout!==undefined||p.securePrincipal!==trade.principal_sats||!/^[0-9a-f]{64}$/.test(p.operation))
      throw new Error("Financial trade changed the approved seller principal.");
    return {kind:"seller" as const,publication,operation:p.operation as string};
  }
  if(!p.payout||p.securePrincipal!==undefined||p.operation!==undefined)
    throw new Error("Financial buyer pairing requires the exact bond spend.");
  const payout:Payout=p.payout;
  // The wallet's template check already decodes this transaction. Other
  // readers only need to decode it if they need the original operation ID.
  return {kind:"buyer" as const,publication,payout,get operation(){return financialPSBT(payout.signedArkTx).id;}};
}

// A renewal or early cancellation can replace the current lock list.
export function pairingLocks(trade:Trade,d:TradeDetails):LockedOutput[]{
  return d.outcome==="early_refund"&&d.executor?
    JSON.parse(d.earlyCancellation!.consent.command.payload).locks:originalDisputeLocks(trade,d);
}

// The taker signs a free renewal of both original outputs inside the
// match. A later refresh can supersede it, but cannot change that grant.
function verifyJointRenewal(trade:Trade,d:TradeDetails,original:LockedOutput[],match:TradeCommand,grant?:SignedTradeCommand){
  const c=grant?.command;
  if(!grant||!c||Object.keys(grant).length!==2||c.action!=="renew_escrow"||c.actor!==match.actor||
    c.expected_revision!==match.expected_revision||c.command_id===match.command_id||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(c.command_id)||!verifiedTraderCommandBytes(trade.id,grant))
    throw new TradeValidationError("The taker’s joint renewal authorization is missing or invalid.");
  const p=JSON.parse(c.payload);
  if(Object.keys(p).length!==3||p.generation!==d.generation||!sameEscrowLocks(p.locks,original)||
    !p.refresh||p.refresh.feeSats!==undefined||p.refresh.nextSigner!==undefined)
    throw new TradeValidationError("The joint renewal must preserve both original contributions without a fee.");
  validateDisputeRefresh(trade,{...d,outcome:undefined},original,c.actor,p.refresh);
}

function verifyPairingConsent(trade:Trade,d:TradeDetails,options?:TradeVerificationOptions,original=pairingLocks(trade,d)){
  const proof=d.pairingConsent,c=proof?.command;
  if(!c||c.action!=="pair_bond"||c.actor!==trade.maker||!commandForTrade(c,trade.id))
    throw new Error("Financial paired deposit is missing its exact maker authorization.");
  const lock=original.find(item=>item.role==="maker_bond");
  const key=JSON.stringify([trade.id,trade.maker,trade.maker_role,trade.maker_bond_sats,trade.principal_sats,d.generation,
    d.offlinePairing&&d.makerConsent.signature,(d.buyerPermit||d.offlinePairing?.joint)&&[d.takerConsent?.signature,d.feeAddress],
    d.operator,d.arbiter,d.delay,d.latestMatchAt,d.directFunding,d.offlinePairing,d.buyerPermit,d.salePermit,d.maker.payoutKey,d.maker.address,d.maker.key,d.taker?.key,!!d.makerBondPaired,proof,lock,d.outcome==="pairing"?d.released?.signedArkTx:undefined]);
  if(options?.verifiedPairings?.has(key))return;
  if(!verifyActorMessage(c.actor,proof.signature,tradeCommandBytes(c)))
    throw new Error("Financial paired deposit is missing its exact maker authorization.");
  const evidence=pairingEvidence(trade,d)!,{publication}=evidence;
  const locks=[publication];
  if(!validLock(trade,{...d,locks,makerBondPaired:undefined},publication)||!lock||lock.signer!==undefined||
    !validLock(trade,{...d,locks:original},lock)||!d.makerBondPaired&&!sameEscrowLocks(locks,[lock]))
    throw new Error("Financial paired deposit changed its original generation or publication output.");
  const match=d.buyerPermit||d.offlinePairing?.joint?d.takerConsent?.command:undefined;
  const take=match&&JSON.parse(match.payload);
  const joint=take?.take?.joint;
  const immediate=joint&&d.directFunding.readyOnJoint;
  if(immediate){
    if(!match||take.directFunding?.readyOnJoint!==true||take.returnIfOutbid||take.returnIfCancelled!==true||
      !take.payout||take.timeoutReturn!==undefined||take.pairedPenalty!==undefined||take.refresh!==undefined)
      throw new TradeValidationError("The joint funding return or timeout permissions differ from the offer.");
    verifyJointRenewal(trade,d,original,match,take.jointRenewal);
  }else if(joint){
    const timeout=take.timeoutReturn;
    if(!match||take.returnIfOutbid||!timeout?.id||timeout.pairedSignature!==undefined||timeout.conflictSignature!==undefined||
      !take.payout||!verifyActorMessage(match.actor,timeout.signature,tradeCommandBytes({
        ...match,action:"cancel_early",command_id:timeout.id,expected_revision:String(BigInt(match.expected_revision)+1n),
        payload:takeTimeoutPayload(d.generation,original,take.payout),
      })))throw new TradeValidationError("The joint deposit timeout approval differs from the signed take.");
  }
  const wallet=joint&&(!options?.wallet||options.operator&&options.operator!==d.operator)
    ?refundWallet(joint.refund):options?.wallet;
  if(evidence.kind==="offline"&&wallet){
    const paired=pairedDeposit(wallet,trade,d,publication,evidence.permit,evidence.source);
    if(paired.txid!==evidence.operation)throw new TradeValidationError("The escrow differs from the approved offer.");
    if(immediate){
      const offer:Trade={...trade,state:"listed"};
      const listing:TradeDetails={...d,locks,makerBondPaired:undefined,offlinePairing:{...d.offlinePairing!,operation:undefined}};
      const taker=[d.taker!.key],contribution=[original[1]];
      validatePayoutBundle(settlementPlan(trade,{parsed:d,locks:contribution}),take.payout,
        takeRefund(wallet,offer,trade.taker,contribution,false,listing),taker);
      validatePayoutBundle(settlementPlan(trade,{parsed:d,locks:original}),joint.refund,
        takeRefund(wallet,offer,trade.taker,contribution,true,listing),taker);
    }else if(trade.maker_role==="buyer"){
      const penalty=take?.pairedPenalty;
      if(!penalty)throw new TradeValidationError("The seller’s deposit timeout approval is missing.");
      const {plan,template}=pairedPenaltyTemplate(wallet,trade,d,paired);
      validatePayoutBundle(plan,penalty,template,[d.taker!.key]);
    }
  }
  let operation:string;
  if(evidence.kind==="buyer"&&wallet){
    const plan=settlementPlan(trade,{state:"matched",outcome:"pairing",locks,parsed:d});
    operation=validatePayoutBundle(plan,evidence.payout,payoutTemplate(wallet,plan),[d.maker.key]).arkTx.id;
  }else operation=evidence.operation;
  if(d.makerBondPaired?(lock.txid!==operation||lock.vout!==0||operation===publication.txid):
    d.released&&financialPSBT(d.released.signedArkTx).id!==operation)
    throw new Error("Financial paired deposit differs from its exact authorized output.");
  options?.verifiedPairings?.add(key);
}

export function verifyTradeConsent(value:TradeInput,parsed?:TradeDetails,options?:TradeVerificationOptions){
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);
  const direct=d.directFunding;
  if((d.publicUntil??0)>d.latestMatchAt||(d.matchedAt??0)>d.latestMatchAt)
    throw new Error("Financial trade exceeds its signed matching deadline.");
  if(d.taker
    ? !Number.isSafeInteger(d.fundingDeadline)||d.fundingDeadline!==d.matchedAt!+direct.fundingWindow
    : d.fundingDeadline!==undefined)throw new Error("Financial trade changed its funding deadline.");
  verifyRate(d.rate,d.arbiter);
  if(d.taker){if(!d.acceptedRate)throw new TradeValidationError("The accepted exchange rate is missing.");verifyRate(d.acceptedRate,d.arbiter);}
  if(d.maker.actor!==trade.maker||d.taker?.actor!==trade.taker)throw new Error("Financial trade participant roles differ.");
  if(d.paymentOptions.some(o=>!["instant","regular","slow"].includes(o.class)||!validPaymentDuration(o)||
    (o.chatSeconds!==undefined&&(!Number.isSafeInteger(o.chatSeconds)||o.chatSeconds<3600||o.chatSeconds>604800||o.chatSeconds%3600!==0)))) throw new TradeValidationError("Invalid signed payment options.");
  if(!d.taker&&d.paymentMethod!==d.paymentOptions[0].method)throw new TradeValidationError("The first payment method changed.");
  const selectedOption=selectedPayment(d);
  const {reserve}=d;
  if(!validEscrowReserve(reserve))
    throw new TradeValidationError("The signed escrow reserve differs.");
  const swiftOption=d.paymentOptions.find(o=>o.method==="swift");
  if(d.swift && !swiftOption)throw new TradeValidationError("Unexpected SWIFT profile.");
  if(d.paymentOptions.some(({method})=>method==="sepa"||method==="sepa-instant") && trade.fiat_currency!=="EUR")
    throw new TradeValidationError("SEPA requires EUR.");
  if(swiftOption && (!d.swift || swiftOption.seconds!==d.swift.hours*3600 || d.swift.currency!==trade.fiat_currency ||
    !d.swift.route || d.swift.route.length>100 || !Number.isInteger(d.swift.hours) || d.swift.hours<24 || d.swift.hours>168))
    throw new TradeValidationError("The SWIFT route is missing or invalid.");
  let originalLocks:LockedOutput[]|undefined;
  for(const [person,proof,action]of [[d.maker,d.makerConsent,"draft"],[d.taker,d.takerConsent,"match"]] as const){
    if(!person)continue;
    const c=proof?.command;
    if(!c||c.action!==action||c.actor!==person.actor||!verifiedTraderCommandBytes(trade.id,proof))
      throw new Error("Financial trade participant consent is invalid.");
    const p=JSON.parse(c.payload);
    const description=d.contractDescription??"";
    if(!validContractDescription(description)||
      (action==="draft"?(p.contractDescription??"")!==description:
        (p.acceptedDescription??"")!==(description?d.makerConsent.signature:"")))
      throw new TradeValidationError("Maker instructions differ from signed participant consent.");
    if(p.directFunding?.fundingWindow!==direct.fundingWindow||
      p.directFunding.autoPairSellerMaxSats!==direct.autoPairSellerMaxSats||
      p.directFunding.readyOnJoint!==undefined&&typeof p.directFunding.readyOnJoint!=="boolean"||
      !!p.directFunding.readyOnJoint!==!!direct.readyOnJoint||
      direct.readyOnJoint&&trade.maker_role==="buyer"&&p.directFunding.autoPairBuyer!==true||
      p.jointRenewal!==undefined&&!(action==="match"&&direct.readyOnJoint&&p.take?.joint)||
      direct.autoPairSellerMaxSats&&p.renewFrom||
      !!p.directFunding.autoPairBuyer!==!!direct.autoPairBuyer||
      direct.autoPairBuyer&&trade.maker_role!=="buyer")
      throw new Error("Financial trade changed its signed funding terms.");
    if(action==="match"){
      if(p.generation!==d.generation||p.take?.rail!=="ark"||p.take.role!==roleOf(trade,c.actor)||
        p.take.returnAddress!==person.address||!/^[0-9a-f]{64}$/.test(p.take.accountBinding))
        throw new Error("Financial trade changed the take payer or return terms.");
      verifyTakeObservation(proof,d.arbiter,direct.fundingWindow,optionCoverage(selectedOption),d.matchedAt??0,d.reserve);
      const locks=Array.isArray(p.locks)?p.locks as LockedOutput[]:[];
      originalLocks=pairingLocks(trade,d);
      const lock=locks[0];
      const joint=p.take.joint!==undefined;
      if(!/^[0-9a-f]{64}$/.test(p.operation)||locks.length!==1||!lock||lock.role!=="taker_bond"||
        lock.txid!==p.operation||lock.vout!==(joint?1:0)||lock.signer!==undefined||!validLock(trade,{...d,locks},lock)||
        !originalLocks?.some(c=>sameSignedFields(c,lock)))throw new Error("Financial trade changed the observed take output.");
      if(joint&&(!p.take.joint?.refund||!d.offlinePairing?.joint||d.offlinePairing.operation!==lock.txid||
        !d.pairingConsent||!d.makerBondPaired||!sameEscrowLocks(originalLocks,[jointMakerBond(trade,lock),lock])))
        throw new TradeValidationError("The joint deposit differs from the signed contributions.");
      // Once executed, the first renewal may use a newer authorization
      // (e.g. signer rotation). pairingLocks verified its full proof chain.
      if(joint&&direct.readyOnJoint&&(!p.jointRenewal||d.readinessRenewal?.command.action!=="renew_escrow"||
        !d.readinessProof&&(d.readinessRenewal.signature!==p.jointRenewal.signature||
          !sameSignedFields(d.readinessRenewal.command,p.jointRenewal.command))))
        throw new TradeValidationError("The initial joint renewal differs from the signed take.");
    }
    if(!sameSignedFields(p.economics,trade.economics))throw new Error("Financial trade changed its signed limits, fees or penalties.");
    if(p.policy!==POLICY||p.currency!==trade.fiat_currency||p.latestMatchAt!==d.latestMatchAt||p.publicDuration!==d.publicDuration||(action==="match"?p.paymentMethod!==d.paymentMethod:p.paymentMethod!==undefined)||(p.premiumBps??0)!==(d.premiumBps??0))throw new Error("Financial trade changed its signed settlement policy.");
    if(p.reserve!==d.reserve)throw new TradeValidationError("The signed escrow reserve differs.");
    if(!Array.isArray(p.paymentOptions)||p.paymentOptions.length!==d.paymentOptions.length||d.paymentOptions.some((o,i)=>p.paymentOptions[i]?.method!==o.method||p.paymentOptions[i]?.class!==o.class||p.paymentOptions[i]?.seconds!==o.seconds||p.paymentOptions[i]?.chatSeconds!==o.chatSeconds))throw new TradeValidationError("Signed payment options differ.");
    if(p.swift?.currency!==d.swift?.currency||p.swift?.route!==d.swift?.route||p.swift?.hours!==d.swift?.hours)
      throw new TradeValidationError("The signed SWIFT route differs.");
    if(!person.payoutKey||receivingAddress(person.payoutKey,d.operator)!==person.address)
      throw new TradeValidationError("The receiving key does not match the signed payout address.");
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
    const window=d.paymentOptions[0].seconds,matchedAt=Number(d.matchedAt??0),proof=d.matchProof;
    if(!Number.isFinite(matchedAt)||matchedAt<=0)throw new Error("Financial trade window differs from its signed terms.");
    if(trade.trade_window!==window)throw new Error("Financial trade changed its signed settlement policy.");
    if(!proof||proof.window!==window||proof.matchedAt!==matchedAt||
      !verifyAuthorityMessage(d.arbiter,proof.signature,matchProofBytes(trade.id,d)))
      throw new TradeValidationError("The platform's match stamp could not be verified.");
  }
  // Before payment readiness a missing clock means "not started". Once the
  // trade is funded, the clock must be the coordinator's authenticated one:
  // missing or invalid proof is invalid state, never permission to execute.
  // The agreed time having passed does not invalidate it — expiry proves
  // neither payment nor nonpayment.
  const readyAt=Number(d.paymentReadyAt??0),deadline=Number(d.deadline??0),timing=d.timingProof;
  // A paired trade can enter dispute before the buyer authorizes payment.
  // The signed opening below must name that state or its exact cancellation.
  const disputed=["disputed","adjudicating","resolved"].includes(trade.state);
  const earlyCancellationOpen=(()=>{
    if(d.outcome==="early_refund")return true;
    const openedFrom=disputed&&d.makerBondPaired&&d.dispute&&!d.paymentReport&&!d.readinessRenewal&&!d.readinessProof&&!d.payout
      ?JSON.parse(d.dispute.command.payload).previousState:undefined;
    if(openedFrom==="matched")return true;
    const challenged=openedFrom==="cancelling"&&d.cancellationState==="matched";
    const pending=trade.state==="cancelling"&&d.outcome===undefined;
    const refunded=["refunding","refunded"].includes(trade.state)&&d.outcome==="refund";
    if(!pending&&!refunded&&!challenged)return false;
    const valid=(proof:SignedTradeCommand|undefined,action:string)=>{
      const c=proof?.command;
      return !!c&&c.action===action&&!!roleOf(trade,c.actor)&&!!verifiedTraderCommandBytes(trade.id,proof);
    };
    const cancel=d.cancellation;
    if(!valid(cancel,"cancel"))return false;
    try{
      const payload=JSON.parse(cancel!.command.payload);
      if(payload.previousState!=="matched"||!payload.payout)return false;
      if(pending||challenged)return BigInt(challenged?d.dispute!.command.expected_revision:trade.revision)===BigInt(cancel!.command.expected_revision)+1n;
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
  const funded=!earlyCancellationOpen&&(disputed||["funded","payment_sent","releasing","cancelling","refunding","completed","refunded"].includes(trade.state));
  const joint=jointPaymentReady(d);
  if(joint&&(!funded||!Number.isSafeInteger(d.matchedAt)||d.paymentReadyAt!==d.matchedAt||d.earlyCancellation||d.cancellationState==="matched"||
    d.dispute&&JSON.parse(d.dispute.command.payload).previousState==="matched"))
    throw new TradeValidationError("Joint funding must open the payment window at the signed match.");
  if(readyAt||deadline||timing||funded){
    const window=selectedOption.seconds;
    if(!Number.isFinite(readyAt)||readyAt<=0||!Number.isSafeInteger(deadline))throw new Error("Financial trade payment window differs from its signed terms.");
    if(!timing||deadline!==readyAt+window||timing.method!==d.paymentMethod||timing.window!==window||timing.readyAt!==readyAt||timing.deadline!==deadline||
      !verifyAuthorityMessage(d.arbiter,timing.signature,timingProofBytes(trade.id,d.generation,timing)))
      throw new TradeValidationError("The platform's payment window could not be verified.");
  }
  // The authenticated coordinator assigns a receiver once per offer. It has
  // no say over the amounts computed from the signed economics above.
  let expectedFee=options?.feeAddress;
  if(d.feeIndex!==undefined){
    if(!Number.isSafeInteger(d.feeIndex)||d.feeIndex<0||d.feeIndex>=0x80000000)
      throw new TradeValidationError("The platform fee address index is invalid.");
    const key=d.feeKey;
    if(typeof key!=="string"||!/^[0-9a-f]{64}$/.test(key)||key===d.operator||
      key===d.maker.payoutKey||key===d.taker?.payoutKey||key===d.maker.key||key===d.taker?.key)
      throw new TradeValidationError("The platform fee receiving key is invalid.");
    try{
      secp256k1.Point.fromHex("02"+key);
      expectedFee=receivingAddress(key,d.operator);
    }catch{throw new TradeValidationError("The platform fee receiving key is invalid.");}
  }else{
    if(d.feeKey!==undefined)throw new TradeValidationError("The platform fee address index is missing.");
    if(expectedFee!==undefined&&options?.operator&&d.operator!==options.operator){
      if(expectedFee!==receivingAddress(d.arbiter,options.operator))throw new TradeValidationError("The platform receiving key differs.");
      expectedFee=receivingAddress(d.arbiter,d.operator);
    }
    expectedFee??=receivingAddress(d.arbiter,d.operator);
  }
  if((options?.operator!==undefined&&!knownSigner(d.operator,options.operator))||(options?.arbiter!==undefined&&d.arbiter!==options.arbiter)||d.feeAddress!==expectedFee||(options?.delay!==undefined&&d.delay!==options.delay))
    throw new TradeValidationError("The platform or fee terms differ from the saved trade.");
  if((d.makerBondPaired||d.outcome==="pairing")&&(options?.wallet!==undefined||d.pairingConsent!==undefined||d.outcome==="pairing"))
    verifyPairingConsent(trade,d,options,originalLocks);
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
  if(disputed)verifyCase(trade,d);
  if(trade.state==="payment_sent")verifyPaymentReport(trade,d);
  if(trade.state==="cancelling"||d.outcome==="refund"){
    const proposed=JSON.parse(d.cancellation?.command.payload??"{}").payout;
    if(!proposed)throw new Error("Financial refund proposal is missing.");
    if(trade.state==="cancelling"){
      const previous=JSON.parse(d.cancellation!.command.payload).previousState;
      if(d.outcome!==undefined||previous!=="matched"&&!d.payout&&!d.readinessProof&&!joint||!d.cancellationState||!["matched","funded","payment_sent"].includes(previous)||d.cancellationState!==previous)
        throw new Error("Financial pending cancellation changed its prior state or approval.");
      if(previous!=="matched"&&!d.payout)renewedReleaseDigest(trade,d);
      verifyRefundConsent(settlementPlan(trade,{outcome:"refund",parsed:d}),proposed,false);
    }else verifyRefundConsent(trade,proposed,true,d);
  }
  if(d.jointReturn!==undefined){
    verifyJointReturn(trade,d);
  }else if(["releasing","completed","withdrawing","withdrawn"].includes(trade.state)){
    if(d.expiryReturn){
      const claim=d.expiryReturn,bond=d.locks[0];
      if(d.outcome!=="withdrawal"||trade.taker||d.taker||d.makerBondPaired||d.releaseConsent||d.released||!d.publicUntil||!claim.at||claim.at!==makerBondMaturity(d)||d.locks.length!==1||bond.role!=="maker_bond"||BigInt(bond.value)!==BigInt(trade.maker_bond_sats)||!!claim.observed!==(trade.state==="withdrawn"))
        throw new TradeValidationError("Invalid expired offer return.");
      const {tx,inputs}=parseSubmit({signedArkTx:claim.arkTx,checkpointTxs:[claim.checkpoint]});
      if(tx.id!==claim.operation||tx.lockTime!==claim.at||inputs.length!==1||inputs[0].checkpoint.lockTime!==claim.at||inputs[0].txid!==bond.txid||inputs[0].vout!==bond.vout||inputs[0].script!==bond.script||inputs[0].value!==BigInt(bond.value)||tx.outputsLength!==2||tx.getOutput(0).amount!==BigInt(bond.value)||hex(tx.getOutput(0).script!)!==hex(ArkAddress.decode(d.maker.address).pkScript)||tx.getOutput(1).amount!==0n||hex(tx.getOutput(1).script!)!==hex(P2A.script))
        throw new TradeValidationError("Expired offer return differs from the original deposit.");
    }else if(d.outcome==="withdrawal"&&!d.released){
      const consent=d.releaseConsent,command=consent?.command;
      if(!command||command.action!=="withdraw"||command.actor!==trade.maker||!verifiedTraderCommandBytes(trade.id,consent))
        throw new Error("Financial batch withdrawal approval is missing.");
      const p=JSON.parse(command.payload);
      if(p.generation!==d.generation||!sameEscrowLocks(p.locks,d.locks))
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
  if(!/^[1-9][0-9]*$/.test(value)||BigInt(value)<BigInt(d.minimumFiat)||BigInt(value)>BigInt(trade.maximum_fiat_minor!))throw new TradeValidationError("Choose a currency amount within this offer’s range.");
  if(activeRate.currency!==trade.fiat_currency)throw new TradeValidationError("The exchange-rate currency changed.");
  const amount=BigInt(satsForFiat(value,activeRate,d.premiumBps));
  const issue=takeAmountIssue(amount,BigInt(trade.maker_bond_sats),trade.maker_role==="seller",trade.economics);
  if(issue==="belowMinimum"||issue==="aboveMaximum")throw new TradeValidationError(`At this rate, choose an amount worth ${tradeRange(trade.economics)}.`);
  const nextDetails:TradeDetails={...d,acceptedRate:activeRate};
  const selected={...trade,principal_sats:amount.toString(),fiat_minor:value,details:JSON.stringify(nextDetails),
    taker_bond_sats:depositSats(amount,trade.economics).toString(),maker_fee_sats:makerFeeSats(amount,trade.economics).toString(),taker_fee_sats:takerFeeSats(amount,trade.economics).toString()};
  validateTradePolicy(selected,nextDetails);
  if(issue==="makerFee")throw new TradeValidationError("The maker deposit cannot cover the fee at this rate.");
  if(issue==="payoutDust")
    throw new TradeValidationError("The current rate leaves a settlement output below 330 sats.");
  return selected;
}
export const participant=(value:TradeInput,role:"buyer"|"seller",parsed?:TradeDetails)=>{
  const trade=tradeOf(value),d=parsed??details(value),person=trade.maker_role===role?d.maker:d.taker;
  if(!person)throw new Error("Financial trade has no matched participant.");return person;
};
export function binding(value:TradeInput,role:EscrowBinding["role"],parsed?:TradeDetails):EscrowBinding {
  const trade=tradeOf(value),d=parsed??details(value),owner=contributionOwner(role,trade.maker_role);
  const unpaired=role==="maker_bond"&&!d.makerBondPaired;
  const signer=d.locks?.[0]?.signer;
  if(signer!==undefined&&(!d.makerBondPaired||!signerSuccessor(d.operator,signer))||d.locks?.some(lock=>lock.signer!==signer))
    throw new Error("Financial escrow provider key differs between contributions.");
  const penaltyAt=unpaired?makerBondMaturity(d):undefined;
  if(unpaired&&!penaltyAt)throw new TradeValidationError("The publication deposit is missing its signed deadline.");
  return {tradeID:trade.id,generation:d.generation,role,...(trade.economics?{economics:trade.economics}:{}),...(unpaired?{penaltyAt}:{}),...(unpaired&&d.offlinePairing?{pairing:pairingBinding(trade,d)}:{}),maker:trade.maker_role,owner,...(role==="maker_bond"&&d.makerBondPaired?{paired:true as const}:{}),
    keys:{buyer:unpaired?(trade.maker_role==="buyer"?d.maker.key:""):participant(trade,"buyer",d).key,
      seller:unpaired?(trade.maker_role==="seller"?d.maker.key:""):participant(trade,"seller",d).key,
      arbiter:d.arbiter,operator:escrowSigner(d)},delaySeconds:d.delay};
}
export function fundingContributions(value:TradeInput,actor:string,parsed?:TradeDetails,prospectiveTaker=false) {
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);
  const role=prospectiveTaker&&trade.state==="listed"&&actor!==trade.maker
    ? (trade.maker_role==="buyer"?"seller":"buyer")
    : roleOf(trade,actor);
  if(!role)throw new Error("Financial trade belongs to another identity.");
  const roles:ContributionRole[]=trade.state==="draft"?["maker_bond"]:
    prospectiveTaker||actor===trade.taker?(role==="seller"?["taker_bond","principal"]:["taker_bond"]):
    role==="seller"&&!d.makerBondPaired?["principal"]:[];
  return roles.filter(role=>role==="principal"?!sellerFunded(trade,d):!d.locks.some(coin=>coin.role===role))
    .map(role=>({role,amount:contributionAmount(trade,role)}));
}
export function contributionTotal(rows:ReadonlyArray<{amount:bigint}>){
  return rows.reduce((total,row)=>total+row.amount,0n);
}

export function lockValue(trade:Trade,d:Pick<TradeDetails,"makerBondPaired">,role:LockRole):number{
  const sale=contributionOwner(role,trade.maker_role)==="seller"&&(role==="taker_bond"||d.makerBondPaired);
  return Number(contributionAmount(trade,role)+(sale?contributionAmount(trade,"principal"):0n));
}
function validLock(trade:Trade,d:TradeDetails,l:LockedOutput,pairedScript?:string){
  if(!completeLock(l)||!lockRoles.includes(l.role)||l.value!==lockValue(trade,d,l.role)||!/^[0-9a-f]{64}$/.test(l.txid)||
    !Number.isSafeInteger(l.vout)||l.vout<0||l.vout>0xffffffff||typeof l.script!=="string")return false;
  return l.script===(pairedScript??escrowScript(binding(trade,l.role,d)));
}
function validContributions(trade:Trade,d:TradeDetails,locks=d.locks){
  if(d.locks!==locks)d={...d,locks};
  // Paired contributions have different outpoints but the same validated tree.
  return locks.length===lockRoles.length&&lockRoles.every((role,i)=>locks[i]?.role===role&&
    validLock(trade,d,locks[i],i===1&&d.makerBondPaired?locks[0].script:undefined))&&
    (locks[0].txid!==locks[1].txid||locks[0].vout!==locks[1].vout);
}
export function fundingTarget(value:TradeInput,actor:string,parsed?:TradeDetails) {
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);
  const role=trade.state==="draft"&&actor===trade.maker?"maker_bond":
    trade.state==="listed"&&actor===trade.taker?"taker_bond":undefined;
  if(!role||d.locks.some(coin=>coin.role===role))
    throw new Error("Financial trade contribution is unavailable or already locked.");
  return {binding:binding(value,role,d),value:lockValue(trade,d,role),vout:0};
}
export function fundingRecipient({binding,value}:ReturnType<typeof fundingTarget>){
  const {address,tapTree}=escrowRecipient(binding,CHAIN.hrp);
  return {address,amount:value,tapTree};
}
export function payoutAmounts(value:TradeInput,parsed?:TradeDetails){
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);return payoutValues(trade,d);
}
function payoutValues(trade:Trade,d:TradeDetails):{amount:bigint;owner:"buyer"|"seller"|"arbiter"|"coordinator"|"escrow"}[]{
  if(d.outcome==="withdrawal")return [{amount:BigInt(trade.maker_bond_sats),owner:trade.maker_role}];
  if(d.outcome==="pairing")return [{amount:BigInt(lockValue(trade,{makerBondPaired:true},"maker_bond")),owner:"escrow"}];
  if(d.outcome==="dispute"){
    const totals=allocateContributions(trade,d.allocation!);
    return (["buyer","seller","arbiter"] as const).filter(owner=>totals[owner]>0n).map(owner=>({amount:totals[owner],owner}));
  }
  if(d.outcome==="refund"||d.outcome==="early_refund"){
    const amounts={buyer:0n,seller:0n,coordinator:0n};
    for(const lock of d.locks)amounts[contributionOwner(lock.role,trade.maker_role)]+=BigInt(lock.value);
    if(d.outcome==="early_refund"){
      if(!d.makerTimeout&&!d.earlyCancellation?.makerTimeout){
        const role=d.executor!;
        const canceller=d.earlyCancellation?.consent.command.actor??participant(trade,role,d).actor;
        if(roleOf(trade,canceller)===role){
          const penalty=role===trade.maker_role?makerPenalty(trade):penaltySats(BigInt(trade.taker_bond_sats),trade.economics);
          amounts[role]-=penalty;
          amounts.coordinator=platformPenaltySats(penalty,trade.economics);
          amounts[role==="buyer"?"seller":"buyer"]=penalty-amounts.coordinator;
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

// Consent rechecks the same receivers across revisions. Only the derived
// public address is reusable. CHAIN fixes the HRP and exit delay for this module.
const receivingAddresses=new Map<string,string>();
export function clearTradeScripts(){
  receivingAddresses.clear();
  clearEscrowTrees();
}
export function receivingAddress(key:string,operator:string){
  if(typeof key!=="string"||typeof operator!=="string"||
    !/^[0-9a-f]{64}$/.test(key)||!/^[0-9a-f]{64}$/.test(operator)||key===operator)
    throw new TradeValidationError("Invalid Ark receiving key.");
  const id=key+operator,cached=receivingAddresses.get(id);
  if(cached)return cached;
  const params={pubKey:unhex(key),serverPubKey:unhex(operator),csvTimelock:{type:"seconds" as const,value:BigInt(CHAIN.exitDelay)}};
  const script=new DefaultVtxo.Script(params);
  const address=script.address(CHAIN.hrp,params.serverPubKey).encode();
  if(receivingAddresses.size===64)receivingAddresses.delete(receivingAddresses.keys().next().value!);
  receivingAddresses.set(id,address);
  return address;
}

// An Ark receiving contract commits to the provider too. Prove the original
// owner and exit policy before rebuilding that same address under a new key.
function settlementAddress(trade:Trade,d:TradeDetails,owner:string){
  const person=owner==="buyer"||owner==="seller"?participant(trade,owner,d):undefined;
  const original=person?person.address:d.feeAddress,signer=escrowSigner(d);
  if(signer===d.operator)return original;
  const key=person?person.payoutKey:d.feeIndex===undefined?d.arbiter:d.feeKey;
  if(!key||!signerSuccessor(d.operator,signer)||receivingAddress(key,d.operator)!==original)
    throw new TradeValidationError("Cannot verify the original Ark payout owner.");
  return receivingAddress(key,signer);
}
function payoutOutputs(trade:Trade,d:TradeDetails){
 return payoutValues(trade,d).map(({amount,owner})=>({amount,script:ArkAddress.decode(settlementAddress(trade,d,owner)).pkScript,owner:owner==="buyer"||owner==="seller"?owner:undefined}));
}
export function payouts(value:TradeInput,parsed?:TradeDetails) {
  const trade=tradeOf(value),d=parsed??details(value);
  validateTradePolicy(trade,d);
  if(d.outcome==="early_refund"){
    const role=d.executor;
    const lock=d.locks[0];
    if(!role||!d.taker||d.locks.length!==1||!validLock(trade,d,lock)||contributionOwner(lock.role,trade.maker_role)!==role)
      throw new Error("Financial early return needs this trader's exact contribution.");
    return payoutOutputs(trade,d);
  }
  if(d.outcome==="pairing"){
    const lock=d.locks[0];
    if(d.makerBondPaired||trade.state!=="matched"||!d.taker||d.locks.length!==1||lock.role!=="maker_bond"||
      lock.value!==Number(trade.maker_bond_sats)||lock.script!==escrowScript(binding(trade,"maker_bond",d)))
      throw new Error("Financial bond pairing must preserve the original publication deposit.");
    const pairedDetails:TradeDetails={...d,makerBondPaired:true};
    return [{script:unhex(escrowScript(binding(trade,"maker_bond",pairedDetails))),amount:BigInt(lockValue(trade,pairedDetails,"maker_bond")),owner:undefined}];
  }
  if(d.outcome==="withdrawal"){
    if(!["listed","paused","withdrawing","withdrawn"].includes(trade.state)||trade.taker||d.taker||d.locks.length!==1||
      d.locks[0].role!=="maker_bond"||d.locks[0].value!==Number(trade.maker_bond_sats))
      throw new Error("Financial withdrawal requires only the unmatched maker bond.");
    return payoutOutputs(trade,d);
  }
  if(d.outcome==="refund"||d.outcome==="dispute"){
    if(!["matched","funded","payment_sent","cancelling","refunding","refunded","disputed","adjudicating","resolved"].includes(trade.state)||!d.taker||
      !validContributions(trade,d))
      throw new Error("Financial refund requires the exact locked contributions.");
    if(d.outcome==="dispute"&&(!d.allocation||!d.makerBondPaired))
      throw new Error("Financial percentage allocation requires fully secured paired escrow.");
    return payoutOutputs(trade,d);
  }
  if(d.outcome!==undefined)throw new Error("Financial trade outcome is unsupported.");
  if(!d.makerBondPaired||!validContributions(trade,d))throw new Error("Financial trade needs both exact paired contributions.");
  return payoutOutputs(trade,d);
}

// ValidateTradeCommand accepts only printable ASCII. Escape UTF-16 code units
// before signing a new payload so names round-trip, including surrogate pairs.
// Never reserialize the payload of an existing signed command.
export function tradeCommandPayload(payload:unknown):string {
  return JSON.stringify(payload).replace(/[^ -~]/g,unit=>"\\u"+unit.charCodeAt(0).toString(16).padStart(4,"0"));
}

export function takeTimeoutPayload(generation:string,locks:LockedOutput[],{signedArkTx,checkpointTxs,pendingProof}:Payout){
  return tradeCommandPayload({makerTimeout:true,generation,previousState:"matched",
    locks:locks.map(({role,txid,vout,value,script})=>({role,txid,vout,value,script})),payout:{signedArkTx,checkpointTxs,pendingProof}});
}

// Match Go encoding/json's escaping on the signed outer array only.
export const tradeCommandBytes=(c:TradeCommand)=>new TextEncoder().encode(JSON.stringify([
  "arket.trade-command.v1",c.network,c.coordinator,c.action,c.command_id,c.actor,c.trade_id,c.expected_revision,c.payload,
]).replace(/[<>&\u2028\u2029]/g,char=>"\\u"+char.charCodeAt(0).toString(16).padStart(4,"0")));

function commandForTrade(command:TradeCommand,tradeID:string){
  return command.trade_id===tradeID && command.network===NETWORK && command.coordinator===COORDINATOR;
}

// Digest checks must cover the exact same bytes as the actor's signature.
export function verifiedTraderCommandBytes(tradeID:string,signed:SignedTradeCommand){
  const {command,signature}=signed;
  if(!commandForTrade(command,tradeID))return;
  const bytes=tradeCommandBytes(command);
  if(verifyActorMessage(command.actor,signature,bytes))return bytes;
}

export const payoutExecutor=(value:TradeInput,parsed?:TradeDetails):"buyer"|"seller"=>{
 const trade=tradeOf(value),d=parsed??details(value);if(d.outcome==="pairing")return trade.maker_role;
 if(d.outcome==="early_refund"){if(!d.executor)throw new Error("Financial early return owner is missing.");return d.executor;}
 if(d.outcome!=="dispute")return "seller";
 if(!d.makerBondPaired||!d.executor)throw new Error("Financial dispute needs its exact paired escrow and settling trader.");return d.executor;
};
export const payoutPeer=(value:TradeInput,parsed?:TradeDetails)=>payoutExecutor(value,parsed)==="buyer"?"seller":"buyer";

export function fundingClosurePlan(trade:Trade,actor:string,now:number,d=details(trade)){
 if(canCloseMakerTimeout(trade,actor,now,d))return settlementPlan(trade,{outcome:"early_refund",actor,parsed:{...d,makerTimeout:true}});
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
  return matchedPenalty(posted,selected,maximum,trade.economics);
}
export function makerTimeoutSplit(trade:Trade){
 const matchedDeposit=makerPenalty(trade),platformFee=platformPenaltySats(matchedDeposit,trade.economics);
 return {compensation:matchedDeposit-platformFee,platformFee};
}

function timeoutOutputs(trade:Trade,d:TradeDetails){
 const {compensation,platformFee}=makerTimeoutSplit(trade);
 return ([[d.taker!.address,compensation],[d.feeAddress,platformFee],[d.maker.address,BigInt(trade.maker_bond_sats)-compensation-platformFee]] as const)
   .filter(([,amount])=>amount!==0n).map(([address,amount])=>({script:ArkAddress.decode(address).pkScript,amount}));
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
 const ownReturn=actor===opener?opening[role]:!independent?0n:
  earlyReturnAmounts(settlementPlan(trade,{outcome:"early_refund",actor,parsed:d}))[role];
 const openingObserved=!!early.returns[opener]?.observed;
 const compensation=opening[otherRole];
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
  if(c.action!==action||!roleOf(trade,c.actor)||!verifiedTraderCommandBytes(trade.id,proof))throw new Error("Financial early return consent is invalid.");
  const p=JSON.parse(c.payload);
  if(p.generation!==d.generation||!!p.payout===!!p.refresh||p.refresh&&action==="cancel_early"&&!p.makerTimeout||!Array.isArray(p.locks))throw new Error("Financial early return changes its generation or inputs.");
  return p;
 };
 const p=validate(opening,"cancel_early");
 const original=p.locks as LockedOutput[];
 const makerTimeout=early.makerTimeout===true;
 const paired=offlineBuyerPaired(trade,d);
 if(!!p.makerTimeout!==makerTimeout||makerTimeout&&(!d.directFunding||d.makerBondPaired&&!paired||opening.command.actor!==trade.taker))
  throw new Error("Financial maker timeout differs from the matched taker's consent.");
 if(makerTimeout){
   const claim=early.penalty,bond=original.find(lock=>lock.role==="maker_bond");
   if(!claim||!bond||!claim.at||claim.at!==(paired?d.fundingDeadline:makerBondMaturity(d))||!d.taker)
     throw new Error("The maker penalty differs from the signed funding deadline.");
   const {tx,inputs}=parseSubmit({signedArkTx:claim.arkTx,checkpointTxs:[claim.checkpoint]});
   const outputs=timeoutOutputs(trade,d),lockTime=paired?0:claim.at;
   if(paired){
     const penalty=JSON.parse(d.takerConsent!.command.payload).pairedPenalty as Payout;
     if(!penalty||bond.txid!==d.offlinePairing!.operation||bond.vout!==0||financialPSBT(penalty.signedArkTx).id!==tx.id||
       penalty.checkpointTxs.length!==1||financialPSBT(penalty.checkpointTxs[0]).id!==inputs[0]?.checkpoint.id)
       throw new Error("The paired buyer penalty differs from the signed take.");
   }
   if(tx.id!==claim.operation||tx.lockTime!==lockTime||inputs.length!==1||inputs[0].checkpoint.lockTime!==lockTime||
     inputs[0].txid!==bond.txid||inputs[0].vout!==bond.vout||inputs[0].script!==bond.script||inputs[0].value!==BigInt(bond.value)||
     tx.outputsLength!==outputs.length+1||outputs.some(({script,amount},i)=>amount<330n||tx.getOutput(i).amount!==amount||hex(tx.getOutput(i).script!)!==hex(script))||
     tx.getOutput(outputs.length).amount!==0n||hex(tx.getOutput(outputs.length).script!)!==hex(P2A.script))
     throw new Error("The maker penalty changes its authorized input or allocation.");
 }
 const expected=d.executor?original.filter(lock=>binding(trade,lock.role,d).owner===d.executor):original;
 if(p.previousState!=="matched"||!early.returns[opening.command.actor]||Object.keys(early.returns).length>2||
  !validContributions(trade,d,original)||
  !sameEscrowLocks(d.locks,expected))throw new Error("Financial early cancellation changes its original contributions.");
 for(const [actor,leg]of Object.entries(early.returns)){
  const opener=actor===opening.command.actor;
  const replacement=opener&&makerTimeout&&leg.batch&&leg.consent.command.action==="return_cancelled";
  const makerCancelled=leg.automatic&&!makerTimeout;
  const payload=validate(leg.consent,makerCancelled?"match":opener&&!replacement?"cancel_early":"return_cancelled");
  if(leg.consent.command.actor!==actor||!!payload.makerTimeout!==(opener&&makerTimeout&&!replacement)||
    !sameEscrowLocks(payload.locks,makerCancelled?original.slice(1):original))throw new Error("Financial early return changes its owner or contributions.");
  if(leg.swept&&(!leg.automatic||leg.observed))throw new Error("Financial swept return differs from the original approval.");
  if(makerCancelled){
    if(leg.batch||opening.command.actor!==trade.maker||actor!==trade.taker||payload.returnIfCancelled!==true||
      d.takerConsent?.signature!==leg.consent.signature||payload.operation!==original[1].txid)
      throw new Error("Financial cancellation differs from the signed taker return.");
  }else if(leg.automatic||replacement){
    const match=d.takerConsent?.command,take=match&&JSON.parse(match.payload),approval=take?.timeoutReturn;
    const revision=match&&BigInt(opening.command.expected_revision)-BigInt(match.expected_revision);
    const signature=take?.take?.joint?(revision===1n&&paired?approval?.signature:undefined):
      revision===1n&&!paired?approval?.signature:
      revision===2n&&paired?approval?.pairedSignature:
      revision===2n&&d.offlinePairing&&!d.offlinePairing.operation?approval?.conflictSignature:undefined;
    if(!makerTimeout||actor!==trade.taker||leg.automatic&&(leg.batch||opening.signature!==leg.consent.signature)||
      !signature||approval?.id!==opening.command.command_id||signature!==opening.signature)
      throw new Error("Financial automatic return differs from the signed take.");
  }
  if(!!leg.batch!==!!payload.refresh)throw new Error("Financial return transport differs from consent.");
  if(leg.batch){
    if(opener&&!replacement&&(!makerTimeout||leg.consent.signature!==opening.signature)||payload.payout||leg.preparation||leg.observed&&!/^[0-9a-f]{64}$/.test(leg.observed))throw new Error("Invalid independent batch return.");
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

// An ID provides idempotency; it cannot authorize changed signed ruling bytes.
export function rulingDigest(signed:SignedTradeCommand){
 return hex(sha256(new Uint8Array([...tradeCommandBytes(signed.command),...unhex(signed.signature)])));
}
export function sameSignedRuling(a:TradeDetails,b:TradeDetails){
 return a.generation===b.generation&&!!a.ruling&&!!b.ruling&&a.ruling.signature===b.ruling.signature&&
  sameSignedFields(a.ruling.command,b.ruling.command);
}
export function rulingConsent(value:TradeInput,actor:string,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),signed=d.rulingConsents?.[actor],c=signed?.command;
 if(!c||!d.ruling||!d.executor||roleOf(trade,actor)!==d.executor||!approverRoles(d.approvers).includes(d.executor)||!d.rulingSelection||c.action!=="accept_ruling"||c.actor!==actor)return false;
 try{
  if(!verifiedTraderCommandBytes(trade.id,signed))return false;
  const p=JSON.parse(c.payload);
  if(p.bitcoinSelection!==undefined&&typeof p.bitcoinSelection!=="boolean")return false;
  if(p.generation!==d.generation||p.ruling!==d.ruling.command.command_id||p.rulingDigest!==rulingDigest(d.ruling)||p.executor!==d.executor||d.rulingSelection.consentDigest!==rulingDigest(signed!))return false;
  return verifyAuthorityMessage(d.arbiter,d.rulingSelection.signature,rulingSelectionBytes(trade,d));
 }catch{return false;}
}
// The selected command binds the settlement choice too. Bitcoin preparation
// cannot reuse an Ark approval or elect a replacement after an uncertain result.
export function rulingUsesBitcoin(value:TradeInput,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),actor=d.executor&&participant(trade,d.executor,d).actor;
 try{return !!actor&&JSON.parse(d.rulingConsents?.[actor]?.command.payload??"{}").bitcoinSelection===true&&rulingConsent(trade,actor,d);}
 catch{return false;}
}

export function renewalLocks(trade:Trade,d:TradeDetails,nextSigner?:string):LockedOutput[]{
  if(nextSigner===undefined)return d.locks;
  if(!d.makerBondPaired||d.locks.length!==2||!signerSuccessor(escrowSigner(d),nextSigner))
    throw new Error("Financial renewal provider key is not a verified successor.");
  const locks=d.locks.map(lock=>({...lock,signer:nextSigner}));
  for(const owner of ["buyer","seller","coordinator"])settlementAddress(trade,{...d,locks},owner);
  const script=escrowScript(binding(trade,"maker_bond",{...d,locks}));
  return locks.map(lock=>({...lock,script}));
}

const defaultForfeitScript=unhex(CHAIN.forfeitScript);
const verifiedDisputeRefreshes=new Set<string>();

export function disputeRefreshTemplate(value:TradeInput,actor:string,parsed?:TradeDetails,forfeitOutputScript=defaultForfeitScript,dust=330n,sponsor?:EscrowRenewalSponsor,nextSigner?:string){
  const trade=tradeOf(value),d=parsed??details(value),role=roleOf(trade,actor);
  const withdrawal=d.outcome==="withdrawal";
  const early=d.earlyCancellation;
  const independent=d.outcome==="early_refund"&&role===d.executor&&
    (early?.makerTimeout||d.makerTimeout?actor===trade.taker&&(!d.makerBondPaired||offlineBuyerPaired(trade,d))&&(!early||early.consent.command.actor===actor):early?.consent.command.actor!==actor);
  if(!role||d.outcome==="early_refund"&&!independent||(independent&&(d.locks.length!==1||d.locks.some(l=>binding(trade,l.role,d).owner!==role)))||(!independent&&!withdrawal&&(!d.makerBondPaired||!validContributions(trade,d)))||
    (withdrawal&&(actor!==trade.maker||d.makerBondPaired||d.locks.length!==1)))
    throw new Error("Financial batch needs its exact escrow contributors.");
  for(const lock of d.locks){
    if(!validLock(trade,d,lock))
      throw new Error("Financial dispute refresh lock script differs from the trade policy.");
  }
  const plan=settlementPlan(trade,{outcome:independent?"early_refund":withdrawal?"withdrawal":"dispute",executor:role,parsed:d}),inputs=tradeInputs(plan,plan.details);
  if((independent||withdrawal)&&nextSigner!==undefined)throw new Error("Returns cannot change provider keys.");
  const outputs:{script:Uint8Array;amount:bigint}[]=independent?[{script:ArkAddress.decode(participant(trade,role,d).address).pkScript,amount:d.locks.reduce((sum,l)=>sum+BigInt(l.value),0n)}]:withdrawal?payouts(plan):renewalLocks(trade,d,nextSigner).map(lock=>({amount:BigInt(lock.value),script:unhex(lock.script)}));
  const messageObj={type:"register" as const,onchain_output_indexes:[] as number[],valid_at:0,expire_at:0,cosigners_public_keys:["02"+d.arbiter]};
  const message=Proof.encodeMessage(messageObj);
  const proofInputs=inputs.map(proofInput);
  if(sponsor){
    const {coin,script,feeSats}=sponsor;
    if(withdrawal||independent||!Number.isSafeInteger(feeSats)||feeSats<=0||!Number.isSafeInteger(coin.value)||coin.value-feeSats<Number(dust)||
      !/^5120[0-9a-f]{64}$/.test(script)||inputs.some(input=>input.txid===coin.txid&&input.vout===coin.vout))
      throw new Error("Financial renewal needs a separate wallet input and exact fee.");
    outputs.push({amount:BigInt(coin.value-feeSats),script:unhex(script)});
  }
  const proof=Proof.create(messageObj,sponsor?[...proofInputs,sponsor.coin]:proofInputs,outputs);
  const forfeits=inputs.map(input=>{
    const tx=new Transaction({version:3,lockTime:0});
    tx.addInput({txid:input.txid,index:input.vout,sequence:0xffffffff,witnessUtxo:{amount:BigInt(input.value),script:unhex(input.script)},
      sighashType:0x81,tapLeafScript:[input.tapLeafScript]});
    if(input.operatorKeyTweaks?.length)setArkPsbtField(tx,0,OperatorKeyTweak,input.operatorKeyTweaks);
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

// The last byte of a PSBT leaf holds the leaf version.
function leafKeys(leaf:Uint8Array){
  return MultisigTapscript.decode(leaf.subarray(0,-1)).params.pubkeys.map(hex);
}

// Transaction IDs omit the previous output, spending leaf and signature flags.
function inputBinding(signed:Transaction,expected:Transaction,index:number){
  const actual=signed.getInput(index),base=expected.getInput(index);
  if(!actual.witnessUtxo||!base.witnessUtxo||actual.witnessUtxo.amount!==base.witnessUtxo.amount||
    !equalBytes(actual.witnessUtxo.script,base.witnessUtxo.script)||(actual.sighashType??0)!==(base.sighashType??0)||
    actual.tapLeafScript?.length!==1||base.tapLeafScript?.length!==1||!equalBytes(actual.tapLeafScript[0][1],base.tapLeafScript[0][1]))
    throw new Error("Financial signing metadata differs from the approved template.");
  // PSBT decoding already verified the control block against this prevout.
  return base.tapLeafScript[0][1];
}

export function validateDisputeRefresh(value:TradeInput,parsed:TradeDetails|undefined,locks:LockedOutput[],actor:string,refresh:DisputeRefresh,required?:string[],sponsor?:EscrowRenewalSponsor&{ownerKey:string}){
  const trade=tradeOf(value),d=parsed??details(value),role=roleOf(trade,actor);
  const count=locks.length+(sponsor?1:0);
  if(!role||!refresh||typeof refresh.proof!=="string"||typeof refresh.message!=="string"||!Array.isArray(refresh.forfeits)||d.outcome!=="early_refund"&&locks.length!==(d.outcome==="withdrawal"?1:2)||refresh.forfeits.length!==count||refresh.feeSats!==sponsor?.feeSats)
    throw new Error("Financial dispute refresh is incomplete.");
  const cacheKey=!required&&!sponsor?JSON.stringify([trade.id,trade.maker,trade.taker,trade.maker_role,trade.principal_sats,trade.maker_bond_sats,trade.taker_bond_sats,d.generation,d.operator,d.arbiter,d.delay,d.makerBondPaired,d.outcome,d.maker.address,d.maker.key,d.maker.payoutKey,d.taker?.address,d.taker?.key,d.taker?.payoutKey,d.feeAddress,d.feeKey,d.feeIndex,d.executor,d.earlyCancellation?.consent.command.actor,d.earlyCancellation?.makerTimeout,d.makerTimeout,actor,locks,refresh]):undefined;
  if(cacheKey&&verifiedDisputeRefreshes.has(cacheKey))return;
  const baseDetails:TradeDetails={...d,locks};
  const template=disputeRefreshTemplate(trade,actor,baseDetails,undefined,undefined,sponsor,refresh.nextSigner);
  if(refresh.message!==template.message)throw new Error("Financial dispute refresh message differs.");
  const proof=financialPSBT(refresh.proof);
  if(proof.id!==template.proof.id||proof.inputsLength!==count+1||proof.outputsLength!==template.proof.outputsLength)
    throw new Error("Financial dispute refresh proof differs from the exact escrow inputs.");
  inputBinding(proof,template.proof,0);
  const check=required??[participant(trade,role,d).key];
  if(check.length||proof.getInput(0).tapScriptSig?.length)verifyTapscriptSignatures(proof,0,check,[],[1]);
  for(let i=0;i<count;i++){
    const signers=sponsor&&i===locks.length?[sponsor.ownerKey]:check;
    inputBinding(proof,template.proof,i+1);
    if(signers.length||proof.getInput(i+1).tapScriptSig?.length)verifyTapscriptSignatures(proof,i+1,signers,[],[1]);
    const forfeit=financialPSBT(refresh.forfeits[i]);
    if(forfeit.id!==template.forfeits[i].id||forfeit.inputsLength!==1||forfeit.outputsLength!==2)
      throw new Error("Financial dispute refresh forfeit transaction differs.");
    inputBinding(forfeit,template.forfeits[i],0);
    if(signers.length||forfeit.getInput(0).tapScriptSig?.length)verifyTapscriptSignatures(forfeit,0,signers,[],[0x81]);
  }
  if(locks.length===2)verifyRenewalQueue(proof,participant(trade,role,d).key,refresh.queue);
  else if(refresh.queue!==undefined)throw new Error("Financial return cannot authorize renewal cleanup.");
  if(cacheKey){
    if(verifiedDisputeRefreshes.size>=256)verifiedDisputeRefreshes.clear();
    verifiedDisputeRefreshes.add(cacheKey);
  }
}

type RefreshFields=Pick<DisputeRefreshProof,"commitmentTxid"|"refreshedAt"|"locks">;
function refreshProofBytes(domain:"arket.dispute-refresh.v1"|"arket.readiness-refresh.v1",trade:Trade,d:TradeDetails,consent:SignedTradeCommand,p:RefreshFields){
  // Recreate Go's Lock field order even if storage reordered JSON properties.
  const locks=p.locks.map(({role,txid,vout,value,script,signer})=>({role,txid,vout,value,script,signer}));
  return new TextEncoder().encode(JSON.stringify([
    domain,COORDINATOR,NETWORK,POLICY,trade.id,d.generation,
    consent.command.command_id,rulingDigest(consent),p.commitmentTxid,p.refreshedAt,locks,
  ]));
}
export function disputeRefreshProofBytes(value:TradeInput,parsed?:TradeDetails,proof?:RefreshFields){
  const d=parsed??details(value);
  return refreshProofBytes("arket.dispute-refresh.v1",tradeOf(value),d,d.dispute!,proof??d.refreshProof!);
}

function verifyDisputeRefreshProof(value:TradeInput,parsed:TradeDetails|undefined,originalLocks:LockedOutput[],refresh?:DisputeRefresh){
  const trade=tradeOf(value),d=parsed??details(value),proof=d.refreshProof;
  if(!proof||!refresh||!/^[0-9a-f]{64}$/.test(proof.commitmentTxid)||!Number.isSafeInteger(proof.refreshedAt)||proof.refreshedAt<=0||
    !Array.isArray(proof.locks)||!validContributions(trade,d,originalLocks)||proof.locks.length!==2||
    !sameEscrowLocks(proof.locks,d.locks))
    throw new Error("Financial dispute refresh proof is incomplete.");
  const leafTxid=d.locks[0].txid;
  if(!/^[0-9a-f]{64}$/.test(leafTxid)||originalLocks.some(lock=>lock.txid===leafTxid))
    throw new Error("Financial dispute refresh output transaction is invalid.");
  let next=refresh.nextSigner;
  for(const [i,signed] of (d.disputeRotations??[]).entries()){
    const c=signed.command;
    if(!d.dispute||c.action!=="renew_escrow"||!roleOf(trade,c.actor)||!verifiedTraderCommandBytes(trade.id,signed))
      throw new Error("Invalid dispute renewal approval.");
    const p=JSON.parse(c.payload);
    if(p.generation!==d.generation||p.dispute!==d.dispute.command.command_id||!p.refresh?.nextSigner||
      !Array.isArray(p.locks)||!validContributions(trade,d,p.locks)||
      ((next??originalLocks[0].signer)!==p.locks[0].signer&&!(i===0&&sameEscrowLocks(p.locks,originalLocks))))
      throw new Error("Invalid dispute provider key change.");
    verifyRecordedRefresh(trade,d,p.locks,c.actor,p.refresh);
    next=p.refresh.nextSigner;
  }
  const expected=renewalLocks(trade,{...d,locks:originalLocks},next);
  for(let i=0;i<d.locks.length;i++){
    const orig=expected[i],curr=d.locks[i];
    if(!orig||curr.role!==orig.role||curr.value!==orig.value||curr.script!==orig.script||curr.signer!==orig.signer||curr.txid!==leafTxid||curr.vout!==i)
      throw new Error("Financial dispute refresh changes an escrow contribution.");
  }
  if(!verifyAuthorityMessage(d.arbiter,proof.signature,disputeRefreshProofBytes(trade,d,proof)))
    throw new Error("The platform's dispute refresh proof signature is invalid.");
}

export function originalDisputeLocks(value:TradeInput,parsed?:TradeDetails):LockedOutput[]{
  return escrowLockHistory(value,parsed).at(-1)!;
}

// Newest first. Verify every link before using an earlier approval, including
// one made after an intermediate renewal while the buyer was online.
export function escrowLockHistory(value:TradeInput,parsed?:TradeDetails):LockedOutput[][]{
  const trade=tradeOf(value),d=parsed??details(value);
  let locks=d.locks;
  const history=[locks];
  if(d.refreshProof&&d.dispute){
    verifyDispute(trade,d);
    locks=JSON.parse(d.dispute.command.payload).locks as LockedOutput[];
    history.push(locks);
  }
  if(!d.readinessProof){
    if(d.renewalHistory?.length)throw new Error("Missing original escrow renewal.");
    return history;
  }
  const replacements=new Set<string>();
  for(let i=d.renewalHistory?.length??0;i>=0;i--){
    const record=i?d.renewalHistory![i-1]:undefined;
    const consent=record?record.consent:d.readinessRenewal;
    const proof=record?record.proof:d.readinessProof;
    const prior=verifyQuietRenewal(trade,d,locks,consent,proof,record||consent?.command.action==="renew_escrow"?"renew_escrow":"payout");
    replacements.add(locks[0].txid);
    if(prior.some((l:LockedOutput)=>replacements.has(l.txid)))throw new Error("Renewal reused a previous contribution.");
    history.push(prior);
    locks=prior;
  }
  return history;
}

function verifyQuietRenewal(trade:Trade,d:TradeDetails,locks:LockedOutput[],consent:SignedTradeCommand|undefined,proof:DisputeRefreshProof,action:"payout"|"renew_escrow"){
  const c=consent?.command;
  if(!consent||!c||c.action!==action||
    (!roleOf(trade,c.actor)||action==="payout"&&roleOf(trade,c.actor)!=="buyer")||!verifiedTraderCommandBytes(trade.id,consent))
    throw new Error("The renewed escrow is missing its signed participant authorization.");
  const p=JSON.parse(c.payload);
  if(p.generation!==d.generation||!Array.isArray(p.locks)||!validContributions(trade,d,p.locks)||!p.refresh||
    !/^[0-9a-f]{64}$/.test(proof.commitmentTxid)||!Number.isSafeInteger(proof.refreshedAt)||proof.refreshedAt<=0||
    !sameEscrowLocks(proof.locks,locks)||locks.length!==2||!/^[0-9a-f]{64}$/.test(locks[0].txid))
    throw new Error("Renewal changed the secured contributions.");
  const expected=renewalLocks(trade,{...d,locks:p.locks},p.refresh.nextSigner);
  if(locks.some((l,i)=>l.role!==expected[i].role||l.value!==expected[i].value||l.script!==expected[i].script||l.signer!==expected[i].signer||
      l.vout!==i||l.txid!==locks[0].txid||p.locks.some((old:LockedOutput)=>old.txid===l.txid)))
    throw new Error("Renewal changed the secured contributions.");
  const message=refreshProofBytes("arket.readiness-refresh.v1",trade,d,consent,proof);
  if(!verifyAuthorityMessage(d.arbiter,proof.signature,message))
    throw new Error("The renewed escrow has an invalid coordinator signature.");
  if(action!=="renew_escrow"&&p.refresh.feeSats)throw new Error("A payment approval cannot fund a renewal fee.");
  verifyRecordedRefresh(trade,{...d,outcome:undefined},p.locks,c.actor,p.refresh);
  return p.locks;
}

// Reconstruct the separate fee input from the signed intent. Replaying a
// sponsored renewal checks the same intent, forfeits and queue proofs as
// signing it locally, even when the fee was paid by the other participant.
function verifyRecordedRefresh(trade:Trade,d:TradeDetails,locks:LockedOutput[],actor:string,refresh:DisputeRefresh){
  if(!refresh.feeSats)return validateDisputeRefresh(trade,d,locks,actor,refresh);
  const tx=financialPSBT(refresh.proof),idx=locks.length+1;
  const input=tx.getInput(idx),leaf=input.tapLeafScript?.[0];
  const [tapTree]=getArkPsbtFields(tx,idx,VtxoTaprootTree);
  if(!tapTree||!leaf||!input.witnessUtxo||!input.txid||input.index===undefined||input.tapScriptSig?.length!==1)
    throw new Error("Invalid sponsored escrow renewal.");
  const ownerKey=hex(input.tapScriptSig[0][0].pubKey),operator=refresh.nextSigner??escrowSigner({...d,locks});
  const keys=leafKeys(leaf[1]);
  if(ownerKey===operator||keys.length!==2||!keys.includes(ownerKey)||!keys.includes(operator))
    throw new Error("Invalid renewal fee input owner.");
  const script=hex(input.witnessUtxo.script);
  validateDisputeRefresh(trade,d,locks,actor,refresh,undefined,{
    script,ownerKey,feeSats:refresh.feeSats,coin:{
      txid:hex(input.txid),vout:input.index,value:Number(input.witnessUtxo.amount),tapTree,
      proofTapLeafScript:leaf,forfeitTapLeafScript:leaf,operatorKeyTweaks:getArkPsbtFields(tx,idx,OperatorKeyTweak)[0],
      status:{confirmed:true}
    }
  });
}

export function verifyCase(trade:Trade,d=details(trade)){
  if(d.ruling)verifyRuling(trade,undefined,d);
  else verifyDispute(trade,d);
  return d;
}

export function verifyDispute(value:TradeInput,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value),s=d.dispute,c=s?.command;
 if(!c||c.action!=="dispute"||!roleOf(trade,c.actor)||!verifiedTraderCommandBytes(trade.id,s))throw new Error("Financial dispute opening authorization is invalid.");
 const end=d.statementDeadline;
 if(!end||end<0||!Number.isSafeInteger(end)||!Number.isSafeInteger(end*1000))
  throw new Error("Financial dispute evidence deadline is invalid.");
 const p=JSON.parse(c.payload);
 if(p.generation!==d.generation||!Array.isArray(p.locks)||p.locks.length!==2||!["matched","funded","payment_sent","cancelling"].includes(p.previousState))
  throw new Error("Financial dispute changed its funding generation or exact inputs.");
 if(p.refresh!==undefined)validateDisputeRefresh(trade,d,p.locks,c.actor,p.refresh);
 if(d.refreshProof){
  verifyDisputeRefreshProof(trade,d,p.locks,p.refresh);
 }else if(d.disputeRotations?.length||!sameEscrowLocks(p.locks,d.locks)){
  throw new Error("Financial dispute changed its funding generation or exact inputs.");
 }
 return end;
}

function verifyPriorRuling(trade:Trade,d:TradeDetails,evidenceIDs:unknown,noStatementsAt:unknown){
 if(!d.priorRulingSelection&&!d.priorRulingConsent)return;
 const consent=d.priorRulingConsent,prior=d.priorRuling;
 const actor=consent?.command.actor,executor=actor&&roleOf(trade,actor);
 if(!actor||!consent||!prior||!executor||!d.priorRulingSelection)
  throw new Error("The previously accepted ruling proof is incomplete.");
 const terms=JSON.parse(prior.command.payload);
 if(terms.noStatementsAt!==noStatementsAt||!Array.isArray(terms.evidenceIDs)||JSON.stringify(evidenceIDs)!==JSON.stringify(terms.evidenceIDs))
  throw new Error("The renewed ruling changes the accepted evidence.");
 const original={...d,ruling:prior,approvers:terms.approvers,executor,rulingSelection:d.priorRulingSelection,rulingConsents:{[actor]:consent}};
 if(!rulingConsent(trade,actor,original)||rulingUsesBitcoin(trade,original)||d.executor&&d.executor!==executor||
  terms.approvers!==d.approvers||!d.allocation||!Array.isArray(terms.allocation)||terms.allocation.length!==d.allocation.length||d.allocation.some((row,i)=>
    ["role","buyerBps","sellerBps","arbiterBps"].some(key=>terms.allocation[i]?.[key]!==row[key as keyof typeof row])))
  throw new Error("The renewed ruling changes the accepted award or executor.");
}
export function verifyRuling(value:TradeInput,payout?:Payout,parsed?:TradeDetails){
 const trade=tradeOf(value),d=parsed??details(value);
 const end=verifyDispute(trade,d);
 const s=d.ruling,c=s?.command;
 if(!c||c.action!=="ruling"||c.actor!==d.arbiter||!commandForTrade(c,trade.id)||
  !verifyAuthorityMessage(d.arbiter,s.signature,tradeCommandBytes(c)))throw new Error("The platform's ruling signature is invalid.");
 const p=JSON.parse(c.payload);
 verifyPriorRuling(trade,d,p.evidenceIDs,p.noStatementsAt);
 // A recovery checkpoint omits the evidence ciphertexts. When we have
 // the full records, the signed review must also match their exact IDs.
 const ids=Object.values(d.evidence??{}).map(entry=>entry.command.command_id).sort();
 const elapsed=end*1000<=Date.now(),review=p.evidenceIDs;
 const reviewed=Array.isArray(review)&&(!ids.length||JSON.stringify(ids)===JSON.stringify(review))&&
   (review.length===0 ? elapsed&&p.noStatementsAt===end :
    p.noStatementsAt===undefined&&review.every(id=>typeof id==="string"&&id.length>0)&&
    (review.length===1&&elapsed||review.length===2&&review[0]<review[1]));
 if(trade.policy_id!==POLICY||!d.makerBondPaired||d.locks.length!==2||d.outcome!=="dispute"||p.generation!==d.generation||p.dispute!==d.dispute!.command.command_id||
  p.executor!==undefined||p.payout!==undefined||p.penaltySats!=="0"||p.reviewed!==true||!reviewed||!p.bundles)
  throw new Error("Financial ruling changes its allocation, fees, penalties or evidence.");
 const roles=approverRoles(p.approvers);
 if(!roles.length||p.approvers!==d.approvers||Object.keys(p.bundles).length!==roles.length||roles.some(role=>!p.bundles[role]))throw new Error("Financial ruling changes its permitted trader signatures.");
 if(!d.allocation||!Array.isArray(p.allocation)||d.allocation.length!==p.allocation.length||d.allocation.some((row,i)=>["role","buyerBps","sellerBps","arbiterBps"].some(key=>p.allocation[i]?.[key]!==row[key as keyof typeof row])))throw new Error("Financial ruling contribution allocation differs.");
 const amounts=allocateContributions(trade,d.allocation);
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
    if(!c||c.action!==(i===0?"cancel":"refund")||!roleOf(trade,c.actor)||!verifiedTraderCommandBytes(trade.id,proof))
      throw new Error("Financial refund cancellation consent is missing or invalid.");
    const approved=JSON.parse(c.payload).payout as Payout;
    if(!approved||financialPSBT(approved.signedArkTx).id!==financialPSBT(payout.signedArkTx).id||
      approved.checkpointTxs.length!==payout.checkpointTxs.length||approved.checkpointTxs.some((cp,j)=>financialPSBT(cp).id!==financialPSBT(payout.checkpointTxs[j]).id)||
      financialPSBT(approved.pendingProof).id!==financialPSBT(payout.pendingProof).id)
      throw new Error("Financial refund differs from the participants' exact cancellation consent.");
  }
}

// The buyer approves the original contributions and the exact destinations
// and values, independent of which replacement outpoints back them later.
export function renewedReleaseDigest(trade:Trade,d:TradeDetails):string{
  if(trade.policy_id!==POLICY||!d.makerBondPaired||d.outcome||d.dispute||!d.paymentReadyAt||!d.readinessRenewal||
    d.locks.length!==2||(!d.readinessProof&&d.renewalHistory?.length))
    throw new Error("Renewed payment requires fully paired escrow.");
  const locks=originalDisputeLocks(trade,d);
  if(locks.some(lock=>lock.signer!==undefined)||!validContributions(trade,d,locks))
    throw new Error("Renewed payment changed the original contributions.");
  const terms=["arket.renewed-release.v1",NETWORK,COORDINATOR,POLICY,releasePolicy.codeHash,trade.id,d.generation,d.paymentReadyAt,participant(trade,"seller",d).actor,
    ...locks.map(l=>[l.role,l.txid,l.vout,l.value,l.script]),
    ...payouts(trade,{...d,locks}).map(o=>[Number(o.amount),hex(o.script)])];
  return hex(sha256(new TextEncoder().encode(JSON.stringify(terms))));
}

// Either wallet can save the next free renewal during release review.
// An executed renewal changes outpoints and requires a new review.
export function sameReleaseAfterRenewalApproval(before:Trade,after:Trade,actor:string){
  if(before.id!==after.id||before.state!=="payment_sent"||after.state!=="payment_sent"||
    before.revision===after.revision||!before.details||!after.details||!/^\d+$/.test(before.revision)||
    String(BigInt(before.revision)+1n)!==after.revision||roleOf(before,actor)!=="seller")return false;
  try{
    const prior=details(before),current=details(after),authorization=current.renewal,c=authorization?.command;
    if(!prior.readinessProof||!prior.paymentReport||prior.payout||currentEscrowRenewal(prior)||!authorization||!c||
      c.action!=="renew_escrow"||!roleOf(before,c.actor)||c.expected_revision!==before.revision||
      !verifiedTraderCommandBytes(before.id,authorization))return false;
    const p=JSON.parse(c.payload);
    if(p.generation!==current.generation||p.dispute!==undefined||!p.refresh||(p.refresh.feeSats??0)!==0||!sameEscrowLocks(p.locks,current.locks))return false;
    // Only a maker's detail read attaches the original pairing proof. A
    // snapshot can omit it. Keep comparing the signed consent and all locks.
    if(prior.pairingSignatures!==current.pairingSignatures&&
      (actor!==before.maker||prior.pairingSignatures!==undefined&&current.pairingSignatures!==undefined))return false;
    const terms=(t:Trade,d:TradeDetails)=>JSON.stringify({...t,revision:undefined,event_at:undefined,event_seq:undefined,
      details:{...d,pairingSignatures:undefined,renewal:undefined,followUpAt:undefined}});
    if(terms(before,prior)!==terms(after,current))return false;
    validateDisputeRefresh(before,prior,prior.locks,c.actor,p.refresh);
    return true;
  }catch{return false;}
}

function verifyPaymentReport(trade:Trade,d:TradeDetails){
  const report=d.paymentReport,c=report?.command;
  if(!report||!c||d.cancellation||d.ruling||!["payment_sent","releasing","completed"].includes(trade.state)||
    c.action!=="paid"||c.actor!==participant(trade,"buyer",d).actor||!verifiedTraderCommandBytes(trade.id,report))
    throw new Error("The buyer’s signed payment report is required for settlement.");
  const digest=renewedReleaseDigest(trade,d);
  if(JSON.parse(c.payload).renewedRelease!==digest)throw new Error("The payout differs from the buyer’s approval.");
  return digest;
}

export function verifyRenewedRelease(trade:Trade,d:TradeDetails){
  if(!d.readinessProof||d.payout)throw new Error("The payment report only replaces a payout after verified escrow renewal.");
  return verifyPaymentReport(trade,d);
}

// The SDK template binds the actual amounts, recipients, checkpoints and
// anchor. Apply the compiled transaction rules to either signing path.
function releaseTransaction(payout:Payout){
  const tx=financialPSBT(payout.signedArkTx),{version,lockTime,sequence,inputs,outputs}=releasePolicy;
  if(tx.version!==version||tx.lockTime!==lockTime||tx.inputsLength!==inputs||tx.outputsLength!==outputs||
    payout.checkpointTxs.length!==inputs||tx.getInput(0).sequence!==sequence||tx.getInput(1).sequence!==sequence||
    tx.getOutput(outputs-1).amount!==0n||!equalBytes(tx.getOutput(outputs-1).script!,P2A.script))
    throw new Error("The transaction differs from the signed release policy.");
  return tx;
}

// The signed command already identifies the trade and its exact revision.
// Commit to all transactions while allowing the other signers to add signatures.
export function releaseApproval(payout:Payout){
  const operation=releaseTransaction(payout).id;
  const ids=["arket.release.v1",operation,...payout.checkpointTxs.map(cp=>financialPSBT(cp).id),financialPSBT(payout.pendingProof).id];
  return {operation,payoutDigest:hex(sha256(new TextEncoder().encode(JSON.stringify(ids))))};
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
  if(!c||c.action!==(pairing?"pair_bond":withdrawal?"withdraw":"release")||c.actor!==owner.actor||!verifiedTraderCommandBytes(trade.id,proof))
    throw new Error(withdrawal?"Financial trade maker withdrawal authorization is missing or invalid.":"Financial trade seller release authorization is missing or invalid.");
  const payload=JSON.parse(c.payload);
  if(d.renewedRelease ? payload.renewedRelease!==verifyRenewedRelease(trade,d) : payload.renewedRelease!==undefined)
    throw new Error("The seller did not approve this settlement path.");
  if(pairing&&trade.maker_role==="seller"){
    if(payload.payout!==undefined||payload.generation!==d.generation||payload.securePrincipal!==trade.principal_sats||
      !sameEscrowLocks(payload.locks,d.locks.filter(lock=>lock.role==="maker_bond"))||
      payload.operation!==financialPSBT(payout.signedArkTx).id)
      throw new Error("Financial seller pairing differs from the exact authorized transaction.");
    return;
  }
  if(!withdrawal&&!pairing&&!d.renewedRelease){
    verifyPaymentReport(trade,d);
    const approval=releaseApproval(payout);
    if(payload.payout!==undefined||payload.payoutDigest!==approval.payoutDigest||payload.operation!==approval.operation)
      throw new Error("Financial trade release differs from the seller's exact authorization.");
    return;
  }
  if(d.renewedRelease&&(payload.payoutDigest!==undefined||payload.operation!==undefined))
    throw new Error("The seller did not approve this settlement path.");
  const approved=payload.payout as Payout,proposal=d.renewedRelease?releaseTransaction(payout):financialPSBT(payout.signedArkTx);
  if(!approved||financialPSBT(approved.signedArkTx).id!==proposal.id||approved.checkpointTxs.length!==payout.checkpointTxs.length||
    approved.checkpointTxs.some((cp,i)=>financialPSBT(cp).id!==financialPSBT(payout.checkpointTxs[i]).id)||
    financialPSBT(approved.pendingProof).id!==financialPSBT(payout.pendingProof).id)
    throw new Error(withdrawal?"Financial trade withdrawal differs from the maker's exact authorization.":"Financial trade release differs from the seller's exact authorization.");
}

// The buyer's deposit stays untouched. The seller changes the publication
// contract and supplies the full principal in the very same transaction.
export function sellerPairingOutputs(plan:SettlementPlan, walletSats:bigint) {
  const [escrow]=payouts(plan),change=walletSats-BigInt(plan.trade.principal_sats);
  if(plan.outcome!=="pairing"||plan.trade.maker_role!=="seller"||!plan.details.directFunding||
    change<0n||change>0n&&change<330n)throw new TradeValidationError("The sale needs exact funding and spendable change.");
  return change===0n?[escrow]:[escrow,{script:ArkAddress.decode(plan.details.maker.address).pkScript,amount:change}];
}

export function tradeInputs(value:TradeInput,parsed?:TradeDetails){
  const trade=tradeOf(value),d=parsed??details(value);
  const withArbiter=d.renewedRelease||["dispute","early_refund"].includes(d.outcome??"");
  const path=!withArbiter?escrowPath.release:payoutExecutor(trade,d)==="seller"?escrowPath.sellerRuling:escrowPath.buyerRuling;
  // Only an unpaired publication bond has a different tree. Build the paired
  // contract once per transaction even when both inputs spend it.
  let paired:ReturnType<typeof escrowContract>|undefined;
  return d.locks.map(coin=>{
    const publication=coin.role==="maker_bond"&&!d.makerBondPaired;
    const offer=publication?binding(trade,coin.role,d):undefined;
    const contract=offer?escrowContract(offer)
      :paired??=escrowContract(binding(trade,coin.role,d));
    const index=publication?offerPath.spend:path;
    const sale=offer?.pairing&&pairingTree(offer.pairing.owner,d.arbiter,d.operator,d.delay,offer.pairing.joint,trade.maker_role==="seller");
    return {txid:coin.txid,vout:coin.vout,value:coin.value,script:coin.script,tapTree:contract.encode(),
      ...(sale?{operatorKeyTweaks:sale.operatorKeyTweaks(sale.functionByName("spend")!)}:{}),
      tapLeafScript:contract.findLeaf(hex(contract.scripts[index]))};
  });
}

function proofInput({txid,vout,value,tapTree,tapLeafScript,operatorKeyTweaks}:ReturnType<typeof tradeInputs>[number]):ProofInput{
  return {txid,vout,value,tapTree,operatorKeyTweaks,status:{confirmed:true},proofTapLeafScript:tapLeafScript,forfeitTapLeafScript:tapLeafScript};
}

export function payoutTemplate(wallet:Pick<Wallet,"serverUnrollScript">,value:TradeInput){
  const plan=settlementPlan(value);
  if(plan.outcome==="pairing"&&plan.trade.maker_role==="seller")throw new TradeValidationError("Seller pairing requires the sale amount from the seller’s wallet.");
  return payoutTransactions(wallet,tradeInputs(plan,plan.details),payouts(plan,plan.details));
}

export function rolloverTemplate(wallet:Pick<Wallet,"serverUnrollScript">,trade:Trade,fresh:TradeDetails){
  const d=details(trade),bond=d.locks[0];
  if(d.locks.length!==1||bond.role!=="maker_bond"||bond.value!==Number(trade.maker_bond_sats)||
    bond.script!==escrowScript(binding(trade,"maker_bond",d)))
    throw new TradeValidationError("The original offer deposit differs from its signed terms.");
  return payoutTransactions(wallet,tradeInputs(trade,d),[{
    script:unhex(escrowScript(binding(trade,"maker_bond",fresh))),amount:BigInt(bond.value)
  }]);
}

export function jointMakerBond(trade:Trade,lock:LockedOutput):LockedOutput{
  if(trade.maker_role!=="buyer"&&trade.maker_role!=="seller"||!completeLock(lock)||lock.role!=="taker_bond"||lock.vout!==1||lock.signer!==undefined||
    !/^[0-9a-f]{64}$/.test(lock.txid)||!/^5120[0-9a-f]{64}$/.test(lock.script)||lock.value!==lockValue(trade,{},"taker_bond"))
    throw new TradeValidationError("The taker’s contribution differs from the joint deposit.");
  return {role:"maker_bond",txid:lock.txid,vout:0,value:lockValue(trade,{makerBondPaired:true},"maker_bond"),script:lock.script};
}

function takeRefund(wallet:Pick<Wallet,"serverUnrollScript">,candidate:Trade,payer:string|undefined,locks:LockedOutput[],both:boolean,d=details(candidate)){
  const role=payer&&roleOf(candidate,payer);
  if(candidate.state!=="listed"||candidate.taker!==payer||!d.taker||!d.directFunding||!role)
    throw new TradeValidationError("A take return needs the exact prospective payer.");
  const {binding,value}=fundingTarget(candidate,payer,d),[lock]=locks;
  if(locks.length!==1||!completeLock(lock)||lock.signer!==undefined||lock.role!==binding.role||lock.value!==value||lock.script!==escrowScript(binding)||
    (lock.vout!==0||both)&&!(lock.vout===1&&d.offlinePairing?.joint&&!d.makerBondPaired&&!d.offlinePairing.operation&&
      (role==="seller"?d.buyerPermit:d.salePermit&&BigInt(candidate.principal_sats)<=BigInt(d.offlinePairing.limitSats))))
    throw new TradeValidationError("The take return differs from the selected contribution.");
  // A failed joint match must return both outputs. A later cancellation
  // or timeout uses only the taker's output.
  const refund=both?[jointMakerBond(candidate,lock),lock]:locks;
  const inputs=tradeInputs(candidate,{...d,locks:refund,makerBondPaired:both?true:undefined,outcome:"early_refund",executor:role});
  return payoutTransactions(wallet,inputs,refund.map(({role,value})=>({
    script:ArkAddress.decode(role==="maker_bond"?d.maker.address:d.taker!.address).pkScript,amount:BigInt(value),
  })));
}

export function takeReturnTemplate(wallet:Pick<Wallet,"serverUnrollScript">,candidate:Trade,payer:string,locks:LockedOutput[]){
  return takeRefund(wallet,candidate,payer,locks,false);
}

export function jointRefundTemplate(wallet:Pick<Wallet,"serverUnrollScript">,candidate:Trade,locks:LockedOutput[]){
  return takeRefund(wallet,candidate,candidate.taker,locks,true);
}

// Read-only verification can reconstruct the original unroll policy even
// after a signer rotation. The taker's signed checkpoint pins that policy.
function refundWallet(payout:Payout){
  const [tree]=getArkPsbtFields(financialPSBT(payout.signedArkTx),0,VtxoTaprootTree);
  return {serverUnrollScript:CSVMultisigTapscript.decode(VtxoScript.decode(tree).scripts[0])};
}

// No match was recorded. Recreate the prospective taker and the two
// contributions from their signatures, without manufacturing a match stamp.
function verifyJointReturn(trade:Trade,d:TradeDetails){
  const {take,approval}=d.jointReturn!;
  if(trade.state!=="withdrawn"||d.outcome!=="withdrawal"||trade.taker||d.taker||d.makerBondPaired||d.matchedAt||d.matchProof||d.payout||
    d.paymentReadyAt||d.timingProof||d.readinessRenewal||d.readinessProof||d.paymentReport||
    d.expiryReturn||d.releaseConsent||d.released||d.pairingConsent||d.takerConsent||d.locks.length!==1||
    !d.offlinePairing?.joint||d.offlinePairing.operation||take?.command?.action!=="match"||
    !verifiedTraderCommandBytes(trade.id,take))
    throw new TradeValidationError("The joint return is missing the original unmatched offer.");
  const p=JSON.parse(take.command.payload),person:Participant=p.person,refund:Payout=p.take?.joint?.refund;
  if(!refund||!person||person.actor!==take.command.actor||person.actor===trade.maker||p.generation!==d.generation||
    (d.directFunding.readyOnJoint?!sameSignedFields(p.directFunding,d.directFunding):p.directFunding?.readyOnJoint||p.jointRenewal!==undefined)||
    p.take.role!==(trade.maker_role==="buyer"?"seller":"buyer")||p.take.rail!=="ark"||p.take.returnAddress!==person.address||
    receivingAddress(person.payoutKey,d.operator)!==person.address||!Array.isArray(p.locks)||p.locks.length!==1||
    p.operation!==p.locks[0]?.txid||!sameEscrowLocks(JSON.parse(approval.command.payload).locks,d.locks))
    throw new TradeValidationError("The joint return differs from the original offer or taker.");
  verifyRate(p.rate,d.arbiter);
  const selected=selectTradeAmount(trade,p.fiat,p.rate,d);
  const candidate:Trade={...selected,state:"listed",taker:person.actor,details:JSON.stringify({
    ...d,jointReturn:undefined,outcome:undefined,taker:person,acceptedRate:p.rate,
  })};
  if(p.principal!==candidate.principal_sats)throw new TradeValidationError("The joint return changed the sale amount.");
  const locks=[jointMakerBond(candidate,p.locks[0]),p.locks[0]];
  const paired:TradeDetails={...details(candidate),makerBondPaired:true,locks,takerConsent:take,pairingConsent:approval,
    offlinePairing:{...d.offlinePairing,operation:p.operation}};
  const wallet=refundWallet(refund);
  verifyPairingConsent(candidate,paired,{wallet});
  validatePayoutBundle(settlementPlan(candidate,{parsed:paired}),refund,jointRefundTemplate(wallet,candidate,p.locks),[person.key]);
}

// Predict the same output at take and verify it again against the receipt.
// The buyer approval has no principal input or change.
export function pairedDeposit(wallet:Pick<Wallet,"serverUnrollScript">,trade:Trade,d:TradeDetails,original:LockedOutput,permit:string,source:SaleSource={}):LockedOutput{
  const bound=binding(trade,"maker_bond",{...d,locks:[original],makerBondPaired:undefined});
  const bond=escrowContract(bound);
  if(!bound.pairing||original.role!=="maker_bond"||original.vout!==0||original.script!==hex(bond.pkScript)||
    original.value!==Number(trade.maker_bond_sats)||!d.taker||d.taker.key===bound.pairing.owner)
    throw new TradeValidationError("The deposit differs from the approved offer.");
  const seller=trade.maker_role==="seller";
  const deposit=pairingTree(bound.pairing.owner,d.arbiter,d.operator,d.delay,bound.pairing.joint,seller);
  const sale=source.shared?pairingTree(source.shared.owner,d.arbiter,d.operator,d.delay,source.shared.joint,true):deposit;
  const escrow=escrowContract(binding(trade,"maker_bond",{...d,locks:[],makerBondPaired:true}));
  const joint=d.takerConsent&&JSON.parse(d.takerConsent.command.payload).take?.joint as TakeTerms["joint"];
  if(joint&&(source.saleTxid!==undefined||source.shared!==undefined||permit!==(seller?d.salePermit:d.buyerPermit)))
    throw new TradeValidationError("Joint funding must use the original offer approval.");
  const txid=joint?jointOperation(wallet,bound.pairing,deposit,bond,escrow,original.txid,d.taker.key,permit,
      joint.checkpoints,lockValue(trade,d,"taker_bond"),ArkAddress.decode(d.taker.address).pkScript,joint.change,seller?trade.principal_sats:"0"):
    offlineOperation(wallet,bound.pairing,deposit,bond,escrow,original.txid,d.taker.key,seller?trade.principal_sats:"0",permit,source,sale);
  return {role:"maker_bond",txid,vout:0,value:lockValue(trade,{makerBondPaired:true},"maker_bond"),script:hex(escrow.pkScript)};
}

export function pairedPenaltyTemplate(wallet:Pick<Wallet,"serverUnrollScript">,trade:Trade,d:TradeDetails,bond:LockedOutput){
  if(trade.maker_role!=="buyer"||d.offlinePairing?.limitSats!=="0"||!d.taker||!d.buyerPermit)
    throw new TradeValidationError("The buyer’s deposit approval is missing.");
  const plan=settlementPlan(trade,{parsed:{...d,makerBondPaired:true},outcome:"early_refund",executor:"seller",locks:[bond]});
  return {plan,template:payoutTransactions(wallet,tradeInputs(plan),timeoutOutputs(trade,d))};
}

export function payoutTransactions(wallet:Pick<Wallet,"serverUnrollScript">,inputs:ReturnType<typeof tradeInputs>,
  outputs:Parameters<typeof buildOffchainTx>[1]){
  // Public SDK state follows its signer-rotation policy. An independent info
  // read adds a round trip and can mix epochs with the existing wallet.
  const txs=buildOffchainTx(inputs,outputs,wallet.serverUnrollScript);
  const message={type:"get-pending-tx" as const,expire_at:0};
  const proof=Proof.create(message,inputs.map(proofInput),[]);
  return {...txs,proof};
}

export function validatePayoutBundle(value:TradeInput,payout:Payout,template:ReturnType<typeof payoutTemplate>,required:string[]){
  const count=details(value).locks.length;
  const tx=financialPSBT(payout.signedArkTx),proof=financialPSBT(payout.pendingProof);
  if(tx.id!==template.arkTx.id||proof.id!==template.proof.id||payout.checkpointTxs.length!==count||template.checkpoints.length!==count)
    throw new Error("Financial trade payout bytes differ from the approved template.");
  inputBinding(proof,template.proof,0);
  const checkpoints:Transaction[]=[];
  for(let i=0;i<count;i++){
    const cp=financialPSBT(payout.checkpointTxs[i]);
    if(cp.id!==template.checkpoints[i].id)throw new Error("Financial trade checkpoint differs.");
    const leaf=inputBinding(tx,template.arkTx,i);
    inputBinding(cp,template.checkpoints[i],0);
    inputBinding(proof,template.proof,i+1);
    // Only keys on this input's locally rebuilt leaf can be required here.
    const signers=required.length?leafKeys(leaf):[];
    const check=required.filter(key=>signers.includes(key));
    if(check.length||tx.getInput(i).tapScriptSig?.length)verifyTapscriptSignatures(tx,i,check);
    if(check.length||cp.getInput(0).tapScriptSig?.length)verifyTapscriptSignatures(cp,0,check);
    if(check.length||proof.getInput(i+1).tapScriptSig?.length)verifyTapscriptSignatures(proof,i+1,check,[],[1]); // Public Proof uses SIGHASH_ALL.
    if(i===0&&(check.length||proof.getInput(0).tapScriptSig?.length))verifyTapscriptSignatures(proof,0,check,[],[1]);
    checkpoints.push(cp);
  }
  return {arkTx:tx,checkpoints,proof};
}

export function verifyPayoutPreparation(wallet:Pick<Wallet,"serverUnrollScript">,value:TradeInput,preparation:PayoutPreparation){
  const plan=settlementPlan(value),d=plan.details;
  if(!d.released||!preparation?.response||!Array.isArray(preparation.checkpoints))throw new Error("Financial exact payout preparation is missing.");
  const required=[d.arbiter,...(!d.renewedRelease&&!["dispute","early_refund"].includes(d.outcome??"")?[participant(plan,payoutPeer(plan,d),d).key]:[])];
  const template=payoutTemplate(wallet,plan);
  validatePayoutBundle(plan,d.released,template,required);
  verifyReleaseConsent(plan,d.released,d);
  const request=parseSubmit(d.released);
  const payoutSigners=(tx:Transaction,index:number)=>{
    const leaf=tx.getInput(index).tapLeafScript?.[0]?.[1];
    if(!leaf)throw new Error("Financial payout recovery leaf is missing.");
    return leafKeys(leaf);
  };
  verifySubmissionResponse(request,preparation.response,escrowSigner(d),payoutSigners);
  for(const {server} of matchCheckpoints(request,preparation.checkpoints))
    verifyTapscriptSignatures(server,0,payoutSigners(server,0));
  return template;
}

// The signed terms determine ownership. The independent Bitcoin recovery
// destination must still match the active wallet at dispatch.
export type TradePayment = {
  destination:string;member:TradeMember;snapshot:Trade;pendingProof:string;checkpointTxs:string[];
  purpose?:"recipient-approval";takeFunding?:string;
};

export function checkPaymentFields(payment:TradePayment){
  if(!payment.member||!payment.snapshot||
    Object.keys(payment).some(key=>!["destination","member","snapshot","pendingProof","checkpointTxs","purpose","takeFunding"].includes(key))||
    payment.purpose!==undefined&&(payment.purpose!=="recipient-approval"||payment.takeFunding!==undefined))
    throw new Error("Financial payment contains unsupported instructions.");
  if(!Array.isArray(payment.checkpointTxs)||!payment.checkpointTxs.length)
    throw new Error("Financial trade checkpoint shares are missing.");
}

// Also runs on restored records, without querying a mutable wallet balance.
// The maker's signed operation ID binds the transaction and every checkpoint.
export function verifyMixedPayment(plan:SettlementPlan,bundle:Payout,member:TradeMember,cosigned=true){
  const d=plan.details,source=plan.locks[0],proof=financialPSBT(bundle.pendingProof);
  const {tx,inputs}=parseSubmit(bundle,true),[bond,...wallet]=inputs;
  if(member.actor!==plan.trade.maker||member.address!==d.maker.address||member.generation!==d.generation||member.id!==plan.id||
    !wallet.length||proof.inputsLength!==tx.inputsLength+1||bond.txid!==source.txid||bond.vout!==source.vout||
    bond.script!==source.script||bond.value!==BigInt(source.value))
    throw new TradeValidationError("The seller's original deposit or wallet inputs differ.");
  const expected=sellerPairingOutputs(plan,wallet.reduce((sum,input)=>sum+input.value,0n));
  if(tx.outputsLength!==expected.length+1||
    expected.some(({script,amount},i)=>tx.getOutput(i).amount!==amount||hex(tx.getOutput(i).script!)!==hex(script))||
    tx.getOutput(expected.length).amount!==0n||hex(tx.getOutput(expected.length).script!)!==hex(P2A.script))
    throw new TradeValidationError("The paired seller amount or wallet change differs.");
  const lookup=Proof.create({type:"get-pending-tx",expire_at:0},inputs.map(({input})=>({
    txid:input.txid,index:input.index,witnessUtxo:input.witnessUtxo,sequence:input.sequence,
  })));
  if(lookup.id!==proof.id)throw new TradeValidationError("The seller funding proof is for a different request.");
  for(const [i,item] of inputs.entries()){
    const leaf=item.input.tapLeafScript?.[0]?.[1];
    if(!leaf||item.input.tapLeafScript?.length!==1)throw new TradeValidationError("The pairing input script is missing.");
    const keys=leafKeys(leaf);
    const required=i===0?(cosigned?[d.maker.key,d.arbiter]:[d.maker.key]):[keys[0]];
    const pi=proof.getInput(i+1);
    const paths=[tx.getInput(i),pi];
    if(i===0)paths.push(proof.getInput(0));
    if((i===0?keys.join()!==[d.maker.key,d.arbiter,d.operator].join():
      keys.length!==2||keys[1]!==d.operator||[d.operator,d.arbiter,d.taker!.key].includes(keys[0]))||
      paths.some(input=>input.tapLeafScript?.length!==1||hex(input.tapLeafScript[0][1])!==hex(leaf))||
      !pi.txid||hex(pi.txid)!==item.txid||pi.index!==item.vout||pi.witnessUtxo?.amount!==item.value||
      hex(pi.witnessUtxo.script)!==item.script)
      throw new TradeValidationError("The seller funding signer or proof differs.");
    verifyTapscriptSignatures(tx,i,required);
    verifyTapscriptSignatures(item.checkpoint,0,required);
    verifyTapscriptSignatures(proof,i+1,required,[],[1]);
    if(i===0)verifyTapscriptSignatures(proof,0,required,[],[1]);
  }
  return {tx,inputs};
}

export function verifyTradePayment(request:Submit,payment:TradePayment){
  checkPaymentFields(payment);
  const {member,snapshot,checkpointTxs,pendingProof}=payment;
  const bundle:Payout={signedArkTx:request.signedArkTx,checkpointTxs,pendingProof};
  if(!Array.isArray(request.checkpointTxs)||checkpointTxs.length!==request.checkpointTxs.length||
    withholdCheckpoints(bundle).checkpointTxs.some((cp,i)=>cp!==request.checkpointTxs[i]))
    throw new Error("Financial trade checkpoint shares differ from the exact unsigned request.");
  const plan=settlementPlan(snapshot),d=plan.details;
  if(!payment.takeFunding&&d.outcome==="pairing"&&snapshot.maker_role==="seller"){
    if(!payment.destination||payment.purpose!==undefined)throw new Error("Financial pairing dispatch requires the maker’s wallet.");
    verifyReleaseConsent(plan,bundle,d);
    const {tx}=verifyMixedPayment(plan,bundle,member);
    return {tx,bundle};
  }
  const {tx,inputs}=parseSubmit(request);
  if(payment.takeFunding){
    const target=fundingTarget(snapshot,member.actor,d),out=tx.getOutput(0);
    if(!d.directFunding||snapshot.state!=="listed"||snapshot.taker!==member.actor||d.taker?.address!==member.address||
      d.generation!==member.generation||snapshot.id!==member.id||inputs.length!==1||
      tx.outputsLength!==2||hex(tx.getOutput(1).script!)!==hex(P2A.script)||tx.getOutput(1).amount!==0n||
      hex(out.script!)!==hex(ArkAddress.decode(member.address).pkScript)||out.amount!==BigInt(target.value)||
      inputs[0].txid!==payment.takeFunding||inputs[0].vout!==0||inputs[0].value!==out.amount||
      inputs[0].script!==escrowScript(target.binding))
      throw new Error("Financial losing take return differs from its exact inputs or payer.");
    return {tx,bundle};
  }
  const role=roleOf(plan,member.actor),expected=payouts(plan,d);
  if(payment.purpose!==undefined&&(payment.purpose!=="recipient-approval"||
    d.outcome==="withdrawal"||role!==payoutPeer(plan,d)||role===payoutExecutor(plan,d)))
    throw new Error("Financial recipient approval cannot authorize this wallet's dispatch.");
  if(d.outcome==="withdrawal"){
    const locked=d.locks[0],input=inputs[0],out=tx.getOutput(0);
    if(member.actor!==snapshot.maker||member.address!==d.maker.address||member.id!==snapshot.id||member.generation!==d.generation||
      !payment.destination||tx.outputsLength!==2||inputs.length!==1||
      hex(out.script!)!==hex(expected[0].script)||out.amount!==BigInt(snapshot.maker_bond_sats)||input.txid!==locked.txid||input.vout!==locked.vout||
      input.script!==locked.script||input.value!==BigInt(snapshot.maker_bond_sats)||escrowScript(binding(plan,"maker_bond",d))!==locked.script||
      hex(tx.getOutput(1).script!)!==hex(P2A.script)||tx.getOutput(1).amount!==0n)
      throw new Error("Financial withdrawal must return the exact maker bond to its wallet.");
    return {tx,bundle};
  }
  if(!role||member.id!==snapshot.id||member.generation!==d.generation||!payment.destination||
    tx.outputsLength!==expected.length+1||inputs.length!==d.locks.length||
    d.outcome!=="refund"&&d.outcome!=="dispute"&&d.outcome!=="pairing"&&d.outcome!=="early_refund"&&d.locks.length!==2||
    d.outcome==="pairing"&&role!==payoutExecutor(plan,d))
    throw new Error("Financial trade payout consent differs.");
  if(d.renewedRelease||d.outcome==="pairing")verifyReleaseConsent(plan,bundle,d);
  if(d.outcome==="dispute"){
    verifyRuling(plan,bundle,d);
    if(role===payoutExecutor(plan,d)&&!rulingConsent(plan,member.actor,d))throw new Error("Financial dispute selection is not authenticated.");
  }
  if(d.outcome==="early_refund"){
    if(role!==payoutExecutor(plan,d)&&payment.purpose!=="recipient-approval")throw new Error("Financial early return belongs to another trader.");
    verifyReleaseConsent(plan,bundle,d);
  }
  if(d.outcome==="refund")verifyRefundConsent(plan,bundle,true,d);
  // payouts() checked each lock against the contract. Bind these exact
  // prevouts to the parsed transaction without rebuilding the trees again.
  for(let i=0;i<d.locks.length;i++){
    const locked=d.locks[i],input=inputs[i];
    if(input.txid!==locked.txid||input.vout!==locked.vout||
      input.script!==locked.script||input.value!==BigInt(locked.value))
      throw new Error("Financial trade payout inputs or allocation differ.");
  }
  if(expected.some((out,i)=>hex(tx.getOutput(i).script!)!==hex(out.script)||tx.getOutput(i).amount!==out.amount)||
    hex(tx.getOutput(expected.length).script!)!==hex(P2A.script)||tx.getOutput(expected.length).amount!==0n||
    inputs.reduce((sum,input)=>sum+input.value,0n)!==expected.reduce((sum,out)=>sum+out.amount,0n))
    throw new Error("Financial trade payout allocation must conserve all funds.");
  return {tx,bundle};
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
  return hex(sha256(new Uint8Array([...tradeCommandBytes(proof.command),...unhex(proof.signature)])));
 });
 return hex(sha256(new TextEncoder().encode(JSON.stringify(hashes))));
}
