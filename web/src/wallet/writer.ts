import {sha256} from "@noble/hashes/sha2.js";
import {measured,retainServiceAttempt} from "./recovery-store";
import {coordinator,savedServiceAttempt} from "../service";
import { ed25519 } from "@noble/curves/ed25519.js";
import type { components } from "../api.gen";
import { COORDINATOR, NETWORK, hex } from "../protocol";
import type { WalletKeys } from "./keys";
import { recoveryDigest } from "./recovery-store";
import type {FinancialJournal} from "./financial";
import type {PendingTx, Submit} from "./psbt";
import type { BatchRequest } from "./boarding";
import {serviceTiming} from "./timings";
import {FinancialPending,ProviderConfirmationRequired,type WalletState} from "./types";
import {signTrade} from "./keys";
import {coordinatorRecovery,verifyCoordinatorReceipt,type CoordinatorRecovery} from "./coordinator-recovery";
import type {RecoveryBundle} from "./recovery";

export type WriterCommand = components["schemas"]["WriterCommand"];
export type WriterState = components["schemas"]["WriterState"];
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
export class WriterClient {
  private readonly device:Uint8Array;
  private readonly publicKey:string;
  constructor(private readonly keys: WalletKeys,protected readonly scope?:NonNullable<WriterCommand["scope"]>&{authority:string},device?:Uint8Array) {
    this.device=device?.slice()??crypto.getRandomValues(new Uint8Array(32));
    this.publicKey=hex(ed25519.getPublicKey(this.device));
  }
  close(){this.device.fill(0);}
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
      ...(this.scope?{scope:{trade_id:this.scope.trade_id,generation:this.scope.generation,actor:this.scope.actor}}:{}),
    };
    if(action==="dispatch"||action==="receipt"){
      const id=hex(sha256(writerBytes({...command,command_id:""})));
      command.command_id=`${id.slice(0,8)}-${id.slice(8,12)}-${id.slice(12,16)}-${id.slice(16,20)}-${id.slice(20,32)}`;
    }
    const bytes = writerBytes(command);
    return {
      command,
      coordination_signature: hex(ed25519.sign(bytes, this.keys.coordination)),
      device_signature: hex(ed25519.sign(bytes, this.device)),
      ...(this.scope?{actor_signature:signTrade(bytes,this.keys,this.scope.trade_id)}:{}),
    };
  }
  protected channel(){return coordinator() as Promise<import("../service").ServiceAccess>;}
  protected async post(operation:"writer"|"execute",body:string,beforeSend?:()=>void,_intent?:{id:string;fence:string},durable?:{entity:string;event:string}) {
    // Transport interruptions retry the exact signed command. A semantic
    // conflict needs a new explicit action, never an automatic device takeover.
    let response: import("../service").ServiceResponse | undefined;
    const request=JSON.parse(body);
    const channel=await this.channel(),transport=channel.prepare(operation,request);
    const missingReply=()=>operation==="execute"
      ? Object.assign(new ProviderConfirmationRequired(),{code:"writer_unavailable"})
      : new Error("The trade service is unavailable. This saved operation is retained.");
    if(durable)await retainServiceAttempt(this.keys.accountID,durable.entity,durable.event,savedServiceAttempt(transport));
    for (let attempt = 0; attempt < 2; attempt++) {
      // A retry may be the first disclosure. Check authority on each transmission.
      beforeSend?.();
      try {
        const started=performance.now();
        response=await measured(this.keys.accountID,"service","writer reply "+operation,()=>channel.send(transport,AbortSignal.timeout(20_000),beforeSend));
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
    const recovery=(request as {recovery?:CoordinatorRecovery}).recovery;
    if(recovery)verifyCoordinatorReceipt(recovery,response!.recovery??null);
    return result;
  }
  command(action:WriterCommand["action"],expectedFence:string,operationID="",phase:WriterCommand["phase"]="",digest="") {
    return this.post("writer",JSON.stringify(this.signed(action,expectedFence,operationID,phase,digest))) as Promise<WriterState>;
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
  execute(expectedFence:string,operationID:string,phase:"submit"|"finalize",request:Submit|{arkTxid:string;finalCheckpointTxs:string[]},beforeSend?:()=>void,receipt=false,bundle?:RecoveryBundle) {
    // One request performs the current-fence check and SDK call under the same
    // coordinator lock. A delayed reply or metadata receipt grants no authority.
    if(this.scope&&!bundle)throw new Error("Save the exact trade phase before dispatch.");
    const recovery=this.scope&&bundle?coordinatorRecovery(this.keys,this.scope.authority,{trade_id:this.scope.trade_id,generation:this.scope.generation,
      operation_id:operationID,phase,request_digest:recoveryDigest(request)},bundle):undefined;
    return this.post("execute",JSON.stringify({
      authorization:this.signed(receipt?"receipt":"dispatch",expectedFence,operationID,phase,recoveryDigest(request)),
      payload:JSON.stringify(request),
      ...(recovery?{recovery}:{}),
    }),beforeSend,!receipt&&phase==="submit"?{id:operationID,fence:expectedFence}:undefined,bundle?{entity:`financial:${operationID}:${phase}`,event:bundle.event.id}:undefined) as Promise<PendingTx>;
  }
  archiveAuthorization(){return this.signed("archive","0");}
  archive(after=""){
    return this.post("writer",JSON.stringify(this.signed("archive","0",after))) as Promise<import("../api.gen").components["schemas"]["CoordinatorArchive"]>;
  }
  async recover(action: "reconcile" | "resume" | "cancel", operationID: string,
    request: Submit|BatchRequest) {
    const current = await this.status();
    // The exact effect can already have cleared its fence before a lost UI
    // reply/reload. Reconciliation of an idle writer changes no authority.
    if(action==="reconcile"&&!current.active_operation)return current;
    const intent = JSON.stringify(request);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(intent)));
    return this.command(action, current.fence, operationID, "submit", hex(hash));
  }
}

// Local lease/observation state belongs to this device session. Coordinator
// dispatch still owns authority; this projection cannot clear a remote fence.
export class WriterSession extends WriterClient {
  private view:WalletState["writer"];
  private timer:ReturnType<typeof setTimeout>|undefined;
  private closed=false;
  private cleared=new Set<string>();
  private clearing:Promise<void>|undefined;
  private reconciled?:{operation:string;order:number;state:WriterState};
  private requested=false;
  private requestOrder=0;
  private acceptedOrder=0;
  constructor(keys:WalletKeys,private readonly journal:()=>FinancialJournal|undefined,
    private readonly publish:(view:WalletState["writer"])=>void,
    private readonly expired:()=>void,private readonly settled:()=>void,scope?:NonNullable<WriterCommand["scope"]>&{authority:string},device?:Uint8Array){super(keys,scope,device);}
  dispatchFence(operation?:string){
    const view=this.view;
    if(this.closed||!view?.owned||(view.activeOperation?view.operationID!==operation:Date.parse(view.expiresAt)<=Date.now()))return;
    return view.fence;
  }
  freshDispatchFence(operation?:string){
    const view=this.view;
    if(this.closed||!view?.owned||(view.activeOperation?view.operationID!==operation:Date.parse(view.expiresAt)<=Date.now()+90_000))return;
    return view.fence;
  }
  override async command(...args:Parameters<WriterClient["command"]>){
    const order=++this.requestOrder;
    const result=await super.command(...args);
    if((args[0]==="cancel"||args[0]==="reconcile")&&args[2])this.cleared.add(args[2]);
    // A held idle status must not replace a newer active fence with the same
    // fence number. Dispatch still rechecks authority under the database lock.
    // A lookup started later can observe the old fence before claim commits.
    // The committed higher fence wins; request order still protects same-fence
    // active operations from delayed idle replies.
    if(order>=this.acceptedOrder||this.view&&BigInt(result.fence)>BigInt(this.view.fence)){
      this.acceptedOrder=Math.max(order,this.acceptedOrder);this.accept(result);
      if(args[0]==="reconcile"&&args[2]&&order===this.requestOrder&&!result.active_operation)
        this.reconciled={operation:args[2],order,state:result};
    }
    return result;
  }
  protected override async post(operation:"writer"|"execute",body:string,beforeSend?:()=>void,intent?:{id:string;fence:string},durable?:{entity:string;event:string}){
    const guard=()=>{if(this.closed)throw new Error("Writer coordination: wallet session changed.");};
    const result=await super.post(operation,body,()=>{guard();beforeSend?.();},intent,durable);
    guard();
    // Submission success proves this operation was fenced. Local observation
    // cannot make new spending ready before a newer coordinator status clears it.
    if(intent&&this.view?.owned&&this.view.fence===intent.fence&&!this.cleared.has(intent.id)&&
      (!this.view.activeOperation||this.view.operationID===intent.id)){
      // Requests issued before this acknowledgement can still contain an idle
      // snapshot taken before dispatch, regardless of their HTTP start order.
      this.acceptedOrder=++this.requestOrder;
      this.view={...this.view,activeOperation:true,operationID:intent.id};
      this.publish(this.view);
    }
    return result;
  }
  private accept(result:WriterState){
    if(this.view&&BigInt(result.fence)<BigInt(this.view.fence))return;
    if(result.active_operation&&this.cleared.has(result.active_operation))return;
    if(this.view&&(this.view.fence!==result.fence||this.view.owned!==this.owns(result)))this.journal()?.invalidateFinalize();
    const live=Date.parse(result.expires_at)>Date.now();
    this.view={owned:this.owns(result)&&(live||result.active_operation!==""),fence:result.fence,
      expiresAt:result.expires_at,activeOperation:result.active_operation!=="",operationID:result.active_operation||undefined,leaseExpired:!live};
    this.publish(this.view);this.checkLease();
  }
  checkLease(){
    clearTimeout(this.timer);
    if(this.closed||!this.view?.owned)return;
    const remaining=Date.parse(this.view.expiresAt)-Date.now();
    if(remaining>0){this.timer=setTimeout(()=>this.checkLease(),remaining);return;}
    if(this.view.leaseExpired)return;
    this.view={...this.view,leaseExpired:true};this.expired();this.publish(this.view);
  }
  unavailable(){clearTimeout(this.timer);this.view=undefined;if(!this.closed)this.publish(undefined);}
  override close(){this.closed=true;clearTimeout(this.timer);this.cleared.clear();super.close();}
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
    if(this.closed)return;
    if(this.clearing){this.requested=true;return;}
    this.requested=false;
    const journal=this.journal();if(!journal)return;
    const completed=[...journal.operations.values()].filter(op=>{
      if(!op.stages.has("observed")||this.cleared.has(op.id))return false;
      const submit=op.stages.get("submit");
      if(this.scope){
        const terms=submit?.stage==="submit"&&submit.protocol==="arket.market.v1"?(submit.funding?.trade??submit.payment?.trade):undefined;
        return terms?.member.id===this.scope.trade_id&&terms.member.generation===this.scope.generation;
      }
      return !(submit?.stage==="submit"&&submit.protocol==="arket.market.v1");
    });
    if(!completed.length)return;
    const current=()=>!this.closed&&this.journal()===journal;
    this.clearing=(async()=>{
      const known=this.view?.owned&&this.view.activeOperation&&this.view.operationID&&completed.some(op=>op.id===this.view!.operationID)
        ? {fence:this.view.fence,active_operation:this.view.operationID}
        : undefined;
      const status=known??await this.status();if(!current())return;
      for(const operation of completed)if(operation.id!==status.active_operation)this.cleared.add(operation.id);
      if(!completed.some(op=>op.id===status.active_operation))return;
      const id=status.active_operation;
      const saved=await journal.saved(id,"submit")??await journal.saved(id,"boarding");
      if(!current()||saved?.stage!=="submit"&&saved?.stage!=="boarding")return;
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
        this.settled();
      });
  }
}
