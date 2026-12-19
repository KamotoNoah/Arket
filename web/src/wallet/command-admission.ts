import { WalletStorageError, FinancialBusy, FinancialPending, RecoveryFailure, WalletPaymentPending, PublishRefusal, WalletRefusal, type WalletCommand, type WalletReply, type WalletState } from "./types";
import {PaymentAmountError,type Trade} from "../protocol";
import {timings} from "./timings";

// A posted command can still be in transit when another tab asks to take
// over. Some opening work also needs the worker's queue to finish once
// admitted; configure/connect can be abandoned at either point.
const handoverReads=new Set<WalletCommand["method"]>(["inspect","unlock","create","restore","protect","reveal","deviceVaultKey",
  "activity","destination","recovery","discover","restoreReservations","prepareExits","tradeIDs","tradeIdentity","authorize",
  "reviewTrade","serviceWatch","service","caseChat","offerPolicy","offerPresets","tradeUpdateRead","cacheTrades","lightningDetails",
  "quoteLightning","tradeObserved","retryBackups","retryReputation","networkChanged","resume","lock"]);
export function handoverAdmission(method:WalletCommand["method"]){
  if(method==="connect"||method==="configure")return "interruptible";
  return handoverReads.has(method)?"worker":"posted";
}

type Contention = {
  withdrawal?: "wait" | "refuse";
  bitcoinExit?: "refuse";
  sdk?: "refuse" | "tradeFunding";
  deferTradeSync?: true;
};

// Only commands reaching the financial queue use these rules. Background
// reads and offer-availability commands are routed before this check.
export function commandContention(command: WalletCommand): Contention {
  switch (command.method) {
    case "send":
    case "renew":
    case "payLightning":
      return {withdrawal:"refuse",bitcoinExit:"refuse",sdk:"refuse"};
    case "withdrawal":
    case "bitcoinRecovery":
      return {withdrawal:"refuse",sdk:"refuse"};
    case "tradeStart":
      return {withdrawal:"refuse",bitcoinExit:"refuse"};
    case "escrowRenewal":
      return {withdrawal:"refuse",bitcoinExit:"refuse",sdk:"tradeFunding"};
    case "tradeAction":
      switch (command.action) {
        case "pause": case "resume": case "discard": return {};
        case "sync": return {deferTradeSync:true};
        case "match": case "paid": case "decline": case "retract":
          return {withdrawal:"refuse",bitcoinExit:"refuse"};
        default: return {withdrawal:"refuse",bitcoinExit:"refuse",sdk:"tradeFunding"};
      }
    case "receiveLightning":
      return {withdrawal:"refuse",bitcoinExit:"refuse",sdk:command.amount===undefined&&!command.reusable?undefined:"refuse"};
    case "recovery":
      return {withdrawal:"wait"};
    case "discover":
      return {withdrawal:"wait",sdk:"refuse"};
    case "writer":
      return {bitcoinExit:"refuse"};
    default:
      return {};
  }
}

export function offerAvailability(action:string):action is "pause"|"resume"|"discard"{
  return action==="pause"||action==="resume"||action==="discard";
}

const safeErrorPattern =
  /^(This wallet is open|This browser already|A vault already|Incorrect password|Check the recovery|Use a password|Unlock your wallet|Create or restore|Bitcoin |Current Bitcoin|Saved Bitcoin|Claim this browser|The vault identity|Browser storage|Could not read|Recovery (verification|exit|wallet|has no|verifier|relay|record)|Verify both recovery|Writer coordination|Financial |Submission outcome|Finalization outcome)/;

export function walletErrorMessage(error:unknown){
  const message=error instanceof Error?error.message:"";
  if((error as {code?:string})?.code==="standing_admission"||/\b(?:standings?|reputation)\b/i.test(message))
    return "Your wallet couldn’t verify this trade. If this continues, check Backup & recovery.";
  const safe=error instanceof WalletStorageError||error instanceof RecoveryFailure||error instanceof PaymentAmountError||error instanceof FinancialPending||error instanceof WalletRefusal||
    (error as {code?:string})?.code==="standing_pending"||safeErrorPattern.test(message);
  return safe ? message : undefined;
}

export function classifyCommandError(id:string,error:unknown,state:WalletState){
  return {
    id,
    state,
    pending:error instanceof WalletPaymentPending?"wallet":error instanceof FinancialBusy?"busy":error instanceof FinancialPending?"effect":undefined,
    publishIssue:error instanceof PublishRefusal?error.issue:undefined,
    storageIssue:error instanceof WalletStorageError?error.issue:undefined,
    recoveryIssue:error instanceof RecoveryFailure?error.issue:undefined,
    error:walletErrorMessage(error)??"Arket could not complete this request.",
  };
}

type BitcoinExitCommand=Extract<WalletCommand,{method:"bitcoinRecovery"|"bitcoinDispute"}>;
function recoveryRead(command:BitcoinExitCommand){
  return command.method==="bitcoinRecovery"&&(command.action==="review"||command.action==="quote");
}

export function commandAdmission(options:{
  withdrawal:()=>Promise<unknown>|undefined;
  exitFinished?:(method:BitcoinExitCommand["method"])=>void;
  sdkBusy:()=>boolean;
  deferTrade:(trade:Trade)=>never;
}){
  // Disputes share the exit slot but still need ordinary SDK work such as
  // escrow exit collection. Only Bitcoin recovery blocks that work.
  let activeExit:{method:BitcoinExitCommand["method"];controller:AbortController}|undefined;
  const ordinaryBitcoinBusy=()=>activeExit?.method==="bitcoinRecovery";
  // A pause bypasses the financial queue. It also cancels any earlier
  // recovery command that is still waiting for its turn in that queue.
  let exitGeneration=0;
  function guardQueuedExit(command:WalletCommand){
    if(command.method!=="bitcoinRecovery"||recoveryRead(command))return;
    const generation=exitGeneration;
    return ()=>{
      if(generation!==exitGeneration)throw new Error("Bitcoin recovery was paused before it started.");
    };
  }
  async function runBitcoinExit(command:BitcoinExitCommand,
    work:(abort:AbortController,detach:(execution:Promise<void>)=>void)=>Promise<WalletReply>){
    if(activeExit)throw new FinancialBusy("Bitcoin exit is already running. Pause it before starting another.");
    const exit={method:command.method,controller:new AbortController()};
    // Claim before opening the SDK or reading pending inputs. A recovery
    // review or fee quote checks for contention without claiming the slot.
    if(!recoveryRead(command))activeExit=exit;
    const finish=()=>{
      if(activeExit!==exit)return;
      activeExit=undefined;
      options.exitFinished?.(exit.method);
    };
    let detached=false;
    try{
      return await work(exit.controller,execution=>{
        detached=true;
        void execution.then(finish,finish);
      });
    }finally{if(!detached)finish();}
  }
  // Pause keeps ownership until work settles. Lock ends the session at
  // once, so its late cleanup must never release the next wallet's exit.
  function cancelBitcoinExit(reason:"pause"|"lock"){
    exitGeneration++;
    const current=activeExit;
    if(reason==="lock")activeExit=undefined;
    current?.controller.abort();
  }
  const withdrawalError=()=>new Error("Financial withdrawal is running. Continue its exact saved operation before another effect.");
  const bitcoinError=()=>new Error("Bitcoin recovery is active. Pause it before another wallet effect or handover.");
  const sdkError=()=>new FinancialPending("A wallet operation is finishing. No new payment has started; retry once it completes.");
  const busy=()=>ordinaryBitcoinBusy()||!!options.withdrawal()||options.sdkBusy();
  function requireFunding(){
    if(options.withdrawal())throw withdrawalError();
    if(ordinaryBitcoinBusy())throw bitcoinError();
    if(options.sdkBusy())throw sdkError();
  }
  function admit(command:WalletCommand):void|Promise<void>{
    const contention=commandContention(command);
    const sync=contention.deferTradeSync&&command.method==="tradeAction"?command.trade:undefined;
    if(sync&&(ordinaryBitcoinBusy()||options.withdrawal()))options.deferTrade(sync);
    const withdrawal=options.withdrawal();
    const check=()=>{
      if(ordinaryBitcoinBusy()&&contention.bitcoinExit==="refuse")throw bitcoinError();
      if(options.sdkBusy()){
        if(sync)options.deferTrade(sync);
        if(contention.sdk==="tradeFunding")requireFunding();
        if(contention.sdk==="refuse")throw sdkError();
      }
    };
    if(withdrawal){
      if(contention.withdrawal==="wait")return withdrawal.then(check);
      if(contention.withdrawal==="refuse")throw withdrawalError();
    }
    check();
  }
  let tail=Promise.resolve(),foreground=0,handoverBlocks=0;
  function enqueue(work:()=>Promise<void>,settled?:()=>void,interruptible=false){
    const queued=performance.now();
    if(!interruptible)handoverBlocks++;
    if(settled)foreground++;
    const run=tail.then(async()=>{
      try{
        if(settled)timings.workerQueueMs+=performance.now()-queued;
        await work();
      }finally{
        if(!interruptible)handoverBlocks--;
        if(settled){foreground--;settled();}
      }
    });
    tail=run.catch(()=>{}); // A handler failure cannot strand the lane.
    return run;
  }
  function runSessionGuard(
    id:string,
    reply:(message:{id:string;result?:WalletReply;error?:string})=>void,
    capture:()=>(()=>void)|undefined,
    work:(guard:()=>void)=>Promise<WalletReply>,
    formatError:(error:unknown)=>string,
    lockedMessage="Unlock your wallet first.",
  ){
    const guard=capture();
    if(!guard){reply({id,error:lockedMessage});return;}
    void (async()=>{
      guard();
      const result=await work(guard);
      guard();
      reply({id,result});
    })().catch(error=>reply({id,error:formatError(error)}));
  }
  return {
    admit,
    requireFunding,
    enqueue,
    runSessionGuard,
    runBitcoinExit,
    guardQueuedExit,
    stopBitcoinExit:()=>cancelBitcoinExit("pause"),
    discardBitcoinExit:()=>cancelBitcoinExit("lock"),
    ordinaryBitcoinBusy,
    busy,
    handoverBusy:()=>handoverBlocks>0||!!activeExit,
    foregroundBusy:()=>foreground>0||!!options.withdrawal(),
    get foreground(){return foreground;},
  };
}
