// Satora owns the swap scripts, keys and provider protocol. This adapter binds
// them to one wallet and writes exact effects through the encrypted journal.
import {ArkAddress,P2A,VtxoTaprootTree,getArkPsbtFields,
  type OffchainTxAttempt,type OffchainTxAttemptStore,type Outpoint} from "@arkade-os/sdk";
import type {InMemorySwapStorage,ArkadeClaimOptions,StoredSwap} from "@satora/swap";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {hex,unhex,paymentAmount} from "../protocol";
import {MUTINYNET} from "./ark";
import {financialPSBT,selectedInputs} from "./financial";
import {lightningInvoice} from "./invoice";
import {decodeRecovery} from "./recovery";
import {localRecovery,queueRecovery,recoveryDigest,recoveryRecord,sameRecoveryValue} from "./recovery-store";
import type {ReceivingOptions} from "./lightning";
import type {WalletActivity} from "./activity";
import {WalletRefusal,type LightningDetails} from "./types";

export const satoraWalletPrefix="satora-wallet:";
const idPattern=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const uuid=(id:string)=>id.startsWith("satora:")?id.slice(7):"";
const key=(id:string)=>satoraWalletPrefix+id;
const utc=()=>Math.floor(Date.now()/1000);
const xonly=(key:string)=>key.length===66?key.slice(2):key;
type Connection=NonNullable<ReturnType<ReceivingOptions["connection"]>>;
type Quote={amount:number;gross:number;providerFee:number;networkFee:number};
type Original={swap:StoredSwap;address:string;hash:string;script:string;lockup:string;invoice:string;quote:Quote;expiresAt:number;refundAt:number;inbound:boolean};
type Checkpoint=Parameters<NonNullable<ArkadeClaimOptions["checkpoint"]>>[0];
type Request={signedArkTx:string;checkpointTxs:string[]};
type Result={status:"paid"|"refunded"|"ready";txid:string};
type Entry={original:Original;attempt?:OffchainTxAttempt;submit?:Request;finalize?:{arkTxid:string;finalCheckpointTxs:string[]};result?:Result;stop?:()=>void};
const abortedFundingPhase="funding-aborted";
const attemptOrder=["prepared","submit_attempted","submitted","finalize_prepared","finalize_attempted","finalized","observed"];

function isAbortedFunding(current:OffchainTxAttempt|undefined,aborted:OffchainTxAttempt){
  return current?.phase==="submit_attempted"&&aborted.phase==="prepared"&&
    sameRecoveryValue({...current,phase:"prepared"},aborted);
}

function quote(amount:unknown,gross:unknown,providerFee:number,networkFee:number):Quote {
  const totals={amount:paymentAmount(String(amount)),gross:paymentAmount(String(gross)),providerFee,networkFee};
  if(![providerFee,networkFee].every(fee=>Number.isSafeInteger(fee)&&fee>=0) ||
     totals.gross-totals.amount!==providerFee+networkFee)
    throw new WalletRefusal("Satora returned different amounts or fees.");
  return totals;
}
async function satoraClient(storage?:InMemorySwapStorage) {
  const {ClientBuilder,InMemorySwapStorage}=await import("@satora/swap");
  return new ClientBuilder().withBaseUrl(MUTINYNET.fixture?MUTINYNET.url:"https://mutinynetswap.lendasat.com")
    .withArkadeServerUrl(MUTINYNET.url).withSwapStorage(storage??new InMemorySwapStorage()).withoutTracking().build();
}
// The service keeps one swap per payment hash. A later attempt for the same
// invoice, including one started from another device, is refused; only a new
// invoice can be paid from here. Provider bodies stay out of the refusal.
export function swapCreationRefusal(error:unknown):WalletRefusal{
  if(/payment hash exists already/i.test(error instanceof Error?error.message:""))
    return new WalletRefusal("This invoice already has a payment started at the Lightning service, so this wallet cannot start another. Ask for a new invoice.");
  return new WalletRefusal("Satora could not prepare the invoice. Try again when connected.");
}
function bind(swap:StoredSwap,address:string,buildArkadeVhtlcRef:typeof import("@satora/swap").buildArkadeVhtlcRef):Original {
  const terms=swap.response;
  if(terms.direction!=="lightning_to_arkade"&&terms.direction!=="arkade_to_lightning")
    throw new WalletRefusal("Satora returned the wrong swap direction.");
  const inbound=terms.direction==="lightning_to_arkade";
  const invoice=inbound?terms.bolt11_invoice:terms.client_lightning_invoice, facts=lightningInvoice(invoice);
  const hash=terms.hash_lock.replace(/^0x/,""), refundAt=terms.vhtlc_refund_locktime;
  const party=inbound?terms.receiver_pk:terms.sender_pk;
  const reviewed=quote(terms.target_amount,terms.source_amount,terms.fee_sats,terms.network_fee_sats);
  const lock=ArkAddress.decode(terms.arkade_vhtlc_address),wallet=ArkAddress.decode(address);
  if(!idPattern.test(terms.id)||swap.swapId!==terms.id||!["signet","mutinynet"].includes(terms.network)||
    lock.hrp!==wallet.hrp||hex(lock.serverPubKey)!==hex(wallet.serverPubKey)||
    xonly(terms.arkade_server_pk)!==hex(wallet.serverPubKey)||hash!==facts.paymentHash||
    facts.amountSats!==(inbound?reviewed.gross:reviewed.amount)||
    !Number.isSafeInteger(refundAt)||refundAt<=0||
    !/^[0-9a-f]{64}$/.test(swap.secretKey)||hex(schnorr.getPublicKey(unhex(swap.secretKey)))!==xonly(party)||
    inbound&&(terms.target_arkade_address!==address||swap.targetAddress!==address||
      !/^[0-9a-f]{64}$/.test(swap.preimage)||hex(sha256(unhex(swap.preimage)))!==hash))
    throw new WalletRefusal("Satora returned a different invoice, payout or swap authority.");
  const contract=buildArkadeVhtlcRef({senderPk:terms.sender_pk,receiverPk:terms.receiver_pk,
    serverPk:terms.arkade_server_pk,hashLock:terms.hash_lock,address:terms.arkade_vhtlc_address,refundLocktime:refundAt,
    unilateralClaimDelay:terms.unilateral_claim_delay,unilateralRefundDelay:terms.unilateral_refund_delay,
    unilateralRefundWithoutReceiverDelay:terms.unilateral_refund_without_receiver_delay,
    expectedSats:inbound?reviewed.amount:reviewed.gross,arkadeHtlcScriptVersion:terms.arkade_htlc_script_version});
  if(hex(lock.pkScript)!==contract.script)throw new WalletRefusal("Satora returned a different swap contract.");
  // Leave time to submit a claim on new payments. Saved invoices remain
  // recoverable independently of this display window.
  const expiresAt=inbound?Math.min(facts.expiresAt,terms.invoice_expires_at,refundAt-180):facts.expiresAt;
  if(!Number.isSafeInteger(expiresAt))throw new WalletRefusal("Satora returned an invalid payment deadline.");
  return {swap,address,hash,script:contract.script,lockup:terms.arkade_vhtlc_address,invoice,quote:reviewed,expiresAt,refundAt,inbound};
}

function projection(entry:Entry):LightningDetails {
  const {original,attempt,result}=entry,{inbound,swap,invoice,quote:q,expiresAt,refundAt}=original;
  const id="satora:"+swap.swapId;
  if(inbound) {
    const phase=result?"ready":entry.submit?"paused":"waiting";
    return {lightning:{id,invoice,phase,expiresAt,refundAt,payAmount:q.gross,expectedAmount:q.amount,
      stage:phase==="ready"?"Your Lightning payment is ready to spend":phase==="paused"?"Waiting for confirmation of your Ark funds":"Waiting for Lightning payment",
      ...(phase==="paused"?{error:"Check the original payment. Its signed claim is saved."}:{})}};
  }
  const phase=result?.status==="paid"?"paid":result?.status==="refunded"?"refunded":attempt?"paused":"expired";
  return {lightningSend:{id,invoice,phase,saved:true,amount:q.amount,fundAmount:q.gross,validUntil:expiresAt,refundAt,
    stage:phase==="paid"?"Lightning payment complete":phase==="refunded"?"Your refund is ready to spend":
      phase==="paused"?"Waiting for Lightning payment confirmation":"No funds were submitted for this invoice",
    ...(attempt?{funding:attempt.id,attemptStatus:attempt.phase==="prepared"?"prepared":"submitted"}:{}),
    ...(phase==="paused"?{error:"Check this saved payment or collect its refund when available."}:{})}};
}

export class SatoraWallet {
  private entries=new Map<string,Entry>();
  private readonly loaded:Promise<void>;
  private selectedReceive?:string;
  private selectedSend?:string;
  private review?:{id:string;invoice:string;terms:Quote;expiry:number};
  private watcher?:ReturnType<typeof satoraClient>;
  private work=new Map<string,Promise<void>>();
  private closed=false;
  private activityRows?:WalletActivity[];
  constructor(private options:ReceivingOptions){this.loaded=this.reload();}
  close(){this.closed=true;void this.watcher?.then(client=>client.closeSwapStatusSocket()).catch(()=>{});}
  private guard(connection?:Connection){
    if(this.closed || connection && this.options.connection()!==connection)throw new WalletRefusal("Wallet session changed.");
  }
  private async save(id:string,phase:string,value:unknown){
    const entity=key(id)+":"+phase,{accountID,recovery}=this.options.keys;
    const payload={kind:"satora-wallet",phase,id,value};
    // Every disclosed phase has its own immutable record. Pending backup of
    // an earlier phase never delays a later local persistence barrier.
    const retained=await recoveryRecord(accountID,entity);this.guard();
    if(retained&&retained.digest!==recoveryDigest(payload))throw new WalletRefusal("A saved Satora phase changed.");
    if(!retained)await queueRecovery(accountID,recovery,entity,payload,false,()=>this.guard(),{record:undefined});
    this.options.wakeOutbox();
  }
  async reload(){
    const {accountID,recovery}=this.options.keys;
    const records=await localRecovery(accountID,satoraWalletPrefix);this.guard();
    const next=new Map<string,Entry>();
    const abortedFunding=new Map<string,OffchainTxAttempt>();
    const phases=records.map(row=>{
      const {entity,payload}=decodeRecovery(recovery,row.event,row.parts);
      if(entity!==row.entity||payload.kind!=="satora-wallet"||!idPattern.test(String(payload.id))||
        entity!==key(String(payload.id))+":"+payload.phase)throw new WalletRefusal("Saved Satora record binding differs.");
      return payload;
    });
    // An empty reservation scan does not initialize the provider SDK.
    const swaps=phases.filter(phase=>phase.phase==="swap");
    if(swaps.length){
      const {buildArkadeVhtlcRef}=await import("@satora/swap");this.guard();
      for(const phase of swaps){
        const {swap,address}=phase.value as Original;
        const original=bind(swap,address,buildArkadeVhtlcRef);
        if(original.swap.swapId!==phase.id)throw new WalletRefusal("Saved Satora swap differs.");
        next.set(swap.swapId,{original});
      }
    }
    for(const phase of phases){
      const entry=next.get(String(phase.id));
      if(!entry)throw new WalletRefusal("Saved Satora swap is missing its terms.");
      if(phase.phase==="submit")entry.submit=phase.value as Request;
      if(phase.phase==="finalize")entry.finalize=phase.value as Entry["finalize"];
      if(phase.phase==="result")entry.result=phase.value as Result;
      if(phase.phase===abortedFundingPhase)abortedFunding.set(String(phase.id),phase.value as OffchainTxAttempt);
      else if(String(phase.phase).startsWith("funding-")){
        const attempt=phase.value as OffchainTxAttempt;
        if(!entry.attempt||attemptOrder.indexOf(attempt.phase)>attemptOrder.indexOf(entry.attempt.phase))entry.attempt=attempt;
      }
    }
    for(const [id,aborted] of abortedFunding){
      const entry=next.get(id)!;
      if(!isAbortedFunding(entry.attempt,aborted))throw new WalletRefusal("Saved Satora abort differs from the funding attempt.");
      entry.attempt=undefined;
    }
    for(const entry of this.entries.values())entry.stop?.();
    this.entries=next;this.activityRows=undefined;this.hint();
  }
  async reserved(except?:string):Promise<Outpoint[]> {
    await this.loaded;this.guard();
    return [...this.entries.values()].flatMap(({attempt})=>attempt&&attempt.id!==except&&attempt.phase!=="observed"?
      selectedInputs(attempt).map(({txid,vout})=>({txid,vout})):[]);
  }
  activity():WalletActivity[] {
    return this.activityRows??=[...this.entries.values()].map(entry=>{
      const {original,attempt,result}=entry,{swap,inbound,quote:q}=original;
      return {id:"satora:"+swap.swapId,entity:key(swap.swapId),lightningReceiptID:"satora:"+swap.swapId,kind:inbound?"Lightning receive":"Lightning send",
        direction:inbound?"in":"out",amount:q.amount,fee:q.gross-q.amount,createdAt:swap.storedAt,
        txid:inbound?result?.txid:attempt?.id,refundTxid:result?.status==="refunded"?result.txid:undefined,
        status:result?.status==="refunded"?"refunded":result?"completed":inbound||attempt?"waiting":"expired",
        refundedAmount:result?.status==="refunded"?q.gross:undefined};
    });
  }
  async details(id:string){
    await this.loaded;this.guard();
    const entry=this.entries.get(uuid(id));
    if(!entry)throw new WalletRefusal("Saved Satora swap is unavailable.");
    return projection(entry);
  }
  private publish(entry:Entry){
    if(this.closed)return;
    this.activityRows=undefined;
    const state=this.options.view(),id=entry.original.swap.swapId,view=projection(entry);
    this.options.publish({...state,...(id===this.selectedReceive?view.lightning&&{lightning:view.lightning}:undefined),
      ...(id===this.selectedSend?view.lightningSend&&{lightningSend:view.lightningSend}:undefined),
      activityRevision:(state.activityRevision??0)+1});
  }
  private async ready(){
    await this.loaded;this.guard();
    if(!this.options.connection())await this.options.connect();
    const connection=this.options.connection();
    if(!connection||!this.options.view().lightningEnabled)throw new WalletRefusal("Lightning is unavailable on this connection.");
    this.guard(connection);
    if(this.options.view().marketRecoveryRequired)throw new WalletRefusal("Restore saved reservations before using Lightning.");
    return connection;
  }
  private async create(connection:Connection,input:{amount:number}|{invoice:string;terms:Quote}){
    const {InMemorySwapStorage,buildArkadeVhtlcRef}=await import("@satora/swap");this.guard(connection);
    const address=await connection.wallet.getAddress(),storage=new InMemorySwapStorage();
    const client=await satoraClient(storage);this.guard(connection);
    const reply=await ("amount" in input?client.createLightningToArkadeSwap({sourceAmountSats:input.amount,targetAddress:address}):
      client.createArkadeToLightningSwap({lightningInvoice:input.invoice})).catch(error=>{
        throw swapCreationRefusal(error);
      });
    const swap=await client.getStoredSwap(reply.response.id);this.guard(connection);
    if(!swap)throw new WalletRefusal("The Satora swap could not be saved.");
    const original=bind(swap,address,buildArkadeVhtlcRef);
    if(original.expiresAt<=utc()||
      ("amount" in input? !original.inbound||original.quote.gross!==input.amount:
        original.inbound||original.invoice!==input.invoice||!sameRecoveryValue(original.quote,input.terms)))
      throw new WalletRefusal("Satora changed the reviewed payment terms or the invoice expired.");
    const entry:Entry={original};
    await this.save(swap.swapId,"swap",original);this.guard(connection);
    this.entries.set(swap.swapId,entry);
    return entry;
  }
  async receive(amount?:string,id?:string){
    const connection=await this.ready();
    if(id){
      await this.check(uuid(id),true).catch(()=>{throw new WalletRefusal("The saved Satora payment is still pending.");});
      return;
    }
    if(amount===undefined){this.hint();return;}
    const entry=await this.create(connection,{amount:paymentAmount(amount)});
    this.selectedReceive=entry.original.swap.swapId;
    this.publish(entry);this.hint();
    return "satora:"+this.selectedReceive;
  }
  async send(invoice:string){
    const connection=await this.ready();
    const facts=lightningInvoice(invoice);
    if(facts.expiresAt<=utc())throw new WalletRefusal("This invoice has expired. Ask for a new invoice.");
    if([...this.entries.values()].some(({original,result})=>!original.inbound&&original.hash===facts.paymentHash&&result?.status!=="refunded"))
      throw new WalletRefusal("This invoice already has a saved payment. Open it in Activity.");
    const client=await satoraClient();this.guard(connection);
    const response=await client.getLightningSendQuote({sourceChain:"Arkade",lightningInvoice:invoice}).catch(()=>{
      throw new WalletRefusal("Satora could not quote this invoice. Check its amount and expiry.");
    });
    this.guard(connection);
    const terms=quote(response.targetAmountSats,response.sourceAmount,response.protocolFeeSats,response.networkFeeSats);
    if(terms.amount!==facts.amountSats||facts.expiresAt<=utc())throw new WalletRefusal("Satora quoted a different or expired invoice.");
    this.review={id:"satora:"+crypto.randomUUID(),invoice,terms,expiry:facts.expiresAt};
    const state=this.options.view();
    this.options.publish({...state,lightningSend:{id:this.review.id,invoice,amount:terms.amount,fundAmount:terms.gross,validUntil:facts.expiresAt,
      phase:"review",stage:"Review your Lightning payment"}});
  }
  async pay(id:string){
    const connection=await this.ready(),stored=this.entries.get(uuid(id));
    if(stored){
      await this.check(uuid(id),true).catch(()=>{throw new WalletRefusal("The saved Satora payout is still pending.");});
      return;
    }
    const review=this.review;
    if(!review||review.id!==id||this.options.view().lightningSend?.id!==id||review.expiry<=utc())
      throw new WalletRefusal("Review the Lightning invoice again.");
    if(this.options.view().ordinaryCheckNeeded || this.options.busy()||await connection.ordinaryPending())throw new WalletRefusal("Check the pending wallet operation before paying.");
    const entry=await this.create(connection,review),{original}=entry;
    this.review=undefined;
    this.selectedSend=original.swap.swapId;
    this.options.publish({...this.options.view(),lightningSend:{...projection(entry).lightningSend!,
      phase:"funding",stage:"Sending your approved Lightning payment"}});
    let locallyAborted=false;
    try{
      await connection.wallet.send({recipients:[{address:original.lockup,amount:original.quote.gross}],
        attempt:this.fundingStore(connection,entry,()=>{locallyAborted=true;}),validUntil:original.expiresAt,maxChangeFee:0});
    }catch{
      this.guard(connection);
      if(!entry.attempt&&!locallyAborted)throw new WalletRefusal("The approved wallet payment could not be prepared. No funds were submitted.");
    }finally{
      this.publish(entry);this.hint();void this.options.refresh()?.catch(()=>{});
    }
  }
  private fundingStore(connection:Connection,entry:Entry,onAbort?:()=>void):OffchainTxAttemptStore{
    const {wallet}=connection;
    const {original}=entry,id=original.swap.swapId;
    const request=original.swap.response;
    if(request.direction!=="arkade_to_lightning")throw new WalletRefusal("The saved swap cannot be funded.");
    return {
      load:async()=>entry.attempt,
      save:async(attempt,undispatched)=>{
        this.guard(connection);
        const output=financialPSBT(attempt.signedArkTx).getOutput(0);
        if(!output.script||hex(output.script)!==original.script||output.amount!==BigInt(original.quote.gross)||
          entry.attempt&&attempt.id!==entry.attempt.id)throw new WalletRefusal("Wallet funding differs from the approved Satora lockup.");
        if(undispatched){
          // A finalize abort still follows an accepted submit. Keep its saved
          // phase and reservation for exact reconciliation.
          if(!isAbortedFunding(entry.attempt,attempt))throw new WalletRefusal("The saved Satora funding still needs reconciliation.");
          await this.save(id,abortedFundingPhase,attempt);
          entry.attempt=undefined;
          onAbort?.();
          return;
        }
        await this.save(id,"funding-"+attempt.phase.replaceAll("_","-"),attempt);
        entry.attempt=attempt;
      },
      beforeEffect:async(first)=>{
        this.guard(connection);
        if(this.options.view().marketRecoveryRequired||first&&original.expiresAt<=utc())throw new WalletRefusal("Satora funding no longer has valid approval.");
      },
      recover:async(attempt)=>{
        if(await connection.ordinaryObserved(attempt.id,request.arkade_vhtlc_address,String(original.quote.gross)))return {observed:true};
        const coins=selectedInputs(attempt).map(input=>({
          txid:input.txid,vout:input.vout,value:Number(input.value),script:input.script,
          createdAt:new Date(),isUnrolled:false,virtualStatus:{state:"settled" as const},
          tapTree:getArkPsbtFields(input.checkpoint,0,VtxoTaprootTree)[0],
          forfeitTapLeafScript:input.input.tapLeafScript![0],proofTapLeafScript:input.input.tapLeafScript![0],status:{confirmed:true},
        }));
        const intent=await wallet.makeGetPendingTxIntentSignature(coins);this.guard(connection);
        const response=(await wallet.arkProvider.getPendingTxs(intent)).find(pending=>pending.arkTxid===attempt.id);
        return {observed:false,response};
      },
    };
  }
  hint(){
    if(this.closed||!this.options.connection()||this.options.view().marketRecoveryRequired)return;
    for(const [id,entry] of this.entries)if(!entry.result&&(entry.original.inbound||entry.attempt)&&!entry.stop){
      entry.stop=()=>{};
      void this.watch(id,entry).catch(()=>{if(this.entries.get(id)===entry)entry.stop=undefined;});
    }
  }
  private async watch(id:string,entry:Entry){
    const watcher=await (this.watcher??=satoraClient());
    this.guard();
    if(this.entries.get(id)!==entry)return;
    entry.stop=watcher.subscribeToSwaps([id],()=>{void this.check(id,false).catch(()=>{});});
    await this.check(id,false).catch(()=>{});
  }
  private async finalized(entry:Entry,connection:Connection){
    const {original,submit,finalize}=entry;
    if(!submit)return false;
    const id=financialPSBT(submit.signedArkTx).id;
    if(await connection.ordinaryObserved(id,original.address,String(original.inbound?original.quote.amount:original.quote.gross))){
      await this.finish(entry,{status:original.inbound?"ready":"refunded",txid:id});return true;
    }
    if(finalize){
      if(finalize.arkTxid!==id)throw new WalletRefusal("Satora finalization differs from its saved transaction.");
      this.guard(connection);await connection.wallet.arkProvider.finalizeTx(id,finalize.finalCheckpointTxs);
      if(await connection.ordinaryObserved(id,original.address,String(original.inbound?original.quote.amount:original.quote.gross))){
        await this.finish(entry,{status:original.inbound?"ready":"refunded",txid:id});return true;
      }
    }
    return false;
  }
  private async finish(entry:Entry,result:Result){
    await this.save(entry.original.swap.swapId,"result",result);
    entry.result=result;entry.stop?.();entry.stop=undefined;
    this.publish(entry);void this.options.refresh()?.catch(()=>{});
  }
  private async check(id:string,explicit:boolean):Promise<void>{
    const current=this.work.get(id);
    if(current){
      if(explicit){await current.catch(()=>{});return this.check(id,true);}
      return;
    }
    const connection=this.options.connection(),entry=this.entries.get(id);
    if(!connection||!entry||entry.result||this.options.view().marketRecoveryRequired)return;
    const work=this.advance(id,entry,connection,explicit).finally(()=>this.work.delete(id));
    this.work.set(id,work);
    return work;
  }
  private async advance(id:string,entry:Entry,connection:Connection,explicit:boolean){
    const {InMemorySwapStorage}=await import("@satora/swap");this.guard(connection);
    const {original}=entry,storage=new InMemorySwapStorage();await storage.store(original.swap);
    const client=await satoraClient(storage);this.guard(connection);
    if(await this.finalized(entry,connection))return;
    const status=await client.getSwap(id,{updateStorage:false});this.guard(connection);
    if(status.id!==id||status.direction!==original.swap.response.direction||
      !("arkade_vhtlc_address" in status)||status.arkade_vhtlc_address!==original.lockup||
      !("hash_lock" in status)||status.hash_lock.replace(/^0x/,"")!==original.hash)throw new WalletRefusal("Satora returned a different swap.");
    if(original.inbound&&status.direction==="lightning_to_arkade"){
      if((status.status!=="serverfunded"&&status.status!=="clientredeeming")||utc()>=original.refundAt)return;
      const result=await client.claimArkade(id,{destinationAddress:original.address,exactAmountSats:original.quote.amount,waitForVtxoMs:0,
        originalSubmit:entry.submit,originalTxid:entry.submit?financialPSBT(entry.submit.signedArkTx).id:undefined,
        checkpoint:phase=>this.checkpoint(entry,phase,connection)});
      if(result.success)await this.finalized(entry,connection);
    }else if(status.direction==="arkade_to_lightning"&&entry.attempt){
      const funding=entry.attempt.id,lock=status.arkade_vhtlc_address;
      if(!await connection.ordinaryObserved(funding,lock,String(original.quote.gross))){
        if(explicit&&entry.attempt.phase!=="prepared")
          await connection.wallet.resumeOffchainAttempt(this.fundingStore(connection,entry));
        return;
      }
      if(entry.attempt.phase!=="observed")await this.fundingStore(connection,entry).save({...entry.attempt,phase:"observed"});
      const {vtxos}=await connection.wallet.indexerProvider.getVtxos({outpoints:[{txid:funding,vout:0}]});
      const coin=vtxos.find(coin=>coin.txid===funding&&coin.vout===0&&coin.script===original.script&&coin.value===original.quote.gross);
      if(status.status==="serverredeemed"&&status.arkade_fund_txid===funding&&status.arkade_claim_txid&&
        coin?.isSpent&&(coin.arkTxId===status.arkade_claim_txid||coin.spentBy===status.arkade_claim_txid)){
        await this.finish(entry,{status:"paid",txid:status.arkade_claim_txid});return;
      }
      if(explicit&&coin&&!coin.isSpent&&!entry.submit&&utc()>=original.expiresAt){
        const result=await client.refundSwap(id,{destinationAddress:original.address,unilateralOnly:utc()>=original.refundAt,
          checkpoint:phase=>this.checkpoint(entry,phase,connection)});
        if(result.success)await this.finalized(entry,connection);
      }
    }
  }
  private async checkpoint(entry:Entry,phase:Checkpoint,connection:Connection){
    this.guard(connection);
    const {original}=entry,id=original.swap.swapId;
    const request=phase.request as Record<string,unknown>;
    if(phase.phase==="submit"||phase.phase==="cooperative-refund"){
      const body=phase.phase==="cooperative-refund"?(request.request as {body:{ark_tx:string}}).body:undefined;
      const submit=(body?{signedArkTx:body.ark_tx,checkpointTxs:request.privateCheckpoints}:request) as Request;
      const tx=financialPSBT(submit.signedArkTx),output=tx.getOutput(0),anchor=tx.getOutput(1);
      const amount=original.inbound?original.quote.amount:original.quote.gross;
      const inputs=selectedInputs(submit);
      if(tx.outputsLength!==2||!output.script||hex(output.script)!==hex(ArkAddress.decode(original.address).pkScript)||
        output.amount!==BigInt(amount)||!anchor.script||hex(anchor.script)!==hex(P2A.script)||anchor.amount!==P2A.amount||
        !inputs.length||inputs.some(input=>input.script!==original.script)||
        inputs.reduce((sum,input)=>sum+input.value,0n)!==BigInt(amount)||
        !original.inbound&&(inputs.length!==1||inputs[0].txid!==entry.attempt?.id||inputs[0].vout!==0))
        throw new WalletRefusal("Satora claim or refund differs from the exact reviewed swap.");
      if(phase.phase==="submit"){
        if(entry.submit&&!sameRecoveryValue(entry.submit,submit))throw new WalletRefusal("Continue the original signed Satora attempt.");
        await this.save(id,"submit",submit);entry.submit=submit;
      }
    }
    if(phase.phase==="finalize"){
      const final=request as NonNullable<Entry["finalize"]>;
      if(!entry.submit||financialPSBT(entry.submit.signedArkTx).id!==final.arkTxid||
        !sameRecoveryValue(entry.submit.checkpointTxs.map(tx=>financialPSBT(tx).id).sort(),final.finalCheckpointTxs.map(tx=>financialPSBT(tx).id).sort()))
        throw new WalletRefusal("Satora finalization differs from the saved transaction.");
      await this.save(id,"finalize",final);entry.finalize=final;
    }
    if(phase.phase==="pending-proof"||phase.phase==="cooperative-refund"||phase.phase==="cooperative-response")
      await this.save(id,recoveryDigest({phase:phase.phase,request}),request);
    this.guard(connection);
    if(original.inbound&&phase.phase!=="finalize"&&utc()>=original.refundAt)
      throw new WalletRefusal("The Satora claim window closed while signing.");
    this.publish(entry);
  }
}
