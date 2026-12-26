import {TradeValidationError} from "../protocol";
import type {Payout} from "../trade/model";
import {pendingCommands} from "../trade/storage";
import type {SavedCommand} from "./trade-runtime";

export type SavedTake={saved:SavedCommand;operation:string;payout?:Payout};

// A review has direct funding terms but no Take. An unrecognized Match
// must stay pending, even if its JSON is readable or has an operation ID.
function inspect(saved:SavedCommand):SavedTake|"review"|"unreadable"|undefined{
  const command=saved.signed.command;
  if(command.action!=="match")return;
  try{
    const payload=JSON.parse(command.payload);
    if(payload&&typeof payload==="object"&&!Array.isArray(payload)){
      const {take,directFunding,operation,payout,locks}=payload;
      if(take===undefined&&operation===undefined&&payout===undefined&&locks===undefined&&
        directFunding&&typeof directFunding==="object"&&!Array.isArray(directFunding))return "review";
      if(take&&typeof take==="object"&&!Array.isArray(take)&&typeof operation==="string"&&/^[0-9a-f]{64}$/.test(operation))
        return {saved,operation,payout};
    }
  }catch{/* Keep the original command and its exclusions. */}
  return "unreadable";
}

// Discovery can continue past an unreadable row. Queue only the slot,
// so financial admission always reloads the current command and receipt.
export function discoverMatch(saved:SavedCommand){
  const match=inspect(saved);
  return {review:match==="review",takeID:typeof match==="object"?saved.id:undefined};
}

export function savedTake(saved:SavedCommand){
  const match=inspect(saved);
  if(match==="unreadable")throw new TradeValidationError("Recover the exact take submission before continuing.");
  if(match!=="review")return match;
}

// Acceptance and sync resume the first Take before membership checks.
// Funding can only reuse its own exact operation. An unreadable or different
// attempt prevents a new one, without hiding a recoverable exact command.
export async function pendingTakeFor(trade:string,actor:string,request:"match"|"sync"|{operation:string}){
  const scope=request==="sync"?{trade,actor}:{trade,actor,action:"match"};
  const remaining:string[]=[];
  let take:SavedTake|undefined,blocked=false;
  for await(const saved of pendingCommands<SavedCommand>(scope)){
    if(!take){
      const match=inspect(saved);
      if(match==="review")continue;
      if(typeof match==="object"&&(typeof request==="string"||match.operation===request.operation)){
        take=match;
        if(request!=="sync")break;
        continue;
      }
      if(match)blocked=true;
    }
    // Reload the other pending commands after resumption for receipt lookup.
    if(request==="sync")remaining.push(saved.id);
  }
  if(!take&&blocked)throw new TradeValidationError("Recover the exact take submission before continuing.");
  return {take,remaining};
}
