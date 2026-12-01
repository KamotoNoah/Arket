import { retryDelay, type RecoveryReplicas } from "./recovery";
import { pendingReplication, retainRecoveryReplica, replicationCounts, watchRecoveryRecords, type SavedRecord } from "./recovery-store";
import type {BackupStatus} from "./backup-status";

// Current marketplace records, receipts and verified exits share this outbox.
// Its availability is independent of coordinator storage and Ark completion.
export class RecoveryOutbox {
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private preparing?: Promise<void|boolean>;
  private stopped = false;
  private attempt = 0;
  private requested = false;
  private retryWaiting = false;
  private cursor?:string;
  private emptyFrom?:string;
  private wrapped=false;
  private unwatch?:()=>void;
  private batch=new Map<string,SavedRecord>();
  private active=new Set<string>();
  private checked=new Map<string,number>();
  private statusWork?:Promise<void>;
  private statusAgain=false;
  private statusQueued=false;
  private lastStatus="";
  private acknowledged:SavedRecord[]=[];
  private changedQueued=false;
  constructor(
    private readonly account: string,
    private readonly replicas: RecoveryReplicas,
    private readonly changed: (acknowledged: readonly SavedRecord[]) => void = () => {},
    // False means independent work is still pending, not a failed publication.
    private readonly prepare:(retryPending:boolean)=>Promise<void|boolean> = async()=>{},
    // Route-scoped operators run one outbox per original route: a record
    // belongs to this outbox only when its pinned route matches these
    // replicas. Records without a route (all wallet records) always belong.
    private readonly belongs: (record: SavedRecord) => boolean = () => true,
    private readonly status?: (status:BackupStatus)=>void,
  ) {
    if(status){
      this.unwatch=watchRecoveryRecords(account,record=>{
        if(!this.belongs(record)||!record.background)return;
        const previous=this.batch.get(record.entity);
        if(previous?.event.id===record.event.id&&previous.pending===record.pending&&
          (previous.replicated??[]).join("\n")===(record.replicated??[]).join("\n"))return;
        if(!previous&&!record.pending)return;
        if(this.batch.has(record.entity))this.batch.set(record.entity,record);
        if(record.pending&&!this.active.has(record.entity))this.wake();
        this.project();
      });
      this.project();
    }
  }
  close() { this.stopped = true; clearTimeout(this.timer);this.unwatch?.();this.batch.clear(); }
  // One coalesced count read, with a follow-up for commits arriving in flight.
  // No periodic reads, event payload copies or renderer-initiated storage work.
  private project(){
    if(!this.status||this.stopped)return;
    if(this.statusWork){this.statusAgain=true;return;}
    if(this.statusQueued)return;this.statusQueued=true;
    queueMicrotask(()=>{
      this.statusQueued=false;if(this.stopped)return;
      const work=(async()=>{
        do{
          this.statusAgain=false;
          const counts=await replicationCounts(this.account);if(this.stopped)return;
          const batch=[...this.batch.values()];
          const destinations=this.replicas.relays.map(url=>({url,copied:batch.filter(row=>row.replicated?.includes(url)).length,checkedAt:this.checked.get(url)}));
          const complete=batch.length>0&&destinations.every(route=>route.copied===batch.length);
          this.publishStatus({...counts,batch:batch.length,destinations,phase:this.active.size?"copying":counts.pending?"pending":!counts.total?"empty":complete?"complete":"idle"});
        }while(this.statusAgain&&!this.stopped);
      })().catch(()=>{if(!this.stopped)this.publishStatus({phase:"unknown",batch:0,destinations:[]});}).finally(()=>{this.statusWork=undefined;});
      this.statusWork=work;
    });
  }
  private publishStatus(status:BackupStatus){
    const key=JSON.stringify(status);if(key===this.lastStatus)return;
    this.lastStatus=key;this.status?.(status);
  }
  private notifyChanged(){
    if(this.changedQueued)return;this.changedQueued=true;
    queueMicrotask(()=>{this.changedQueued=false;const acknowledged=this.acknowledged.splice(0);if(!this.stopped&&acknowledged.length)this.changed(acknowledged);});
  }
  wake() {
    this.requested = true;
    if (this.stopped || this.running) return;
    // New durable work can publish without cancelling failed preparation's
    // deadline. The worker admits fresh observations separately from retries.
    if (this.retryWaiting) { void this.flush(); return; }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 0);
  }
  flush(): Promise<void> {
    if (this.running) return this.running;
    if (!this.retryWaiting) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.stopped) return Promise.resolve();
    this.requested = false;
    this.running = this.drain().catch(() => this.retry()).finally(() => {
      this.running = undefined;
      if(this.active.size){this.active.clear();this.project();}
      if (this.requested && !this.timer) this.wake();
    });
    return this.running;
  }
  // Local preparation failures and publication share this one backoff owner.
  retry() {
    if (this.stopped || this.retryWaiting) return;
    // A queued immediate wake is not a retry deadline.
    clearTimeout(this.timer);
    this.retryWaiting = true;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.retryWaiting = false;
      if(this.stopped)return;
      if(this.running){
        // A failed local commit can recover while an unrelated relay write
        // is held. The current publication pass retains its one follow-up.
        this.requested=true;
        void this.preparation().catch(()=>this.retry());
        return;
      }
      void this.flush();
    }, retryDelay(this.attempt++));
  }
  private preparation():Promise<void|boolean>{
    if(this.preparing)return this.preparing;
    const work=Promise.resolve().then(()=>this.stopped?undefined:this.prepare(this.retryWaiting)).finally(()=>{
      if(this.preparing===work)this.preparing=undefined;
    });
    this.preparing=work;return work;
  }
  private async drain() {
    while (!this.stopped) {
      let enqueueFailed=false;
      const prepared=await this.preparation().catch(()=>{enqueueFailed=true;});
      if(this.stopped)return;
      let page=await pendingReplication(this.account,this.cursor);
      if(!page.length&&this.cursor){this.cursor=undefined;this.wrapped=true;page=await pendingReplication(this.account);}
      if(this.stopped)return;
      const records=page.filter(this.belongs);
      if(records.length){
        if(records.length!==this.batch.size||records.some(row=>this.batch.get(row.entity)?.event.id!==row.event.id))this.checked.clear();
        this.batch=new Map(records.map(row=>[row.entity,row]));this.project();
      }
      // A route-specific borrower may have no rows in this bounded page.
      // Continue through the same owner; stop after one empty traversal.
      if(page.length&&!records.length){
        if(enqueueFailed)this.retry();
        if(this.wrapped&&this.emptyFrom&&page[0].entity>=this.emptyFrom){this.emptyFrom=undefined;this.wrapped=false;return;}
        this.emptyFrom??=page[0].entity;this.cursor=page.at(-1)!.entity;this.requested=true;return;
      }
      this.emptyFrom=undefined;this.wrapped=false;
      if (!records.length) { if(enqueueFailed)this.retry();else if(prepared!==false)this.attempt = 0; return; }
      // The native outbox index orders by entity. Advance admission past the
      // last leading record so a lost ACK cannot monopolize every retry.
      // A cooldown-only pass consumes no turn; bytes/receipts stay in storage.
      const admitted=this.replicas.retryReady;
      const results = await Promise.all(records.map(async record => {
        if(this.status&&this.replicas.replicationReady(record.replicated??[]))this.active.add(record.entity);
        this.project();
        const guard=()=>{if(this.stopped)throw new Error("Backup session changed.");};
        let notified=false;
        const persist=async(routes:readonly string[],fresh=true)=>{
          guard();const committed=await retainRecoveryReplica(this.account,record.entity,record.event.id,routes,this.replicas.relays,guard);guard();
          if(fresh)for(const url of routes)this.checked.set(url,Date.now());
          if(committed){this.batch.set(record.entity,committed);if(!committed.pending&&!notified){notified=true;this.acknowledged.push(committed);this.notifyChanged();}}
          this.project();
        };
        try{
          const replicated = await this.replicas.replicate(record.event, record.replicated ?? [],record.parts,relay=>persist([relay]));
          if(this.stopped)return false;
          // Retained all-copies proof can outlive its acknowledgement commit.
          if(!notified&&replicated.length===this.replicas.relays.length)await persist(replicated,false);
          return replicated.length===this.replicas.relays.length;
        }finally{this.active.delete(record.entity);this.project();}
      }));
      if (this.stopped) return;
      if (enqueueFailed || results.some(result => !result)) { if(admitted)this.cursor=records[0].entity;this.retry(); return; }
    }
  }
}
