import type {Trade} from "../protocol";
import {sameReviewTerms} from "./lifecycle";

// Only the page holds this selection, from entering Receive until review or
// dismissal. The wallet's available balance alone never authorizes a spend.
export type FundingRequest={
  source:Trade;
  session?:string;
  actor:string;
  amount:bigint;
  required:bigint;
  action:"match"|"publish"|"lock";
  choice?:{fiat:string;method:string};
  phase:"receiving"|"funded"|"repricing";
};

export function currentFunding(request:FundingRequest|undefined,trade:Trade|undefined,actor:string|undefined,session:string|undefined){
  if(request&&trade&&request.actor===actor&&request.session===session&&sameReviewTerms(request.source,trade))return request;
}

function coverage(required:bigint,available?:string){
  if(available===undefined)return {shortfall:0n,covered:false};
  const difference=required-BigInt(available);
  return {shortfall:difference>0n?difference:0n,covered:difference<=0n};
}

// An existing reserved sale can use its previously excluded sats exactly once.
export function fundingNeed(action:FundingRequest["action"]|undefined,amount:bigint,available?:string,reserve=0n){
  const required=action==="publish"?amount+reserve:action==="lock"?(amount>reserve?amount-reserve:0n):amount;
  return {required,...coverage(required,available)};
}

export function receiveProgress(request:FundingRequest,wallet:{
  availableSats?:string;connected:boolean;preparing:boolean;conversionPending:boolean;
}){
  const {shortfall:remaining,covered}=coverage(request.required,wallet.availableSats);
  // Partial credits may reduce the suggestion. Never increase it automatically.
  const suggested=remaining>0n&&remaining<request.amount?remaining:request.amount;
  const funded=covered&&wallet.connected&&!wallet.preparing&&!wallet.conversionPending;
  return {remaining,suggested:String(suggested),funded};
}

export function fundingStep(request:FundingRequest,room:{
  action?:FundingRequest["action"];fiat?:string;method:string;
  ready:boolean;waitingForRate:boolean;covered:boolean;checkingSale?:boolean;
}){
  // An automatic balance check temporarily hides the manual lock action.
  // Keep a top-up open for this same match. A new revision, expired window
  // or changed wallet still dismisses it before any manual review.
  if(request.action==="lock"&&room.checkingSale&&!room.action)return "wait";
  if(request.action!==room.action)return "dismiss";
  if(request.action==="match"&&(!request.choice||request.choice.fiat!==room.fiat||request.choice.method!==room.method))return "dismiss";
  if(request.phase==="receiving")return "wait";
  if(!room.ready)return "dismiss";
  if(request.action==="match"){
    if(request.phase==="funded")return "reprice";
    if(room.waitingForRate)return "wait";
  }
  return room.covered?"review":"dismiss";
}
