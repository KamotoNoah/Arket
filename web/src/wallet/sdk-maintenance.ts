import {ownedContractHandler,ownedContractKey,ownedContractTypes} from "./owned-contract";
import {collectIntents,collectContracts,iteratePages,Estimator,isVirtualCoin} from "@arkade-os/sdk";
import {getSwapLockedOutpoints,type AssetSwapRepository} from "@arkade-os/swap";
import {
  ArkAddress, classifyBoardingExpiry, Transaction, VtxoManager, contractSigner, identityDescriptor, Intent,
  type ArkProvider, type ArkIntent, type BatchFinalizationEvent, type IntentRepository, type Wallet, VtxoScript, Ramps, type SettleParams,
} from "@arkade-os/sdk";
import {hex,sats,fromBase64} from "../protocol";
import {RenewalPaused,FinancialPending,type WalletCommand,type WalletState} from "./types";
import {reservedInputs} from "./input-exclusions";
import type {FinancialOperation} from "./financial";
import {assertSettlementIntent,settlementBinding,intentBinding,type ObservedIntent,type WithdrawalPlan} from "./withdrawal";
import {sameRecoveryValue} from "./recovery-store";

export type ConversionReview={id:string;address:string;gross:string;fee:string;net:string;expiresAt?:number;
  inputs:{outpoint:string;value:string}[]};
type ConversionPlan={params:SettleParams;binding:string;review:ConversionReview&{expiresAt:number}};
class NoEligibleDeposits extends Error {}
type TradeIntent=ArkIntent&{tradePreparation?:string};
type DurableIntents=IntentRepository&{closeUnsubmitted:(prepared:ArkIntent)=>Promise<void>};

// Explicit commands join the existing maintenance owner; startup and SDK
// events still use the native methods, not these user-command checks.
export async function maintenanceCommand(
  command:Extract<WalletCommand,{method:"renew"|"conversion"}>,
  connect:()=>Promise<Pick<ReturnType<typeof sdkMaintenance>,"renew"|"conversion">>,
  read:()=>Pick<WalletState,"marketRecoveryRequired"|"ordinaryCheckNeeded"|"renewal">,
  bitcoinBusy:()=>boolean,
  publish:(renewal:WalletState["renewal"])=>void,
){
  if(command.method==="renew"&&read().marketRecoveryRequired)
    throw new FinancialPending("Restore this account's saved reservations before renewal. Known available funds remain visible.");
  const active=await connect();
  if(command.method==="conversion"){
    const state=read();
    if(command.action==="send"&&(state.marketRecoveryRequired||state.ordinaryCheckNeeded||bitcoinBusy()))
      throw new FinancialPending("Finish restoring reservations or the current wallet operation before approving this conversion.");
    return active.conversion(command.action,command.id);
  }
  const previous=read().renewal;
  try{
    const result=await active.renew();
    if(typeof result==="object"&&read().renewal===previous&&previous?.phase!=="running"&&previous?.reason!=="outcome")
      publish({phase:"ready",stage:result.stage});
  }catch(error){
    const current=read().renewal;
    // Preserve the SDK owner's more specific paused result.
    if(current===previous||current?.phase!=="paused")throw error;
  }
  read(); // Reject success from a replaced session even without a view change.
}

async function previewBoardingSettlement(wallet:Wallet,fees:Parameters<Ramps["onboard"]>[0],
  inputs:Parameters<Ramps["onboard"]>[1]):Promise<SettleParams>{
  let params:SettleParams|undefined;
  // Stop the SDK's fee and settlement planner before intent signing.
  const preview=new Proxy(wallet,{get(target,name){
    if(name==="settle")return async(plan:SettleParams)=>{
      if(params)throw new Error("Financial conversion preview repeated settlement.");
      params=structuredClone(plan);
      return "";
    };
    const value=Reflect.get(target,name,target);
    return typeof value==="function"?value.bind(target):value;
  }});
  await new Ramps(preview).onboard(fees,inputs);
  if(!params)throw new Error("Financial Bitcoin conversion needs an exact SDK batch.");
  return params;
}

export function retainBatchFinalization(repository:Pick<IntentRepository,"saveBatchRegistration">,saved:ArkIntent,
  forfeits:string[],commitmentPSBT?:string){
  if(saved.partialForfeits.length&&!sameRecoveryValue(saved.partialForfeits,forfeits))
    throw new Error("The saved SDK forfeits differ from this exact round.");
  const commitment=commitmentPSBT?Transaction.fromPSBT(fromBase64(commitmentPSBT)).id:undefined;
  if(commitment&&saved.commitmentTransactionId&&commitment!==saved.commitmentTransactionId)
    throw new Error("The saved SDK commitment differs from this exact round.");
  return repository.saveBatchRegistration({...saved,partialForfeits:forfeits,
    ...(commitment?{commitmentTransactionId:commitment}:{})});
}

// The pinned SDK swallows saveBatchRegistration failures before registration and writes
// "cancelled" after a lost delete reply. Keep its repository/lifecycle, but
// make the public provider require the durable exact SDK row before disclosure.
// Never turn an inconclusive SDK terminal label into permission to reuse inputs.
export function durableSdkIntents(repository:IntentRepository,changed:(id:string,state:ArkIntent["state"])=>void=()=>{}):DurableIntents {
  return new Proxy(repository,{get(target,name){
    if(name==="closeUnsubmitted")return async(prepared:ArkIntent)=>{
      const [saved]=await collectIntents(target,{proofTxIds:[prepared.proofTxId]});
      if(!saved||!["waiting_to_submit","waiting_for_batch"].includes(saved.state)||saved.registrationId||saved.batchId||saved.commitmentTransactionId||saved.partialForfeits.length||
        !sameRecoveryValue({...saved,state:undefined,updatedAt:undefined},{...prepared,state:undefined,updatedAt:undefined}))
        throw new FinancialPending("The saved intent changed before local cancellation. Its exact inputs remain reserved.");
      // Called only by the live registration invocation before provider entry.
      // SDK/local cancellation labels alone never pass the normal save guard.
      try{await target.saveBatchRegistration({...saved,state:"cancelled",cancellationReason:"Not submitted: stopped before provider transport",unsubmitted:intentBinding(saved)} as ObservedIntent);changed(saved.proofTxId,"cancelled");}
      catch(error){throw Object.assign(new FinancialPending("Local cancellation could not be saved; keep this exact intent and its input reservations.",{cause:error}),{unsubmitted:true});}
    };
    if(name==="saveBatchRegistration")return async(intent:ArkIntent)=>{
      const [previous]=await collectIntents(target, {proofTxIds:[intent.proofTxId]});
      if(previous){
        if(previous.registerProof!==intent.registerProof||previous.registerProofMessage!==intent.registerProofMessage||
          previous.deleteProof!==intent.deleteProof)throw new Error("The SDK intent changed its exact signed authorization.");
        const attempted=previous.state!=="waiting_to_submit";
        if(attempted&&intent.state!==previous.state&&(intent.state==="waiting_to_submit"||intent.state==="cancelled"||intent.state==="batch_failed"))return;
      }
      const scope=(previous as TradeIntent|undefined)?.tradePreparation;
      await target.saveBatchRegistration(scope?{...intent,tradePreparation:scope} as TradeIntent:intent);
      changed(intent.proofTxId,intent.state);
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }}) as DurableIntents;
}

export function sdkMaintenance(wallet:Wallet,provider:ArkProvider,repository:DurableIntents,options:{
  current:()=>boolean;allowed:(reviewedWithdrawal?:boolean)=>boolean;receiving:()=>boolean;
  watchingDeposit?:()=>boolean;
  operations:()=>Iterable<FinancialOperation>;retainedInputs?:()=>Iterable<import("@arkade-os/sdk").Outpoint>;swaps?:AssetSwapRepository;
  changed:(state:{phase:"running"|"ready"|"paused";stage:string;reason?:"provider"|"fee"|"recovery"|"outcome"})=>void;
  refresh:()=>Promise<unknown>;
  settled?:()=>void;
  boardingChanged?:(value:Omit<NonNullable<WalletState["receiving"]>,"address">)=>void;
  conversionChanged?:(value:NonNullable<WalletState["conversion"]>)=>void;
  chainTip:Wallet["onchainProvider"]["getChainTip"];
  exclusive:<T>(action:()=>Promise<T>)=>Promise<T>;
}){
  const lifetime=new AbortController();
  let manager:VtxoManager|undefined,work:Promise<string>|undefined,attemptID:string|undefined,boarding=false,round:AbortController|undefined;
  let tradePreparation:{scope:string;params:SettleParams}|undefined;
  let approvedWithdrawal:WithdrawalPlan|undefined;
  let withdrawalFinalization:BatchFinalizationEvent|undefined;
  let approvedConversion:ConversionPlan|undefined,conversionReview:ConversionPlan|undefined,reviewVersion=0;
  let conversionSelection=0;
  let registrationEntered=false;
  let boardingRefresh:Promise<unknown>|undefined;
  // Only the selected presentation and its input scope; SDK records/exclusions
  // remain authoritative. Never use this view to select or authorize funds.
  let conversionView:{value:NonNullable<WalletState["conversion"]>;inputs:Set<string>}|undefined;
  function publishConversion(value:NonNullable<WalletState["conversion"]>,inputs:Iterable<string>=value.review?.inputs.map(input=>input.outpoint)??[]){
    // Read-only SDK summaries keep earlier receipts reachable when selection
    // changes. Eligibility and reservations always come from the repository.
    value={...value,pending:value.pending??conversionView?.value.pending};
    reviewVersion++;conversionView={value,inputs:new Set(inputs)};options.conversionChanged?.(value);
  }
  const guard=()=>{lifetime.signal.throwIfAborted();if(!options.current())throw new Error("Wallet session changed.");};
  async function dispatchGuard(){
    guard();round?.signal.throwIfAborted();
    if((boarding||approvedConversion)&&!options.receiving())throw new RenewalPaused("provider","Bitcoin conversion is paused.");
    if(approvedConversion&&(conversionReview!==approvedConversion||Date.now()>approvedConversion.review.expiresAt))
      throw new RenewalPaused("fee","The Bitcoin conversion review expired or was closed. Review the current terms again.");
    if(!options.allowed(!!approvedWithdrawal))throw new Error("Wallet maintenance waits for the current financial action or saved reservations.");
  }
  async function transmit<T>(action:()=>Promise<T>):Promise<T>{
    guard();round?.signal.throwIfAborted();
    const currentRound=round;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{
      const result=await Promise.race([action(),new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{currentRound?.abort();reject(new FinancialPending("The SDK request has no confirmed outcome. Its exact inputs remain reserved."));},20000);
      })]);
      guard();currentRound?.signal.throwIfAborted();return result;
    }finally{clearTimeout(timer);}
  }
  const native=new Proxy(provider,{get(target,name){
    if(name==="registerIntent")return async(intent:Parameters<ArkProvider["registerIntent"]>[0])=>{
      await dispatchGuard();
      const id=Transaction.fromPSBT(fromBase64(intent.proof)).id;
      const [saved]=await collectIntents(repository, {proofTxIds:[id]});guard();
      if(!saved||saved.state!=="waiting_to_submit"||saved.registerProof!==intent.proof||saved.registerProofMessage!==Intent.encodeMessage(intent.message))
        throw new Error("The SDK could not durably prepare this exact intent. No replacement was registered.");
      if(tradePreparation)assertSettlementIntent(intent,tradePreparation,[]);
      if(approvedWithdrawal)assertSettlementIntent(intent,approvedWithdrawal);
      if(approvedConversion)assertSettlementIntent(intent,approvedConversion,[]);
      const blocked=new Set([...reservedInputs(options.operations(),undefined,options.retainedInputs?.()),...options.swaps?await getSwapLockedOutpoints(options.swaps):[]].map(p=>`${p.txid}:${p.vout}`));
      if(saved.proofInputs.some(p=>blocked.has(`${p.txid}:${p.vout}`)))throw new Error("These inputs are reserved by another saved operation.");
      // Persist the conservative attempted state before the first transmission.
      // A crash/lost reply stays excluded; no fresh signing session retries it.
      const prepared={...saved,state:"waiting_for_batch" as const,...(tradePreparation?{tradePreparation:tradePreparation.scope}:{})};
      attemptID=id;
      try{
        await repository.saveBatchRegistration(prepared);
        await dispatchGuard();
        const retained=reservedInputs(options.operations(),undefined,options.retainedInputs?.());
        if(saved.proofInputs.some(p=>retained.some(point=>point.txid===p.txid&&point.vout===p.vout)))
          throw new FinancialPending("These inputs are reserved by another saved operation.");
        if(approvedConversion)publishConversion({phase:"running",id,review:approvedConversion.review,stage:"Conversion is in progress. Waiting for the Ark provider."});
        return await transmit(async()=>{
          registrationEntered=true;
          return target.registerIntent(intent);
        });
      }catch(error){
        if(!registrationEntered){
          // A restored marker can never supply this proof: this exact live call
          // has not entered provider transport. Commit cleanup before releasing it.
          await repository.closeUnsubmitted(prepared);
          attemptID=undefined;
        }
        throw error;
      }
    };
    if(name==="deleteIntent")return async()=>{
      throw new Error("An uncertain SDK intent needs provider completion/cancellation evidence; local cleanup cannot release it.");
    };
    if(name==="submitSignedForfeitTxs")return async(...args:Parameters<ArkProvider["submitSignedForfeitTxs"]>)=>{
      guard();
      const [saved]=await collectIntents(repository, {proofTxIds:[attemptID??""]});guard();
      if(!saved)throw new Error("The SDK signing plan is not durable. No new signatures were sent.");
      // VTXO-only withdrawals submit forfeits without a signed commitment.
      // The SDK has just validated this round's finalization before signing.
      // Retain its transaction ID in the same write as the exact forfeits.
      if(approvedWithdrawal&&(!withdrawalFinalization||withdrawalFinalization.id!==saved.batchId))
        throw new Error("The withdrawal finalization differs from its saved SDK batch.");
      await retainBatchFinalization(repository,saved,args[0],args[1]??withdrawalFinalization?.commitmentTx);guard();
      return transmit(()=>target.submitSignedForfeitTxs(...args));
    };
    if(["confirmRegistration","submitTreeNonces","submitTreeSignatures"].includes(String(name)))
      return async(...args:unknown[])=>{
        guard();
        const [saved]=await collectIntents(repository, {proofTxIds:[attemptID??""]});guard();
        if(!saved||(name==="confirmRegistration"?saved.registrationId!==args[0]:saved.batchId!==args[0]))
          throw new Error("The SDK round could not be retained before its next effect.");
        return transmit(()=>(Reflect.get(target,name,target) as (...args:unknown[])=>Promise<unknown>).apply(target,args));
      };
    if(name==="getEventStream")return (signal:AbortSignal,topics?:string[])=>target.getEventStream(AbortSignal.any([signal,lifetime.signal,...(round?[round.signal]:[])]),topics??[]);
    if(name==="settle")return async(params:Parameters<Wallet["settle"]>[0],callback?:Parameters<Wallet["settle"]>[1])=>{
      try{return await transmit(()=>Reflect.get(target,"settle",target).apply(target,[params,callback]));}
      catch(error){
        // Batch failure persistence runs inside settle's own error path. Give
        // it a bounded window before the guarded maintenance round ends.
        await new Promise(resolve=>setTimeout(resolve,50)).catch(()=>{});
        throw error;
      }
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }});
  let tip:Awaited<ReturnType<typeof options.chainTip>>|undefined,tipAt=0,tipRead:Promise<NonNullable<typeof tip>>|undefined;
  function chainTip(){
    guard();
    if(tip&&Date.now()-tipAt<30000)return Promise.resolve(tip);
    return tipRead??=(async()=>{
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{
        const value=await Promise.race([options.chainTip(),new Promise<never>((_,reject)=>{
          timer=setTimeout(()=>reject(new Error("Renewal chain tip unavailable.")),10000);
        })]);
        guard();
        if(!Number.isSafeInteger(value.height)||value.height<1||!Number.isSafeInteger(value.time)||value.time<=0)
          throw new Error("Renewal chain tip is invalid.");
        tip=value;tipAt=Date.now();return value;
      }finally{clearTimeout(timer);tipRead=undefined;}
    })();
  }
  const settle=wallet.settle.bind(wallet);
  function boardingExpiry(inputs:Awaited<ReturnType<Wallet["getBoardingUtxos"]>>){
    const provider=wallet.onchainProvider;
    return classifyBoardingExpiry(inputs,chainTip,provider.getMedianTimePast?.bind(provider));
  }
  async function prepareConversion():Promise<ConversionPlan>{
    guard();
    if(!options.receiving())throw new Error("Financial Bitcoin conversion is paused. Resume it before reviewing a batch.");
    const inputs=await wallet.getBoardingUtxos();guard();
    const {expired,unknown}=await boardingExpiry(inputs);
    guard();
    const blocked=new Set([...(await repository.getLockedVtxoOutpoints()),...expired,...unknown].map(p=>`${p.txid}:${p.vout}`));guard();
    const eligible=inputs.filter(coin=>coin.status.confirmed&&!blocked.has(`${coin.txid}:${coin.vout}`));
    if(!eligible.length)throw new NoEligibleDeposits("Financial no confirmed, unreserved Bitcoin deposits are available to convert. Pending or expired deposits remain separate.");
    const info=await provider.getInfo();guard();
    if(info.network!==wallet.network.name||info.signerPubkey.slice(-64)!==hex(wallet.operatorPubkey))
      throw new Error("Financial Bitcoin conversion provider does not match this wallet.");
    const plan=await previewBoardingSettlement(wallet,info.fees,eligible);guard();
    if(!plan.inputs.length||plan.outputs.length!==1||new Set(plan.inputs.map(c=>`${c.txid}:${c.vout}`)).size!==plan.inputs.length)
      throw new Error("Financial Bitcoin conversion needs one exact SDK batch.");
    const output=plan.outputs[0];ArkAddress.decode(output.address);
    const gross=plan.inputs.reduce((sum,coin)=>{
      if(!Number.isSafeInteger(coin.value)||coin.value<=0)throw new Error("Financial Bitcoin conversion has an invalid input amount.");
      return sum+BigInt(coin.value);
    },0n),fee=gross-output.amount;
    if(fee<0n||output.amount<info.dust)throw new Error("Financial Bitcoin conversion cannot provide the provider's minimum Ark amount after fees.");
    return {params:plan,binding:settlementBinding(plan),review:{id:crypto.randomUUID(),address:output.address,gross:String(gross),fee:String(fee),net:String(output.amount),
      expiresAt:Date.now()+30000,inputs:plan.inputs.map(coin=>({outpoint:`${coin.txid}:${coin.vout}`,value:String(coin.value)}))}};
  }
  function showReview(plan:ConversionPlan,stage="Review this Bitcoin conversion before approving its fee"){
    conversionReview=plan;publishConversion({phase:"review",review:plan.review,stage});
  }
  function maintain(params:Parameters<Wallet["settle"]>[0],callback?:Parameters<Wallet["settle"]>[1],withdrawal?:WithdrawalPlan,conversion?:ConversionPlan,hooks?:Parameters<Wallet["settle"]>[2],scope?:string):Promise<string>{
    if(work)return Promise.reject(new Error("Wallet maintenance is already running."));
    reviewVersion++;
    let completedBoarding=false;
    const running=options.exclusive(async()=>{
      approvedWithdrawal=withdrawal;
      approvedConversion=conversion;
      if(conversion){
        const fresh=await prepareConversion();guard();
        if(conversionReview!==conversion)throw new Error("Financial Bitcoin conversion review was closed.");
        if(Date.now()>conversion.review.expiresAt||fresh.binding!==conversion.binding){showReview(fresh,"Inputs, fees or review validity changed. Review this new batch before approving.");return "";}
        params=conversion.params;
      }
      await dispatchGuard();
      // The SDK can fall back to device time; effects cannot.
      const tipCheck=chainTip().catch(error=>{
        guard();
        if(scope)throw new RenewalPaused("provider","Couldn’t check the Bitcoin chain for this renewal.");
        throw error;
      });
      const [,renewalInfo]=await Promise.all([tipCheck,scope?provider.getInfo().catch(()=>{throw new RenewalPaused("provider","The provider could not quote this renewal.");}):undefined]);
      guard();
      if(!params?.inputs?.length||!params.outputs?.length)throw new Error("SDK maintenance needs exact selected inputs and a wallet destination.");
      if(withdrawal&&settlementBinding(params)!==withdrawal.binding)throw new Error("Financial withdrawal changes its exact approved inputs or outputs.");
      const locked=new Set((await repository.getLockedVtxoOutpoints()).map(p=>`${p.txid}:${p.vout}`));
      const contracts=await collectContracts(wallet.contractRepository, {type:[...ownedContractTypes,"boarding"]});
      const byScript=new Map(contracts.map(contract=>[contract.script,contract]));
      let inputValue=0n,outputValue=0n,boardingValue=0n;
      const boardingInputs:typeof params.inputs=[];
      for(const coin of params.inputs){
        const script=typeof coin!=="string"?hex(VtxoScript.decode(coin.tapTree).pkScript):"";
        const contract=byScript.get(script);
        if(typeof coin==="string"||("assets" in coin&&Array.isArray(coin.assets)&&coin.assets.length)||locked.has(`${coin.txid}:${coin.vout}`)||!contract)
          throw new Error("SDK maintenance cannot use escrow, swap or reserved inputs.");
        if(contract.type==="boarding"){
          boarding=true;boardingValue+=BigInt(coin.value);boardingInputs.push(coin);
        }
        inputValue+=BigInt(coin.value);
      }
      for(const [index,output] of params.outputs.entries()){
        outputValue+=output.amount;
        if(withdrawal&&index===0){
          if(output.address!==withdrawal.review.address||output.amount!==BigInt(withdrawal.review.amount))
            throw new Error("Financial withdrawal changes its exact Bitcoin recipient or amount.");
          continue;
        }
        const address=ArkAddress.decode(output.address),script=hex(address.pkScript);
        const contract=byScript.get(script);
        if(!contract||!ownedContractHandler(contract.type,contract.params))
          throw new Error("Automatic maintenance must return funds to this wallet.");
        // SDK index zero has no rotated descriptor metadata. Its baseline
        // descriptor is valid only when it proves this exact contract key.
        const descriptor=typeof contract.metadata?.signingDescriptor==="string"
          ?contract.metadata.signingDescriptor:await identityDescriptor(wallet.identity);
        const signer=await contractSigner(wallet,descriptor);
        if(hex(await signer.xOnlyPublicKey())!==ownedContractKey(contract.type,contract.params))
          throw new Error("The maintenance destination descriptor does not own its output.");
      }
      if(withdrawal){
        if(boarding||inputValue-outputValue!==BigInt(withdrawal.review.fee))throw new Error("Financial withdrawal changes its approved fee or ordinary inputs.");
        approvedWithdrawal=withdrawal;
      }else if(conversion){
        if(!boarding||boardingValue!==inputValue||settlementBinding(params)!==conversion.binding||inputValue-outputValue!==BigInt(conversion.review.fee))
          throw new Error("Financial Bitcoin conversion changes its approved inputs, destination or fee.");
      }else if(outputValue!==inputValue){
        if(boarding&&!conversionReview&&(!conversionView?.value.id||conversionView.value.phase==="completed"))publishConversion({phase:"needs_review",stage:"Review the conversion fee before these Bitcoin deposits become available in Ark"},boardingInputs.map(coin=>`${coin.txid}:${coin.vout}`));
        throw new RenewalPaused("fee","This maintenance would deduct a fee. Automatic maintenance permits zero fees; nothing was submitted.");
      }
      if(scope){
        const info=renewalInfo!;
        const fees=info.fees?.intentFee;
        if(!fees || !params.inputs.every(isVirtualCoin))
          throw new RenewalPaused("provider","The provider could not quote this renewal.");
        // A full-value self-renewal must fit one valid output. If it cannot,
        // funding rechecks the original coins and their remaining coverage.
        if(outputValue<info.dust||info.vtxoMaxAmount>=0n&&outputValue>info.vtxoMaxAmount)return "";
        const estimator=new Estimator(fees);
        const inputs=params.inputs.map(coin=>({amount:BigInt(coin.value),type:coin.isSwept?"recoverable" as const:"vtxo" as const,
          weight:0,birth:coin.createdAt,expiry:coin.expiresAt}));
        const outputs=params.outputs.map(output=>({amount:output.amount,script:hex(ArkAddress.decode(output.address).pkScript)}));
        if(estimator.evaluate(inputs,[],outputs,[]).satoshis!==0)
          throw new RenewalPaused("fee","This renewal requires a fee.");
        tradePreparation={scope,params};
      }
      await dispatchGuard();
      if(!withdrawal)options.changed({phase:"running",stage:boarding?"Converting received Bitcoin into Ark":"Renewing your wallet funds"});
      if(boarding)options.boardingChanged?.({pendingSats:String(boardingValue),stage:"Converting Bitcoin into Ark"});
      round=new AbortController();
      const activeRound=round;
      const id=await settle(params,withdrawal?event=>{
        if(event.type==="batch_finalization"&&round===activeRound)withdrawalFinalization=event;
        return callback?.(event);
      }:callback,hooks);
      guard();
      completedBoarding=boarding;
      if(!withdrawal)options.changed({phase:"ready",stage:boarding?"Bitcoin conversion completed":"Renewal completed"});
      const consumed=new Set(params.inputs.map(coin=>`${coin.txid}:${coin.vout}`));
      if(conversionReview?.params.inputs.some(coin=>consumed.has(`${coin.txid}:${coin.vout}`)))conversionReview=undefined;
      if(boarding&&(!conversionView||[...conversionView.inputs].some(point=>consumed.has(point)))&&
        !(conversionView?.value.phase==="paused"&&conversionView.value.id&&conversionView.value.id!==attemptID)){
        publishConversion({phase:"completed",id:attemptID,review:conversion?.review??{
          id:attemptID!,address:params.outputs[0].address,gross:String(boardingValue),fee:"0",net:String(boardingValue),
          inputs:boardingInputs.map(coin=>({outpoint:`${coin.txid}:${coin.vout}`,value:String(coin.value)}))},
          stage:"Bitcoin conversion completed. Waiting for the updated wallet balance."});
      }
      return withdrawal||conversion?attemptID!:id;
    }).catch(error=>{
      const unsubmitted=!!attemptID&&!registrationEntered&&error instanceof FinancialPending&&"unsubmitted" in error&&error.unsubmitted===true;
      if(conversion&&!lifetime.signal.aborted&&options.current())publishConversion({phase:"paused",id:attemptID,review:conversion.review,
        ...(unsubmitted?{unsubmitted:true as const}:{}),
        stage:attemptID?unsubmitted?"No conversion was sent, but Arket could not save its cancellation. Keep this browser's records. These deposits stay reserved.":"The provider has not confirmed this conversion. Its deposits stay reserved. Do not start a replacement.":"The conversion did not start. Review the deposits and fee before trying again.",
        ...(!attemptID&&error instanceof RenewalPaused?{error:error.message}:{})});
      if(!withdrawal&&!lifetime.signal.aborted&&options.current())options.changed({phase:"paused",reason:attemptID?unsubmitted?"recovery":"outcome":error instanceof RenewalPaused?error.reason:"provider",
        stage:attemptID?unsubmitted?"Arket could not save the cancellation. The saved transaction and its reserved funds are kept.":`${boarding?"Bitcoin conversion":"Renewal"} paused. Waiting for provider confirmation. Its funds stay reserved. Other available funds can still be spent.`:
          error instanceof RenewalPaused?error.message:"Maintenance could not start. Your funds are unchanged; retry when the provider is available."});
      if(scope&&attemptID&&!(error instanceof FinancialPending))
        throw new FinancialPending("Waiting for wallet confirmation.",{cause:error});
      if((withdrawal||conversion)&&attemptID)throw Object.assign(new FinancialPending("This transaction is saved. Its funds stay reserved until the provider confirms whether it completed or was cancelled.",{cause:error}),{operationID:attemptID});
      throw error;
    }).finally(()=>{if(work===running){
      round?.abort();round=undefined;withdrawalFinalization=undefined;work=undefined;attemptID=undefined;registrationEntered=false;boarding=false;approvedWithdrawal=undefined;approvedConversion=undefined;tradePreparation=undefined;
      if(conversionReview===conversion)conversionReview=undefined;
      options.settled?.();
      // Balance/history are display observations. They neither hold financial
      // contention nor turn the SDK's durable outcome into provider uncertainty.
      void Promise.resolve().then(()=>{if(!lifetime.signal.aborted&&options.current())return options.refresh();}).catch(()=>{});
      // Reuse the receiving view once after completion. A completed batch proves
      // only its own inputs spent, not that every deposit has disappeared.
      if(completedBoarding)boardingRefresh=Promise.resolve().then(()=>view.getSelectableBoardingUtxos()).catch(()=>{});
    }});
    work=running;return running;
  }
  // One SDK manager, one underlying wallet and its transaction lock. The view
  // supplies Arket's ordinary-input domain; SDK selection/fees/rounds/retry remain
  // upstream. recoverVtxos otherwise uses raw getVtxos, including trade contracts.
  const onchain=new Proxy(wallet.onchainProvider,{get(target,name){
    if(name==="getChainTip")return chainTip;
    const value=Reflect.get(target,name,target);
    return typeof value==="function"?value.bind(target):value;
  }});
  const view=new Proxy(wallet,{get(target,name){
    if(name==="settle")return (...[params,callback,hooks]:Parameters<Wallet["settle"]>)=>maintain(params,callback,undefined,undefined,hooks);
    if(name==="onchainProvider")return onchain;
    if(name==="arkProvider")return native;
    // Keep the SDK's selection, including its in-flight input holds, while
    // routing its one boarding read through this view's pause/progress boundary.
    // This manager handles current-signer conversion. Explicit recovery owns historical Bitcoin addresses.
    if(name==="getSelectableBoardingUtxoGroups")return undefined;
    if(name==="getSelectableBoardingUtxos")return async()=>{
      const inputs=await target.getSelectableBoardingUtxos.call(view);
      // This SDK getter excludes live holds only, unlike its Ark selection.
      // Apply the same persisted/shared exclusions before it constructs a batch.
      const locked=new Set((await repository.getLockedVtxoOutpoints()).map(point=>`${point.txid}:${point.vout}`));guard();
      const eligible=inputs.filter(coin=>!locked.has(`${coin.txid}:${coin.vout}`));
      if(inputs.length&&!eligible.length&&!work)options.boardingChanged?.({pendingSats:inputs.reduce((sum,coin)=>sum+BigInt(coin.value),0n).toString(),stage:"Bitcoin deposits are reserved by saved work"});
      return eligible;
    };
    if(name==="getBoardingUtxos")return async()=>{
      guard();
      if(!options.receiving())return [];
      try{
        const inputs=await target.getBoardingUtxos();guard();
        if(!options.receiving())return [];
        // The public SDK emits contract changes, not boarding snapshots. Forward
        // its existing read; classification also uses its public manager API.
        const {expired,unknown}=await boardingExpiry(inputs);
        guard();if(!options.receiving())return [];
        const eligible=inputs.some(coin=>coin.status.confirmed&&!expired.includes(coin)&&!unknown.includes(coin));
        options.boardingChanged?.({pendingSats:inputs.reduce((sum,coin)=>sum+BigInt(coin.value),0n).toString(),
          deposits:inputs.map(coin=>({outpoint:`${coin.txid}:${coin.vout}`,value:Number(coin.value),confirmed:coin.status.confirmed})),
          stage:!inputs.length?conversionView?.value.phase==="completed"?"Bitcoin conversion completed":"Waiting for Bitcoin":
            conversionView?.value.phase==="paused"&&conversionView.value.id&&inputs.every(coin=>conversionView!.inputs.has(`${coin.txid}:${coin.vout}`))?"Bitcoin conversion is waiting for provider confirmation":eligible?"Waiting for automatic conversion":
            unknown.length?"Waiting for Bitcoin maturity information":inputs.some(coin=>coin.status.confirmed)?"Bitcoin deposit needs recovery":"Waiting for Bitcoin confirmation"});
        return inputs;
      }catch(error){
        if(!lifetime.signal.aborted&&options.current()&&options.receiving())options.boardingChanged?.({pendingSats:"0",stage:"Bitcoin receiving is unavailable",
          error:"The Bitcoin provider could not check incoming funds. The SDK will retry; saved work is unchanged."});
        throw error;
      }
    };
    if(name==="getVtxos")return async(...args:Parameters<Wallet["getVtxos"]>)=>{
      const contracts=await collectContracts(target.contractRepository, {type:ownedContractTypes});
      const scripts=new Set(contracts.map(c=>c.script)),locked=new Set((await repository.getLockedVtxoOutpoints()).map(p=>`${p.txid}:${p.vout}`));
      return (await target.getVtxos(...args)).filter(c=>scripts.has(c.script)&&!locked.has(`${c.txid}:${c.vout}`));
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }});
  async function reviewConversion(selection:number){
    guard();
    const initialView=conversionView;
    if(work)await work.catch(()=>{});
    guard();
    if(selection!==conversionSelection)return;
    if(conversionView?.value.phase==="paused"&&conversionView.value.id&&!conversionView.value.pending)
      await inspectConversion(conversionView.value.id);
    // A maintenance round can change input reservations during the read. Rebuild
    // the preview after that round while this is still the user's selected view.
    while(selection===conversionSelection){
      guard();
      if(work){await work.catch(()=>{});continue;}
      const version=reviewVersion;
      let plan:ConversionPlan;
      try{
        plan=await prepareConversion();
      }catch(error){
        guard();
        if(selection!==conversionSelection)return;
        if(version!==reviewVersion||work)continue;
        // A conversion finished during this review. The fresh read confirms
        // there are no deposits left to quote, so keep the new receipt.
        if(error instanceof NoEligibleDeposits&&conversionView!==initialView&&conversionView?.value.phase==="completed")return;
        throw error;
      }
      guard();
      if(selection!==conversionSelection)return;
      if(version===reviewVersion&&!work){showReview(plan);return;}
    }
  }
  async function inspectConversion(id?:string){
    const selection=conversionSelection;
    // A background lookup can yield to maintenance. Keep an explicit selection
    // until we can read a stable snapshot or the user moves on.
    let intents,contracts;
    for(;;){
      guard();
      if(selection!==conversionSelection||conversionReview)return;
      if(work){
        if(!id)return;
        await work.catch(()=>{});
        continue;
      }
      const version=++reviewVersion;
      [intents,contracts]=await Promise.all([
        collectIntents(repository,{states:["waiting_to_submit","waiting_for_batch","batch_in_progress"]}),
        collectContracts(wallet.contractRepository,{type:[...ownedContractTypes,"boarding"]}),
      ]);
      guard();
      if(version===reviewVersion&&!work&&selection===conversionSelection)break;
      if(!id)return;
    }
    const views:NonNullable<WalletState["conversion"]>[]=[];
    for(const saved of intents){
      const proof=Transaction.fromPSBT(fromBase64(saved.registerProof));
      const message=JSON.parse(saved.registerProofMessage) as {onchain_output_indexes?:number[]};
      if(message.onchain_output_indexes?.length||proof.outputsLength!==1)continue;
      const inputs=Array.from({length:proof.inputsLength-1},(_,i)=>proof.getInput(i+1));
      if(!inputs.length||!inputs.every(input=>input.witnessUtxo&&contracts.some(contract=>contract.type==="boarding"&&contract.script===hex(input.witnessUtxo!.script))))continue;
      const output=proof.getOutput(0),destination=contracts.find(contract=>contract.type!=="boarding"&&output.script&&contract.script===hex(output.script));
      if(proof.id!==saved.proofTxId||!destination||output.amount===undefined)throw new FinancialPending("The saved Bitcoin conversion could not be authenticated. Its input reservations remain intact.");
      const gross=inputs.reduce((sum,input)=>sum+input.witnessUtxo!.amount,0n),fee=gross-output.amount;
      if(fee<0n)throw new FinancialPending("The saved Bitcoin conversion has invalid amounts. Its input reservations remain intact.");
      views.push({phase:"paused",id:saved.proofTxId,stage:"The conversion is paused until the provider confirms its result. Its deposits stay reserved.",
        review:{id:saved.proofTxId,address:destination.address,gross:String(gross),fee:String(fee),net:String(output.amount),
          inputs:inputs.map(input=>({outpoint:`${hex(input.txid!)}:${input.index}`,value:String(input.witnessUtxo!.amount)}))}});
    }
    const preferred=id??conversionView?.value.id;
    const selected=views.find(view=>view.id===preferred)??(id?undefined:views[0]);
    if(selected)publishConversion({...selected,pending:views.map(view=>({id:view.id!,gross:view.review!.gross}))});
    else if(id)throw new FinancialPending("Financial this saved conversion is not available in the pending view. Its records were not changed.");
  }
  // The SDK calls its own wallet's provider inside settle, rather than the
  // manager view's provider. Bind only batch calls at the connection boundary.
  return {provider:native,get started(){return !!manager;},get signal(){return round?.signal;},
    active:()=>!!work,interrupt(signal:AbortSignal|undefined){if(signal&&round?.signal===signal)round.abort();},
    withdraw:(plan:WithdrawalPlan)=>maintain(plan.params,undefined,plan),
    async conversion(action:"review"|"send"|"cancel"|"inspect",id?:string){
      guard();
      // Automatic inspection on unlock is observational. Explicit commands own selection.
      if(action!=="inspect"||id)conversionSelection++;
      if(action==="review")return reviewConversion(conversionSelection);
      if(action==="inspect")return inspectConversion(id);
      if(action==="cancel"){
        if(registrationEntered&&attemptID||!conversionReview&&conversionView?.value.phase==="paused"&&conversionView.value.id)throw new FinancialPending("This conversion was already submitted. Its exact saved attempt must be resolved; closing a review cannot cancel it.");
        reviewVersion++;
        if(!conversionReview)return;
        conversionReview=undefined;
        publishConversion({phase:"needs_review",stage:"Bitcoin conversion is waiting for your review"},conversionView?.inputs);return;
      }
      if(work)await work.catch(()=>{});
      guard();
      if(work)throw new FinancialPending("A wallet operation is already running. No second conversion was started.");
      const approved=conversionReview;
      if(!approved||approved.review.id!==id)throw new Error("Financial Bitcoin conversion needs its current exact review.");
      publishConversion({phase:"running",review:approved.review,stage:"Checking your approved conversion against current inputs and fees"});
      void maintain(approved.params,undefined,undefined,approved).catch(()=>{});
    },
    async pending(){return (await repository.getBatchRegistrationsPage({states:["waiting_to_submit","waiting_for_batch","batch_in_progress"]},{limit:1})).items.length>0;},
    start(){
      guard();if(manager)return;
      // Keep one SDK poll and its failure backoff. An open Receive screen or
      // an incoming deposit needs quicker checks than an idle address.
      manager=new VtxoManager(view,{
        get pollIntervalMs(){
          if(!options.receiving())return undefined;
          return options.watchingDeposit?.()?10_000:20_000;
        },
        boardingUtxoSweep:false,deprecatedSignerMigration:false,
      });
      const started=manager;
      // Recovery is the SDK's own operation, not a second expiry/selection loop.
      // The manager continues ordinary renewal/backoff after this one startup read.
      void started.getRecoverableBalance().then(balance=>{
        guard();if(balance.recoverable>0n&&!work&&options.allowed())return started.recoverVtxos();
      }).catch(()=>{});
    },
    async prepareTradeFunds(points:ReadonlySet<string>, thresholdSeconds:number, scope:string){
      guard();
      if(work)throw new FinancialPending("A wallet operation is already running.");
      // Scan the existing SDK journal only when the selected funds need preparation.
      for await(const intent of iteratePages<TradeIntent,string>(page=>repository.getBatchRegistrationsPage(undefined,page))){
        guard();
        // The caller rechecks fresh funds even when a previous renewal already finished.
        if(intent.tradePreparation===scope && ["batch_succeeded","batch_failed","cancelled","delegation_not_submitted"].includes(intent.state))return;
        if(intent.tradePreparation===scope)
          throw new FinancialPending("This contribution already used its renewal attempt. Check the available funds.");
        if(["waiting_to_submit","waiting_for_batch","batch_in_progress"].includes(intent.state))
          throw new FinancialPending("Arket is still checking a saved wallet batch.");
      }
      // Scheduled renewal defers executor-watched coins until close to expiry.
      // A confirmed trade needs coverage now. Settle only its still-spendable
      // short inputs, back to the SDK's renewal address, through the same
      // zero-fee check and durable intent owner as ordinary maintenance.
      const fresh=await wallet.getSpendableVtxos({genericallySpendableOnly:true,requireSynced:true,maxSyncAgeMs:0,withRecoverable:false});
      guard();
      const until=Date.now()+thresholdSeconds*1000;
      const inputs=fresh.filter(coin=>points.has(`${coin.txid}:${coin.vout}`)&&!coin.assets?.length&&
        coin.expiresAt&&coin.expiresAt.getTime()<until);
      if(!inputs.length||inputs.length!==points.size)return;
      const amount=inputs.reduce((sum,coin)=>sum+BigInt(coin.value),0n);
      const address=await wallet.renewalAddress(amount,inputs.map(coin=>coin.script));
      return maintain({inputs,outputs:[{address,amount}]},undefined,undefined,undefined,undefined,scope);
    },
    async renew(){
      guard();if(work)return work;
      // A first explicit request owns its SDK round before enabling the SDK's
      // automatic event subscription. Otherwise its initial callback can race
      // this same public renewVtxos call before either reaches settle().
      const temporary=!manager;
      const selected=manager??=new VtxoManager(view,false);
      try{
        const balance=await selected.getRecoverableBalance();guard();
        return await (balance.recoverable>0n?selected.recoverVtxos():selected.renewVtxos());
      }catch(error){
        // The pinned SDK reports ineligible local plans with these messages
        // before settlement. Provider and dispatch errors keep their own path.
        if(!(error instanceof Error))throw error;
        const minimum=/^Total amount (\d+) is below dust threshold (\d+)$/.exec(error.message);
        if(minimum)return {stage:`This renewal would return ${sats(minimum[1])} sats. The minimum is ${sats(minimum[2])} sats.`};
        if(error.message==="No VTXOs available to renew: every expiring VTXO is worth less than its own intent fee")
          return {stage:"Renewal would use all eligible funds in fees. Nothing was submitted."};
        const limit=/^No VTXOs available to renew within the per-output limit (\d+)$/.exec(error.message);
        if(limit)return {stage:`Each eligible coin exceeds the provider’s renewal limit of ${sats(limit[1])} sats per output. Nothing was submitted.`};
        if(error.message==="No VTXOs available to renew"||error.message==="No recoverable VTXOs found")
          return {stage:"No Ark funds are ready to renew yet."};
        throw error;
      }finally{
        if(temporary){await selected.dispose();if(manager===selected)manager=undefined;}
      }
    },
    async close(){lifetime.abort();reviewVersion++;conversionReview=undefined;await manager?.dispose();await boardingRefresh;}
  };
}
