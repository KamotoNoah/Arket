import type { components } from "../api.gen";
import { TradeValidationError, type Receipt, type Trade } from "../protocol";
import { sameSignedFields } from "../trade/lifecycle";
import { details, tradeCommandSlot, verifyTradeConsent, type SignedTradeCommand } from "../trade/model";
import { read, retainMatchReceipts } from "../trade/storage";
import { RecoveryFailure } from "./types";

type SavedMatch = { id: string; signed: SignedTradeCommand };
const verified = Symbol("verified match");

// Only this module can stage a Match for the commands store. An archive page
// checks every receipt before it installs members and commits the batch.
export type VerifiedMatch = SavedMatch & { receipt: Receipt; readonly [verified]: true };

// An observed trade can wake a pending Take. Only its verified receipt can
// complete the command, even when the same consent appears in both replies.
export function matchingTakeTerms(trade: Trade, {signed}: SavedMatch) {
  const command = signed.command;
  if (command.action !== "match" || trade?.id !== command.trade_id || trade.taker !== command.actor) return;
  const terms = details(trade);
  const match = terms.takerConsent;
  if (match && match.signature === signed.signature && sameSignedFields(match.command,command)) return terms;
}

export function verifyMatchReceipt(saved: SavedMatch, receipt: Receipt): VerifiedMatch {
  const {id,signed} = saved;
  if (receipt?.command_id !== signed.command.command_id) throw new RecoveryFailure("invalid");
  const terms = matchingTakeTerms(receipt.trade,saved);
  if (!terms) throw new RecoveryFailure("invalid");
  verifyTradeConsent(receipt.trade,terms);
  return { id, signed, receipt, [verified]: true };
}

export async function retainMatchReceipt(saved: SavedMatch, receipt: Receipt, current: () => void,
  retained?: (row: VerifiedMatch) => void) {
  const row = verifyMatchReceipt(saved,receipt);
  await retainMatchReceipts([row],current);
  current();
  retained?.(row);
  return row.receipt;
}

// A live event can arrive before the first status call. Its consent locates
// a journal slot but can never supply the command we verify against.
export async function retainLiveMatchReceipt(receipt:Receipt,actor:string,current:()=>void,
  retained?:(row:VerifiedMatch)=>void){
  const {trade}=receipt;
  if(trade.taker!==actor)return false;
  const command=details(trade).takerConsent?.command;
  if(command?.action!=="match"||command.actor!==actor||command.trade_id!==trade.id||
    command.command_id!==receipt.command_id)return false;
  const saved=await read<SavedMatch & {status:string}>("commands",tradeCommandSlot(command));
  current();
  if(saved?.status!=="pending"||!saved.signed.recovery)return false;
  await retainMatchReceipt(saved,receipt,current,retained);
  return true;
}

type TakeStatus = components["schemas"]["TakeStatus"];
export type TakeDecision = TakeStatus & ({state:"matched";receipt:Receipt}|{state:Exclude<TakeStatus["state"],"matched">});

function sameTake(a:SavedMatch,b:SavedMatch){
  return a.id===b.id&&a.signed.signature===b.signed.signature&&
    sameSignedFields(a.signed.recovery,b.signed.recovery)&&sameSignedFields(a.signed.command,b.signed.command);
}

export function takeDecisions(current:()=>void){
  // Details can win the race even before the writer starts reconciling.
  // Keep only one handoff. Every other case still has the durable journal.
  let recent:VerifiedMatch|undefined,closed=false;
  const waiters=new Map<string,{saved:SavedMatch;wake:()=>void;accept:(row:VerifiedMatch)=>void;stop:()=>void}>();
  function observeMatch(trade:Trade){
    const waiter=waiters.get(trade.id);
    if(waiter&&matchingTakeTerms(trade,waiter.saved))waiter.wake();
  }
  function observeMatchReceipt(row:VerifiedMatch){
    if(closed)return;
    const waiter=waiters.get(row.signed.command.trade_id);
    if(waiter&&sameTake(row,waiter.saved))waiter.accept(row);
    else recent=row;
  }
  async function status(saved:SavedMatch,read:(signal?:AbortSignal)=>Promise<TakeStatus>,
    reconciling?:Promise<unknown>,accepted?:(trade:Trade)=>void):Promise<TakeDecision>{
    function won({receipt}:VerifiedMatch):TakeDecision{
      current();
      accepted?.(receipt.trade);
      return {state:"matched",otherWinner:false,receipt};
    }
    if(recent&&sameTake(saved,recent)){
      const row=recent;recent=undefined;
      try{return won(row);}
      finally{await reconciling;current();}
    }
    const id=saved.signed.command.trade_id,controller=new AbortController();
    // Recovery gets one ordinary read. Only foreground probes share a short deadline.
    const signal=reconciling?AbortSignal.any([controller.signal,AbortSignal.timeout(5_000)]):controller.signal;
    // Status and details share one notification after the exact receipt is
    // durable. The wallet can show the match while the writer catches up.
    let winner=false,accept!:(row:VerifiedMatch)=>void,wake!:()=>void;
    const received=new Promise<VerifiedMatch>(resolve=>{accept=resolve;}).then(won);
    const update=new Promise<void>(resolve=>{wake=resolve;});
    function stop(){wake();controller.abort();}
    // Resolve the race before aborting the redundant read.
    void received.then(stop,stop);
    const waiter={saved,wake,stop,accept(row:VerifiedMatch){
      winner=true;accept(row);
    }};
    waiters.set(id,waiter);
    async function probe():Promise<TakeDecision>{
      const result=await Promise.race([received,read(signal)]);
      current();
      if(winner)return received;
      if(result.state!=="matched")return {...result,state:result.state};
      if(!result.receipt)throw new TradeValidationError("The coordinator hasn’t provided the receipt for this match. Check the trade before continuing.");
      await retainMatchReceipt(saved,result.receipt,current,waiter.accept);
      return received;
    }
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      // Only a committed win is immutable. Reconcile the writer even if
      // details supplied the receipt while a status read was in flight.
      const [writer,result]=await Promise.allSettled([reconciling,probe()]);
      current();
      if(writer.status==="rejected")throw writer.reason;
      if(winner)return received;
      if(result.status==="rejected")throw result.reason;
      if(!reconciling)return result.value;
      if(result.value.awaitingMatch&&!result.value.otherWinner){
        timer=setTimeout(wake,750);
        await update;current();
      }
      if(winner)return received;
      const last=await probe();
      current();
      return winner?received:last;
    }finally{
      clearTimeout(timer);
      if(waiters.get(id)===waiter)waiters.delete(id);
    }
  }
  function close(){
    closed=true;recent=undefined;
    for(const waiter of waiters.values())waiter.stop();
    waiters.clear();
  }
  return {status,observeMatch,observeMatchReceipt,close};
}
