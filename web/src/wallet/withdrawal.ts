import {collectIntents} from "@arkade-os/sdk";
import {withdrawalScript} from "./destination";
import {ArkAddress,Ramps,Transaction,VtxoScript,getNetwork,isValidArkAddress,type ArkIntent,type ArkProvider,type Wallet,type SettleParams,type SignedIntent,type Intent,type IntentRepository,type OnchainProvider} from "@arkade-os/sdk";
import {FinancialPending,type WalletState} from "./types";
import {hex,fromBase64} from "../protocol";
import {CHAIN} from "../deployment";
import {recoveryDigest} from "./recovery-store";

export type WithdrawalReview={id:string;address:string;amount:string;fee:string;total:string;change:string;changeAddress?:string;
  inputs:{outpoint:string;value:string}[];expiresAt:number;all:boolean};
export type WithdrawalPlan={review:WithdrawalReview;params:SettleParams;binding:string};

export function settlementBinding(params:SettleParams){
  return recoveryDigest({inputs:params.inputs.map(input=>({txid:input.txid,vout:input.vout,value:String(input.value),tapTree:hex(input.tapTree)}))
    .sort((a,b)=>a.txid.localeCompare(b.txid)||a.vout-b.vout),
    outputs:params.outputs.map(output=>({address:output.address,amount:String(output.amount)}))});
}
// Local display evidence lives with its SDK intent, never in the selected dialog
// or a second operation store. The binding cannot authorize an effect.
export type ObservedIntent=ArkIntent&{unsubmitted?:string};
export const intentBinding=(intent:ArkIntent)=>recoveryDigest({proof:intent.registerProof,message:intent.registerProofMessage,inputs:intent.proofInputs});
export function withdrawalDetails(intent:SignedIntent<Intent.RegisterMessage>,decoded?:Transaction){
  const proof=decoded??Transaction.fromPSBT(fromBase64(intent.proof)),index=intent.message.onchain_output_indexes[0];
  const output=proof.getOutput(index),address=proof.getOutputAddress(index,getNetwork(CHAIN.sdk));
  if(!address||!output.amount)throw new Error("Financial withdrawal recipient is missing.");
  const input=Array.from({length:proof.inputsLength-1},(_,i)=>proof.getInput(i+1).witnessUtxo?.amount??0n).reduce((a,b)=>a+b,0n);
  const total=Array.from({length:proof.outputsLength},(_,i)=>proof.getOutput(i).amount??0n).reduce((a,b)=>a+b,0n);
  return {address,amount:String(output.amount),fee:String(input-total)};
}
export function assertSettlementIntent(intent:SignedIntent<Intent.RegisterMessage>,plan:Pick<WithdrawalPlan,"params">,onchainOutputs:readonly number[]=[0]){
  const proof=Transaction.fromPSBT(fromBase64(intent.proof));
  if(proof.inputsLength!==plan.params.inputs.length+1||proof.outputsLength!==plan.params.outputs.length||
    JSON.stringify(intent.message.onchain_output_indexes)!==JSON.stringify(onchainOutputs))
    throw new Error("Financial settlement intent changes its reviewed scope.");
  plan.params.inputs.forEach((coin,i)=>{
    const input=proof.getInput(i+1);
    if(!input.txid||hex(input.txid)!==coin.txid||input.index!==coin.vout||!input.witnessUtxo||input.witnessUtxo.amount!==BigInt(coin.value)||
      hex(input.witnessUtxo.script)!==hex(VtxoScript.decode(coin.tapTree).pkScript))throw new Error("Financial settlement intent changes a reviewed input.");
  });
  plan.params.outputs.forEach((output,i)=>{
    const actual=proof.getOutput(i),script=isValidArkAddress(output.address)?hex(ArkAddress.decode(output.address).pkScript):withdrawalScript(output.address);
    if(actual.amount!==output.amount||!actual.script||hex(actual.script)!==script)throw new Error("Financial settlement intent changes its reviewed output or fee.");
  });
}

// Only the existing SDK repository owns input exclusion and observation. The
// encrypted copy permits a phrase restore to reconstruct the exact read-only
// attempt, never its in-memory tree signing state.
export async function sdkWithdrawal(wallet:Wallet,repository:IntentRepository,
  bitcoin:Pick<OnchainProvider,"getRawTransaction"|"getTxStatus">,id?:string,current=()=>true):Promise<WalletState["withdrawal"]>{
  const guard=()=>{if(!current())throw new Error("Financial withdrawal wallet session changed.");};
  let intents=await collectIntents(repository, id?{proofTxIds:[id]}:{states:["waiting_to_submit","waiting_for_batch","batch_in_progress"]});
  guard();
  // SDK history refers to the commitment, not its intent. Resolve that exact
  // receipt only on an explicit check; completed history is not a startup scan.
  if(id&&!intents.length){
    intents=(await collectIntents(repository, {searchText:id})).filter(saved=>saved.commitmentTransactionId===id);
  }
  guard();
  for(const saved of intents){
    const message=JSON.parse(saved.registerProofMessage) as Intent.RegisterMessage;
    if(message.type!=="register"||!Array.isArray(message.onchain_output_indexes)||!message.onchain_output_indexes.length)continue;
    if(message.onchain_output_indexes.length!==1)throw new Error("Financial withdrawal has an unsupported native output scope.");
    const intent={proof:saved.registerProof,message},proof=Transaction.fromPSBT(fromBase64(saved.registerProof));
    if(proof.id!==saved.proofTxId)throw new Error("Financial withdrawal SDK record differs from its signed intent.");
    const pending:NonNullable<WalletState["withdrawal"]>={id:saved.proofTxId,...withdrawalDetails(intent,proof),phase:"paused",source:"sdk",
      stage:"Waiting for withdrawal confirmation"};
    if(!saved.commitmentTransactionId)return pending;
    const txid=saved.commitmentTransactionId;
    const inputs=Array.from({length:proof.inputsLength-1},(_,index)=>proof.getInput(index+1));
    let raw:Uint8Array,status:Awaited<ReturnType<typeof bitcoin.getTxStatus>>,observed:Awaited<ReturnType<Wallet["indexerProvider"]["getVtxos"]>>;
    try{[raw,status,observed]=await Promise.all([bitcoin.getRawTransaction(txid),bitcoin.getTxStatus(txid),
      wallet.indexerProvider.getVtxos({outpoints:inputs.map(input=>({txid:hex(input.txid!),vout:input.index!}))})]);}
    catch{guard();return {...pending,stage:"Bitcoin confirmation could not be checked. Your withdrawal record is saved."};}
    guard();
    const transaction=Transaction.fromRaw(raw),output=proof.getOutput(message.onchain_output_indexes[0]);
    if(transaction.id!==txid||!Array.from({length:transaction.outputsLength},(_,index)=>transaction.getOutput(index))
      .some(actual=>actual.amount===output.amount&&actual.script&&output.script&&hex(actual.script)===hex(output.script)))
      throw new Error("Financial withdrawal Bitcoin recipient or amount differs from its exact SDK intent.");
    if(observed.page&&observed.page.current<observed.page.total||observed.vtxos.length!==inputs.length)return pending;
    const seen=new Set<string>();
    for(const coin of observed.vtxos){
      const point=`${coin.txid}:${coin.vout}`,input=inputs.find(input=>hex(input.txid!)===coin.txid&&input.index===coin.vout);
      if(!input||seen.has(point)||!input.witnessUtxo||coin.script!==hex(input.witnessUtxo.script)||BigInt(coin.value)!==input.witnessUtxo.amount)
        throw new Error("Financial withdrawal input observation differs from its SDK intent.");
      seen.add(point);if(coin.settledBy!==txid)return pending;
    }
    guard();
    const stored=await repository.updateIntentObservation(saved,{binding:intentBinding(saved),txid,confirmed:status.confirmed,checkedAt:Date.now()});
    if(!stored){guard();return pending;}
    guard();
    return {...pending,txid,confirmed:status.confirmed,phase:status.confirmed?"confirmed":"broadcast",
      stage:status.confirmed?"Bitcoin withdrawal confirmed":"Bitcoin withdrawal broadcast"};
  }
}

// The public rail quote omits a full-balance sweep and prepared change/input
// bindings. Stop Ramps at its public settle boundary, before intent signing or
// MuSig. Execute the exact SDK-produced plan through the same guarded settle;
// no copied fee arithmetic, selection or second execution/recovery engine.
export async function prepareWithdrawal(wallet:Wallet,address:string,amount?:string,provider:Pick<ArkProvider,"getInfo">=wallet.arkProvider):Promise<WithdrawalPlan>{
  const unavailable="Financial withdrawal could not be checked. Retry when the wallet provider is available; your entered details are unchanged.";
  const script=withdrawalScript(address),info=await provider.getInfo().catch(()=>{throw new Error("Financial withdrawal fees are unavailable. Retry review; no withdrawal has started.");});
  if(amount!==undefined&&(!/^[1-9][0-9]*$/.test(amount)||BigInt(amount)>BigInt(Number.MAX_SAFE_INTEGER)))
    throw new Error("Financial withdrawal needs a positive whole-sat amount.");
  const changeAddress=await wallet.getAddress().catch(()=>{throw new Error(unavailable);});
  let params:SettleParams|undefined,lookupFailed=false;
  const view=new Proxy(wallet,{get(target,name){
    if(name==="arkProvider")return {getInfo:async()=>info};
    if(name==="dustAmount")return info.dust;
    if(name==="settle")return async(plan:SettleParams)=>{if(params)throw new Error("Financial withdrawal preview repeated settlement.");params=structuredClone(plan);return "";};
    if(name==="getAddress")return async()=>changeAddress;
    if(name==="getSpendableVtxos")return async(options:Parameters<Wallet["getSpendableVtxos"]>[0])=>{
      // SDK lookup normally retains a previous snapshot when sync fails. A
      // financial review must surface that failure, especially at confirmation.
      try{return await target.getSpendableVtxos({...options,requireSynced:true,maxSyncAgeMs:0,
        withRecoverable:false,withUnrolled:false,genericallySpendableOnly:true});}
      catch{lookupFailed=true;throw new Error(unavailable);}
    };
    const value=Reflect.get(target,name,target);return typeof value==="function"?value.bind(target):value;
  }});
  try{
    if(amount===undefined)await new Ramps(view).offboard(address,info.fees);
    else await new Ramps(view).offboardExact({destinationAddress:address,feeInfo:info.fees,amount:BigInt(amount)});
  }catch(error){
    // Pinned Ramps has no typed insufficient-funds error. Recognize only
    // its complete local funding diagnostic AFTER a successful output lookup;
    // provider errors and unclassified preview failures never imply a balance.
    const insufficient=!lookupFailed&&error instanceof Error&&(error.message==="No vtxos available after deducting fees"||
      /^selected vtxos net [0-9]+ sats, [0-9]+ needed to deliver [0-9]+ exactly \([0-9]+ \+ a [0-9]+ sat exit fee\)$/.test(error.message));
    throw new Error(insufficient?"Financial withdrawal amount plus fees exceeds available funds. Change the amount or review withdrawing all.":unavailable);
  }
  const plan=params as SettleParams|undefined;
  if(!plan||!plan.inputs.length||plan.inputs.length>100||new Set(plan.inputs.map(c=>`${c.txid}:${c.vout}`)).size!==plan.inputs.length||plan.outputs.length<1||plan.outputs.length>2)
    throw new Error("Financial withdrawal exceeds one supported SDK batch.");
  const [recipient,change]=plan.outputs;
  // Ramps checks Ark change dust, but not native-address dust. A conservative
  // 546-sat floor also covers legacy addresses at Core's standard dust rate;
  // keep the provider's larger floor when applicable. No policy/crypto fork.
  // https://github.com/bitcoin/bitcoin/blob/v29.2/src/policy/policy.cpp#L26
  const minimum=info.dust>546n?info.dust:546n;
  if(recipient.amount<minimum)throw new Error(`Financial Bitcoin withdrawal requires at least ${minimum} sats.`);
  if(recipient.address!==address||withdrawalScript(recipient.address)!==script||
    change&&(change.address!==changeAddress||change.amount<330n))throw new Error("Financial withdrawal has a dust or unexpected output.");
  for(const input of plan.inputs)if(!Number.isSafeInteger(input.value)||input.value<=0||"assets" in input&&Array.isArray(input.assets)&&input.assets.length)
    throw new Error("Financial withdrawal supports ordinary Bitcoin VTXOs only.");
  if(change)ArkAddress.decode(change.address);
  const sum=plan.inputs.reduce((total,input)=>total+BigInt(input.value),0n),left=change?.amount??0n,fee=sum-recipient.amount-left;
  if(fee<0n)throw new Error("Financial withdrawal outputs exceed its exact inputs.");
  for(const input of plan.inputs)VtxoScript.decode(input.tapTree);
  return {params:plan,binding:settlementBinding(plan),review:{id:crypto.randomUUID(),address,amount:String(recipient.amount),fee:String(fee),total:String(sum-left),
    change:String(left),...(change?{changeAddress}:{}),all:amount===undefined,expiresAt:Date.now()+30000,
    inputs:plan.inputs.map(input=>({outpoint:`${input.txid}:${input.vout}`,value:String(input.value)}))}};
}


// Review, execution and confirmation belong to one open SDK session. The
// worker supplies shared financial exclusion; this owner never starts another
// queue, changes writer authority or reconstructs interrupted batch sessions.
export function withdrawalSession(connection:Pick<Awaited<ReturnType<typeof import("./ark").connectArk>>,
  "prepareWithdrawal"|"withdraw"|"checkWithdrawal"|"ordinaryPending">,
  publish:(state:NonNullable<import("./types").WalletState["withdrawal"]>)=>void,
  observed:(id:string)=>Promise<void>,settled:()=>void){
  let closed=false,plan:WithdrawalPlan|undefined,work:Promise<void>|undefined;
  let checking:{id:string;work:Promise<void>}|undefined;
  const guard=()=>{if(closed)throw new Error("Financial withdrawal wallet session changed.");};
  async function review(address:string,amount?:string){
    guard();
    const next=await connection.prepareWithdrawal(address,amount);guard();
    plan=next;
    publish({phase:"review",stage:"Review your Bitcoin withdrawal",review:next.review});
  }
  async function confirm(id?:string){
    guard();
    const approved=plan;
    if(!approved||approved.review.id!==id)throw new Error("Financial withdrawal needs its exact review.");
    const fresh=await connection.prepareWithdrawal(approved.review.address,approved.review.all?undefined:approved.review.amount);guard();
    if(plan!==approved)throw new Error("Financial withdrawal review changed. Review its exact terms again.");
    if(Date.now()>approved.review.expiresAt||fresh.binding!==approved.binding){
      plan=fresh;
      publish({phase:"review",stage:"The funds or fee changed. Review this withdrawal again.",review:fresh.review});
      return;
    }
    plan=undefined;
    const details={address:approved.review.address,amount:approved.review.amount,fee:approved.review.fee,source:"sdk" as const};
    publish({...details,phase:"running",stage:"Submitting your reviewed Bitcoin withdrawal"});
    let operationID:string|undefined;
    work=(async()=>{
      operationID=await connection.withdraw(approved);
      guard();
      publish({...details,id:operationID,phase:"running",stage:"Withdrawal sent for processing. Waiting for confirmation."});
      await observed(operationID);
      guard();
    })().catch(error=>{
      if(closed)return;
      const savedID=operationID??(error as {operationID?:string})?.operationID;
      const uncertain=!!savedID||error instanceof FinancialPending||(error as {code?:string})?.code==="financial_uncertain";
      publish({...details,...(savedID?{id:savedID}:{}),phase:"paused",
        stage:uncertain?"The withdrawal result is not confirmed. Your withdrawal record is saved.":
          "Withdrawal could not start. No new withdrawal was submitted.",
        error:operationID?"Your withdrawal was sent, but its result is not confirmed. Its funds stay reserved. Do not repeat this payment.":
          error instanceof FinancialPending?error.message:
          error instanceof Error&&/^(Financial |Recovery |Writer coordination)/.test(error.message)?error.message:
          "The provider is unavailable. View the saved withdrawal; do not create a replacement for an unknown outcome."});
    }).finally(()=>{work=undefined;if(!closed)settled();});
  }
  function check(id?:string):Promise<void>{
    if(checking)return checking.id===id?checking.work:Promise.reject(new Error("Financial Bitcoin confirmation is already pending. Retry after it finishes."));
    if(!id)return Promise.reject(new Error("Financial withdrawal needs its saved operation."));
    const work=(async()=>{
      guard();const found=await connection.checkWithdrawal(id);guard();
      if(!found)throw new Error("Financial Bitcoin status is unavailable. The exact saved withdrawal is retained.");
    })().finally(()=>{if(checking?.work===work)checking=undefined;});
    checking={id,work};return work;
  }
  async function command(request:Extract<import("./types").WalletCommand,{method:"withdrawal"}>,admission:()=>{recoveryRequired?:boolean;bitcoinBusy:boolean}){
    guard();
    if(request.action==="check")return check(request.id);
    if(admission().recoveryRequired)throw new FinancialPending("Restore this account's saved reservations before a Bitcoin withdrawal.");
    if(await connection.ordinaryPending())throw new FinancialPending("Check pending wallet payments before starting a Bitcoin withdrawal.");
    guard();
    if(admission().bitcoinBusy||work)throw new FinancialPending("Finish the current Bitcoin operation before starting another withdrawal.");
    if(request.action==="review")await review(request.address?.trim()??"",request.amount);
    else await confirm(request.id);
  }
  return {command,check,get running(){return work;},close(){closed=true;plan=undefined;}};
}
