import {sha256} from "@noble/hashes/sha2.js";
import {measured,retainServiceAttempt} from "./recovery-store";
import {coordinator,digest,ServiceError} from "../service";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { components } from "../api.gen";
import { TradeValidationError, COORDINATOR, NETWORK, hex } from "../protocol";
import type { WalletKeys } from "./keys";
import { recoveryDigest } from "./recovery";
import type {FinancialJournal,SubmitRecord} from "./financial";
import type {PendingTx, Submit} from "./psbt";
import {serviceTiming} from "./timings";
import {FinancialPending,ProviderConfirmationRequired,WalletRefusal,type WalletState} from "./types";
import {signTrade} from "./keys";
import {coordinatorRecovery,verifyCoordinatorReceipt} from "./coordinator-recovery";
import type {RecoveryBundle} from "./recovery";

type WriterCommand = components["schemas"]["WriterCommand"];
type WriterState = components["schemas"]["WriterState"];
export type TradeWriterMode="fresh"|"take";
const leaseMarginMs=90_000;
type SignedTradeCommand=components["schemas"]["SignedTradeCommand"];
type WriterReceipts=components["schemas"]["WriterReceipts"];
export type ReservationAuthorization={
  commands:{preparation:SignedTradeCommand;completion?:SignedTradeCommand};
  receive:(receipts:WriterReceipts)=>Promise<PendingTx>;
  refused:(error:ServiceError,attempt:{id:string;digest:string})=>Promise<never>;
};
export type FinalizationAuthorization={
  commands:{preparation?:SignedTradeCommand;completion:SignedTradeCommand};
  receive:(receipts:WriterReceipts)=>Promise<void>;
};
type WriterRequest =
  | {operation:"writer"; body:components["schemas"]["SignedWriterCommand"]; probe?:AbortSignal}
  | {operation:"execute"; body:components["schemas"]["WriterExecution"]; event:string; refused?:ReservationAuthorization["refused"]};
export const writerBytes = (c: WriterCommand) =>
  new TextEncoder().encode(
    JSON.stringify([
      "arket.writer.v2",
      c.network,
      c.coordinator,
      c.key,
      c.device,
      c.command_id,
      c.action,
      c.expected_fence,
      c.operation_id,
      c.phase,
      c.digest,
      c.scope?.trade_id??"",c.scope?.generation??"",c.scope?.actor??"",
    ]),
  );
type WriterOptions={
  device?:Uint8Array;
  scope?:NonNullable<WriterCommand["scope"]>&{authority:string};
  journal?:()=>FinancialJournal|undefined;
  publish?:(view:WalletState["writer"])=>void;
  access?:()=>Promise<import("../service").ServiceAccess>;
};

// The coordinator owns authority. This session signs requests and tracks
// the latest observed lease for one device and optional trade generation.
export class WriterSession {
  private readonly device:Uint8Array;
  readonly publicKey:string;
  private view:WalletState["writer"];
  private timer:ReturnType<typeof setTimeout>|undefined;
  private closed=false;
  private cleared=new Set<string>();
  private clearing:Promise<void>|undefined;
  private reconciled?:{operation:string;order:number;state:WriterState};
  private releaseStatus?:{operation:string;journal:FinancialJournal;order:number;fence:string;at:number};
  private requested=false;
  private requestOrder=0;
  private acceptedOrder=0;

  constructor(private readonly keys:WalletKeys,private readonly options:WriterOptions={}) {
    this.device=options.device?.slice()??crypto.getRandomValues(new Uint8Array(32));
    this.publicKey=hex(ed25519.getPublicKey(this.device));
  }
  private owns(state: WriterState) {
    return state.device === this.publicKey;
  }
  private signed(
    action: WriterCommand["action"],
    expectedFence: string,
    operationID = "",
    phase: WriterCommand["phase"] = "",
    digest = "",
  ) {
    const {scope}=this.options;
    const command: WriterCommand = {
      network: NETWORK,
      coordinator: COORDINATOR,
      key: this.keys.coordinationPublicKey,
      device: this.publicKey,
      command_id: crypto.randomUUID(),
      action,
      expected_fence: expectedFence,
      operation_id: operationID,
      phase,
      digest,
      ...(scope?{scope:{trade_id:scope.trade_id,generation:scope.generation,actor:scope.actor}}:{}),
    };
    if(action==="dispatch"){
      const id=hex(sha256(writerBytes({...command,command_id:""})));
      command.command_id=`${id.slice(0,8)}-${id.slice(8,12)}-${id.slice(12,16)}-${id.slice(16,20)}-${id.slice(20,32)}`;
    }
    const bytes = writerBytes(command);
    return {
      command,
      coordination_signature: hex(ed25519.sign(bytes, this.keys.coordination)),
      device_signature: hex(ed25519.sign(bytes, this.device)),
      ...(scope?{actor_signature:signTrade(bytes,this.keys,scope.trade_id)}:{}),
    };
  }
  private async post(request:WriterRequest,beforeSend?:()=>void) {
    const guard=()=>{if(this.closed)throw new Error("Writer coordination: wallet session changed.");};
    const probe=request.operation==="writer"?request.probe:undefined;
    const authorize=()=>{guard();probe?.throwIfAborted();beforeSend?.();};
    guard();
    // Transport interruptions retry the exact signed command. A semantic
    // conflict needs a new explicit action, never an automatic device takeover.
    const {operation,body}=request;
    const channel=await (this.options.access??coordinator)();
    // A status lookup with no reply must stay uncoded. Independent Bitcoin
    // recovery treats a coordinator refusal code as a reason to stop offline.
    const missingReply=()=>operation==="execute"
      ? Object.assign(new ProviderConfirmationRequired(),{code:"writer_unavailable"})
      : new WalletRefusal("The trade service is unavailable. This saved operation is retained.");
    const response=await channel.withAttempt(operation,body,async(send,snapshot)=>{
      if(request.operation==="execute"){
        const {operation_id,phase}=request.body.authorization.command;
        await retainServiceAttempt(this.keys.accountID,`financial:${operation_id}:${phase}`,request.event,snapshot());
      }
      for(let attempt=0;attempt<(probe?1:2);attempt++){
        // A retry may be the first disclosure. Check authority on each transmission.
        authorize();
        const started=performance.now();
        try{
          const timeout=AbortSignal.timeout(20_000);
          const reply=await measured(this.keys.accountID,"service","writer reply "+operation,
            ()=>send(probe?AbortSignal.any([probe,timeout]):timeout,authorize));
          serviceTiming(reply,performance.now()-started);
          return reply;
        }catch{ /* Retry this exact attempt once on transport failure. */ }
      }
      throw missingReply();
    });
    let result;
    try { result = JSON.parse(response.payload); }
    catch { throw missingReply(); }
    if (!result || typeof result!=="object" || Array.isArray(result)) throw missingReply();
    if (response.status>=400) {
      // Only a coordinator reply bound to this exact execute request may
      // retire the maker's attempted submission. A lost reply stays fenced.
      if(request.operation==="execute"&&request.refused&&response.status===409&&
        ["standing_admission","draft_expired","revision_changed"].includes(result.code))
        return request.refused(new ServiceError(response.status,result.code,result.message),{id:response.id,digest:digest(JSON.stringify(body))});
      const error=result.code==="financial_uncertain"
        ? new ProviderConfirmationRequired()
        : result.code==="financial_not_started"
        ? new FinancialPending("This payment step hasn’t been sent. You can retry the saved step.")
        : new ServiceError(response.status,result.code,`Writer coordination: ${typeof result.message === "string" ? result.message : "the request was rejected."}`);
      throw Object.assign(error,{code:result.code});
    }
    guard();
    // Submission success proves this operation was fenced. Local observation
    // cannot make new spending ready before a newer coordinator status clears it.
    if(request.operation!=="execute")return result;
    verifyCoordinatorReceipt(request.body.recovery,response.recovery??null);
    const {phase,expected_fence,operation_id}=request.body.authorization.command;
    if(phase==="submit"&&this.view?.owned&&this.view.fence===expected_fence&&!this.cleared.has(operation_id)&&
      (!this.view.operationID||this.view.operationID===operation_id)){
      // Requests issued before this acknowledgement can still contain an idle
      // snapshot taken before dispatch, regardless of their HTTP start order.
      this.acceptedOrder=++this.requestOrder;
      this.view={...this.view,operationID:operation_id};
      this.options.publish?.(this.view);
    }
    return result;
  }
  dispatchFence(operation?:string){
    return this.fence(operation,0);
  }
  private fence(operation:string|undefined,margin:number){
    const view=this.view;
    if(this.closed||!view?.owned||(view.operationID?view.operationID!==operation:Date.parse(view.expiresAt)<=Date.now()+margin))return;
    return view.fence;
  }
  private current(journal:FinancialJournal){
    return !this.closed&&this.options.journal?.()===journal;
  }
  private matches(status:Pick<WriterState,"fence"|"expires_at"|"active_operation">){
    return this.view?.fence===status.fence&&this.view.expiresAt===status.expires_at&&
      (this.view.operationID??"")===status.active_operation;
  }
  private inScope(submit:SubmitRecord){
    const {member}=submit.funding??submit.payment,scope=this.options.scope;
    return !!scope&&submit.protocol==="arket.market.v1"&&member.id===scope.trade_id&&member.generation===scope.generation;
  }
  // Reconciliation clears an observed operation. A concurrent completion can
  // change its fence, in which case only a fresh status can describe the result.
  private async clearObserved(journal:FinancialJournal,fence:string,id:string,request:Submit){
    try{
      return await this.command("reconcile",fence,id,"submit",recoveryDigest(request));
    }catch(error){
      if(!this.current(journal)||(error as {code?:string})?.code!=="writer_stale")throw error;
      return this.status();
    }
  }
  // The caller verifies the storage receipt before returning the claim reply.
  // A retry with saved consent must recover the actual fence, never speculate.
  async prepareTake(operation:string,fresh:boolean,prepare:(
    claim?:components["schemas"]["SignedWriterCommand"]
  )=>Promise<components["schemas"]["TakePreparation"]>){
    const journal=this.options.journal?.();
    if(!journal||!this.options.scope)return false;
    await this.waitReconcile();
    if(!this.current(journal))return false;
    if(!fresh||this.view){
      await prepare();
      return this.current(journal)&&this.acquire(operation);
    }
    const order=++this.requestOrder;
    const {writer,writerError}=await prepare(this.signed("claim","0"));
    await this.waitReconcile();
    if(!this.current(journal))return false;
    if(writerError&&!writer){
      if(writerError.code==="writer_stale")return this.acquire(operation);
      throw new ServiceError(409,writerError.code,`Writer coordination: ${writerError.message}`);
    }
    if(!writer||writerError||writer.fence!=="1"||!this.owns(writer)||writer.active_operation!==""||
      !(Date.parse(writer.expires_at)>Date.now()))return false;
    this.accept(writer,order);
    return this.matches(writer)&&!!this.dispatchFence(operation);
  }
  // Overlap only a cold device lookup with release consent. Keep its response
  // private until the caller verifies the exact seller receipt. No lease is
  // claimed, resumed or published by starting or accepting this lookup.
  prepareRelease(operation:string){
    const journal=this.options.journal?.();
    if(!operation||!journal||!this.options.scope||this.closed||this.clearing||this.view)return;
    const order=++this.requestOrder,abort=new AbortController();
    // This lookup can only use the time already spent obtaining consent.
    // If it loses that race, acquire() takes its normal path without waiting.
    let idle:{fence:string;at:number}|undefined;
    void this.post({operation:"writer",body:this.signed("status","0"),probe:abort.signal}).then((state:WriterState)=>{
      // An idle lease on this device can be renewed at its exact fence.
      // Active work and another live device still require normal resolution.
      if(!state.active_operation&&(!state.device||this.owns(state)||Date.parse(state.expires_at)<=Date.now()))
        idle={fence:state.fence,at:Date.now()};
    }).catch(()=>{});
    return (approved:boolean)=>{
      abort.abort();
      if(approved&&idle&&this.current(journal)&&this.requestOrder===order&&!this.view)
        this.releaseStatus={operation,journal,order,...idle};
    };
  }
  // The margin applies when starting work. An active operation can
  // continue under its exact dispatch fence.
  async acquire(operation?:string,mode?:TradeWriterMode){
    const release=this.releaseStatus;
    this.releaseStatus=undefined;
    const journal=this.options.journal?.();
    if(!journal||!this.options.scope)return false;
    await this.waitReconcile();
    if(!this.current(journal))return false;
    if(mode!=="take"&&this.fence(operation,leaseMarginMs))return true;
    // A short or released idle lease already identifies the fence to claim.
    // Ownership is decided under the coordinator lock. A stale fence or an
    // intervening operation stops this pass, including after a local release.
    const view=this.view;
    let idle=mode!=="take"&&view&&!view.operationID&&(view.owned||Date.parse(view.expiresAt)<=Date.now())?view.fence:undefined;
    if(!mode&&!view&&release&&release.operation===operation&&release.journal===journal&&release.order===this.requestOrder){
      const age=Date.now()-release.at;
      if(age>=0&&age<2_000)idle=release.fence;
    }
    if(idle!==undefined){
      try{
        const renewed=await this.command("claim",idle);
        return this.current(journal)&&this.matches(renewed)&&!!this.dispatchFence(operation);
      }catch(error){
        if(this.view===view)this.unavailable();
        throw error;
      }
    }
    // A new contribution normally has no writer yet. Only this speculative
    // claim can fall back to reading an existing fence.
    if(mode==="fresh"){
      try{
        await this.command("claim","0");
        return this.current(journal)&&!!this.dispatchFence(operation);
      }catch(error){
        if(!this.current(journal)||(error as {code?:string}).code!=="writer_stale")throw error;
      }
    }
    let status=await this.status();
    if(!this.current(journal)||!this.matches(status))return false;
    const id=status.active_operation;
    if(id){
      if(mode==="take"&&id!==operation)return false;
      if(mode==="take"&&this.dispatchFence(operation))return true;
      const [observed,submit]=await Promise.all([journal.saved(id,"observed"),journal.saved(id,"submit")]);
      if(!this.current(journal)||!this.matches(status))return false;
      if(submit?.stage==="submit"&&this.inScope(submit)){
        if(observed?.stage==="observed"&&observed.arkTxid===id){
          status=await this.clearObserved(journal,status.fence,id,submit.request);
          if(!this.current(journal)||!this.matches(status))return false;
        }else if(id===operation&&!this.owns(status)&&Date.parse(status.expires_at)<=Date.now()){
          await this.command("resume",status.fence,id,"submit",recoveryDigest(submit.request));
          return this.current(journal)&&!!this.dispatchFence(operation);
        }
      }
    }
    if(!status.active_operation&&!this.fence(operation,leaseMarginMs)){
      if(status.device&&!this.owns(status)&&Date.parse(status.expires_at)>Date.now())return false;
      await this.command("claim",status.fence);
    }
    return this.current(journal)&&!!this.dispatchFence(operation);
  }
  async command(action:"status"|"claim"|"release"|"resume"|"reconcile"|"cancel",expectedFence:string,operationID="",phase:WriterCommand["phase"]="",digest="") {
    const order=++this.requestOrder;
    const result:WriterState=await this.post({operation:"writer",body:this.signed(action,expectedFence,operationID,phase,digest)});
    if(!this.options.scope&&result.active_operation)
      throw Object.assign(new Error("Writer coordination: The device reported an unexpected active transaction. Check device status before continuing."),{code:"writer_uncertain"});
    if((action==="cancel"||action==="reconcile")&&operationID)this.cleared.add(operationID);
    this.accept(result,order);
    if(action==="reconcile"&&operationID&&order===this.requestOrder&&!result.active_operation)
      this.reconciled={operation:operationID,order,state:result};
    return result;
  }
  status() {
    return this.command("status", "0");
  }
  async claim() {
    const state=await this.status();
    return this.command("claim", state.fence);
  }
  async release() {
    const state = await this.status();
    return this.command("release", state.fence);
  }
  execute(expectedFence:string,operationID:string,phase:"submit",request:Submit,bundle:RecoveryBundle|undefined,beforeSend?:()=>void,reservation?:ReservationAuthorization):Promise<PendingTx>;
  execute(expectedFence:string,operationID:string,phase:"finalize",request:{arkTxid:string;finalCheckpointTxs:string[]},bundle:RecoveryBundle|undefined,beforeSend?:()=>void,completion?:FinalizationAuthorization):Promise<void>;
  execute(expectedFence:string,operationID:string,phase:"submit"|"finalize",request:Submit|{arkTxid:string;finalCheckpointTxs:string[]},bundle:RecoveryBundle|undefined,beforeSend?:()=>void,handoff?:ReservationAuthorization|FinalizationAuthorization) {
    // One request performs the current-fence check and SDK call under the same
    // coordinator lock. A delayed reply or metadata receipt grants no authority.
    const {scope}=this.options;
    if(!scope||!bundle)throw new TradeValidationError("Save the exact trade phase and bind its authority before dispatch.");
    const payload=JSON.stringify(request),requestDigest=digest(payload);
    const recovery=coordinatorRecovery(this.keys,scope.authority,{trade_id:scope.trade_id,generation:scope.generation,
      operation_id:operationID,phase,request_digest:requestDigest},bundle);
    const authorization=this.signed("dispatch",expectedFence,operationID,phase,requestDigest);
    const response=this.post({operation:"execute",body:{authorization,payload,recovery,...handoff?.commands},event:bundle.event.id,
      refused:handoff&&"refused" in handoff?handoff.refused:undefined},beforeSend);
    return handoff?response.then<PendingTx|void>(result=>handoff.receive(result)):response;
  }
  archiveAuthorization(){return this.signed("archive","0");}
  archive(after=""){
    return this.post({operation:"writer",body:this.signed("archive","0",after)}) as Promise<import("../api.gen").components["schemas"]["CoordinatorArchive"]>;
  }
  private accept(result:WriterState,order:number){
    // A later lookup may see the old fence before a claim commits. Higher
    // fences win, but delayed idle replies cannot overwrite same-fence work.
    if(order<this.acceptedOrder&&(!this.view||BigInt(result.fence)<=BigInt(this.view.fence)))return;
    this.acceptedOrder=Math.max(order,this.acceptedOrder);
    if(this.view&&BigInt(result.fence)<BigInt(this.view.fence))return;
    if(result.active_operation&&this.cleared.has(result.active_operation))return;
    if(this.view&&(this.view.fence!==result.fence||this.view.owned!==this.owns(result)))this.options.journal?.()?.invalidateFinalize();
    const live=Date.parse(result.expires_at)>Date.now();
    this.view={owned:this.owns(result)&&(live||result.active_operation!==""),fence:result.fence,
      expiresAt:result.expires_at,operationID:result.active_operation||undefined,leaseExpired:!live};
    this.options.publish?.(this.view);this.checkLease();
  }
  checkLease(){
    clearTimeout(this.timer);
    if(this.closed||!this.options.publish||!this.view?.owned)return;
    const remaining=Date.parse(this.view.expiresAt)-Date.now();
    if(remaining>0){this.timer=setTimeout(()=>this.checkLease(),remaining);return;}
    if(this.view.leaseExpired)return;
    this.view={...this.view,leaseExpired:true};this.options.publish?.(this.view);
  }
  unavailable(){clearTimeout(this.timer);this.releaseStatus=undefined;this.view=undefined;if(!this.closed)this.options.publish?.(undefined);}
  close(){this.closed=true;clearTimeout(this.timer);this.releaseStatus=undefined;this.cleared.clear();this.device.fill(0);}
  async waitReconcile(){if(this.clearing)await this.clearing;}
  private takeReconciled(operation:string){
    const result=this.reconciled;
    if(this.closed||result?.operation!==operation||result.order!==this.requestOrder||this.view?.fence!==result.state.fence)return;
    this.reconciled=undefined;
    return result.state;
  }
  // A winning take may release its idle lease. A losing take can still use
  // that lease for its return. Never release a later operation's fence.
  async observedTake(operation:string,request:Submit){
    const journal=this.options.journal?.();
    if(!journal||!this.options.scope)return;
    await this.waitReconcile();
    if(!this.current(journal))return;
    let status=this.takeReconciled(operation)??await this.status();
    if(!this.current(journal)||!this.matches(status))return;
    if(status.active_operation===operation)
      status=await this.clearObserved(journal,status.fence,operation,request);
    const idle=()=>this.current(journal)&&this.matches(status)&&this.dispatchFence()===status.fence;
    if(idle())return async()=>{if(idle())await this.command("release",status.fence);};
  }
  // One bounded administrative pass, independent of the financial queue. A
  // journal replacement requests another pass rather than borrowing old results.
  reconcile(){
    const scope=this.options.scope;
    if(this.closed||!scope)return;
    if(this.clearing){this.requested=true;return;}
    this.requested=false;
    const journal=this.options.journal?.();if(!journal)return;
    const completed=[...journal.operations.values()].filter(op=>{
      if(!op.stages.has("observed")||this.cleared.has(op.id))return false;
      const submit=op.stages.get("submit");
      return submit?.stage==="submit"&&this.inScope(submit);
    });
    if(!completed.length)return;
    const current=()=>this.current(journal);
    this.clearing=(async()=>{
      const view=this.view;
      const status=view?.owned&&view.operationID&&completed.some(op=>op.id===view.operationID)
        ? {fence:view.fence,active_operation:view.operationID,expires_at:view.expiresAt}
        : await this.status();
      if(!current()||!this.matches(status))return;
      for(const operation of completed)if(operation.id!==status.active_operation)this.cleared.add(operation.id);
      if(!completed.some(op=>op.id===status.active_operation))return;
      const id=status.active_operation;
      const saved=await journal.saved(id,"submit");
      if(!current()||!this.matches(status)||saved?.stage!=="submit"||!this.inScope(saved))return;
      const latest=await this.clearObserved(journal,status.fence,id,saved.request);
      if(current()&&latest.active_operation!==id)this.cleared.add(id);
    })().catch(()=>{ /* Exact observation remains visible; explicit checking can retry. */ })
      .finally(()=>{
        this.clearing=undefined;
        if(this.closed)return;
        if(this.requested)this.reconcile();
      });
  }
}
