import {sha256} from "@noble/hashes/sha2.js";
import {measured,retainServiceAttempt} from "./recovery-store";
import {coordinator,digest,savedServiceAttempt} from "../service";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { components } from "../api.gen";
import { COORDINATOR, NETWORK, hex } from "../protocol";
import type { WalletKeys } from "./keys";
import { recoveryDigest } from "./recovery";
import type {FinancialJournal} from "./financial";
import type {PendingTx, Submit} from "./psbt";
import {serviceTiming} from "./timings";
import {FinancialPending,ProviderConfirmationRequired,type WalletState} from "./types";
import {signTrade} from "./keys";
import {coordinatorRecovery,verifyCoordinatorReceipt} from "./coordinator-recovery";
import type {RecoveryBundle} from "./recovery";

type WriterCommand = components["schemas"]["WriterCommand"];
type WriterState = components["schemas"]["WriterState"];
type WriterRequest =
  | {operation:"writer"; body:components["schemas"]["SignedWriterCommand"]}
  | {operation:"execute"; body:components["schemas"]["WriterExecution"]; event:string};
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
  private readonly publicKey:string;
  private view:WalletState["writer"];
  private timer:ReturnType<typeof setTimeout>|undefined;
  private closed=false;
  private cleared=new Set<string>();
  private clearing:Promise<void>|undefined;
  private reconciled?:{operation:string;order:number;state:WriterState};
  private requested=false;
  private requestOrder=0;
  private acceptedOrder=0;

  constructor(private readonly keys:WalletKeys,private readonly options:WriterOptions={}) {
    this.device=options.device?.slice()??crypto.getRandomValues(new Uint8Array(32));
    this.publicKey=hex(ed25519.getPublicKey(this.device));
  }
  owns(state: WriterState) {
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
    const authorize=()=>{guard();beforeSend?.();};
    guard();
    // Transport interruptions retry the exact signed command. A semantic
    // conflict needs a new explicit action, never an automatic device takeover.
    let response: import("../service").ServiceResponse | undefined;
    const {operation,body}=request;
    const channel=await (this.options.access??coordinator)(),transport=channel.prepare(operation,body);
    const missingReply=()=>operation==="execute"
      ? Object.assign(new ProviderConfirmationRequired(),{code:"writer_unavailable"})
      : new Error("The trade service is unavailable. This saved operation is retained.");
    if(request.operation==="execute"){
      const {operation_id,phase}=request.body.authorization.command;
      await retainServiceAttempt(this.keys.accountID,`financial:${operation_id}:${phase}`,request.event,savedServiceAttempt(transport));
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      // A retry may be the first disclosure. Check authority on each transmission.
      authorize();
      try {
        const started=performance.now();
        response=await measured(this.keys.accountID,"service","writer reply "+operation,()=>channel.send(transport,AbortSignal.timeout(20_000),authorize));
        serviceTiming(response,performance.now()-started);
        break;
      } catch {
        if (attempt === 1) throw missingReply();
      }
    }
    let result;
    try { result = JSON.parse(response!.payload); }
    catch { throw missingReply(); }
    if (!result || typeof result!=="object" || Array.isArray(result)) throw missingReply();
    if (response!.status>=400) {
      const error=result.code==="financial_uncertain"
        ? new ProviderConfirmationRequired()
        : result.code==="financial_not_started"
        ? new FinancialPending("This payment step hasn’t been sent. You can retry the saved step.")
        : new Error(`Writer coordination: ${typeof result.message === "string" ? result.message : "the request was rejected."}`);
      throw Object.assign(error,{code:result.code});
    }
    guard();
    // Submission success proves this operation was fenced. Local observation
    // cannot make new spending ready before a newer coordinator status clears it.
    if(request.operation!=="execute")return result;
    verifyCoordinatorReceipt(request.body.recovery,response!.recovery??null);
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
  dispatchFence(operation?:string,minRemainingMs=0){
    const view=this.view;
    if(this.closed||!view?.owned||(view.operationID?view.operationID!==operation:Date.parse(view.expiresAt)<=Date.now()+minRemainingMs))return;
    return view.fence;
  }
  async command(action:"status"|"claim"|"release"|"resume"|"reconcile"|"cancel",expectedFence:string,operationID="",phase:WriterCommand["phase"]="",digest="") {
    const order=++this.requestOrder;
    const result:WriterState=await this.post({operation:"writer",body:this.signed(action,expectedFence,operationID,phase,digest)});
    if(!this.options.scope&&result.active_operation)
      throw Object.assign(new Error("Writer coordination: The device reported an unexpected active transaction. Check device status before continuing."),{code:"writer_uncertain"});
    if((action==="cancel"||action==="reconcile")&&operationID)this.cleared.add(operationID);
    // A held idle status must not replace a newer active fence with the same
    // fence number. Dispatch still rechecks authority under the database lock.
    // A lookup started later can observe the old fence before claim commits.
    // The committed higher fence wins; request order still protects same-fence
    // active operations from delayed idle replies.
    if(order>=this.acceptedOrder||this.view&&BigInt(result.fence)>BigInt(this.view.fence)){
      this.acceptedOrder=Math.max(order,this.acceptedOrder);this.accept(result);
      if(action==="reconcile"&&operationID&&order===this.requestOrder&&!result.active_operation)
        this.reconciled={operation:operationID,order,state:result};
    }
    return result;
  }
  status() {
    return this.command("status", "0");
  }
  async claim(state?:WriterState) {
    state ??= await this.status();
    return this.command("claim", state.fence);
  }
  async release() {
    const state = await this.status();
    return this.command("release", state.fence);
  }
  execute(expectedFence:string,operationID:string,phase:"submit"|"finalize",request:Submit|{arkTxid:string;finalCheckpointTxs:string[]},bundle:RecoveryBundle|undefined,beforeSend?:()=>void) {
    // One request performs the current-fence check and SDK call under the same
    // coordinator lock. A delayed reply or metadata receipt grants no authority.
    const {scope}=this.options;
    if(!scope||!bundle)throw new Error("Save the exact trade phase and bind its authority before dispatch.");
    const payload=JSON.stringify(request),requestDigest=digest(payload);
    const recovery=coordinatorRecovery(this.keys,scope.authority,{trade_id:scope.trade_id,generation:scope.generation,
      operation_id:operationID,phase,request_digest:requestDigest},bundle);
    const authorization=this.signed("dispatch",expectedFence,operationID,phase,requestDigest);
    return this.post({operation:"execute",body:{authorization,payload,recovery},event:bundle.event.id},beforeSend) as Promise<PendingTx>;
  }
  archiveAuthorization(){return this.signed("archive","0");}
  archive(after=""){
    return this.post({operation:"writer",body:this.signed("archive","0",after)}) as Promise<import("../api.gen").components["schemas"]["CoordinatorArchive"]>;
  }
  private accept(result:WriterState){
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
  unavailable(){clearTimeout(this.timer);this.view=undefined;if(!this.closed)this.options.publish?.(undefined);}
  close(){this.closed=true;clearTimeout(this.timer);this.cleared.clear();this.device.fill(0);}
  async waitReconcile(){if(this.clearing)await this.clearing;}
  takeReconciled(operation:string){
    const result=this.reconciled;
    if(this.closed||result?.operation!==operation||result.order!==this.requestOrder||this.view?.fence!==result.state.fence)return;
    this.reconciled=undefined;
    return result.state;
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
      const terms=submit?.stage==="submit"?(submit.funding??submit.payment):undefined;
      return terms?.member.id===scope.trade_id&&terms.member.generation===scope.generation;
    });
    if(!completed.length)return;
    const current=()=>!this.closed&&this.options.journal?.()===journal;
    this.clearing=(async()=>{
      const known=this.view?.owned&&this.view.operationID&&completed.some(op=>op.id===this.view!.operationID)
        ? {fence:this.view.fence,active_operation:this.view.operationID}
        : undefined;
      const status=known??await this.status();if(!current())return;
      for(const operation of completed)if(operation.id!==status.active_operation)this.cleared.add(operation.id);
      if(!completed.some(op=>op.id===status.active_operation))return;
      const id=status.active_operation;
      const saved=await journal.saved(id,"submit");
      if(!current()||saved?.stage!=="submit")return;
      try{
        await this.command("reconcile",status.fence,id,"submit",recoveryDigest(saved.request));
        if(current())this.cleared.add(id);
      }catch(error){
        if(!current()||(error as {code?:string})?.code!=="writer_stale")throw error;
        // Another device may have completed this same observed operation after
        // our status read. Refresh display state once; issue no new authority.
        const latest=await this.status();
        if(current()&&latest.active_operation!==id)this.cleared.add(id);
      }
    })().catch(()=>{ /* Exact observation remains visible; explicit checking can retry. */ })
      .finally(()=>{
        this.clearing=undefined;
        if(this.closed)return;
        if(this.requested)this.reconcile();
      });
  }
}
