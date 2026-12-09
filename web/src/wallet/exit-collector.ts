import { OnchainWallet, type Wallet, type NormalizedExtendedVirtualCoin } from "@arkade-os/sdk";
import { prepareExitMaterial, savedOwnedExit, savedExit, readExitPackage, verifyExitMaterial, exitCollectionReader } from "./exit";
import {prepareEscrowExit,SpentEscrowOutput} from "./escrow-exit";
import {escrowOutput,type EscrowExitRequest} from "./contracts";
import {recoveryDigest} from "./recovery-store";
import { queueRecovery, watchRecoveryRecords } from "./recovery-store";
import { retryDelay } from "./recovery";
import type { RecoveryOutbox } from "./recovery-outbox";

export type ExitStatus = {
  backedUp: number;
  pending: number;
  missing: number;
  collecting: boolean;
  retrying: boolean;
  coveredSats: string;
};

// One graph at a time, outside the worker's RPC queue. Hints replace the current
// owned-output snapshot instead of accumulating jobs/history. Immutable package
// authentication is session-local; SDK eligibility always comes from fresh coins.
export class ExitCollector {
  private outputs = new Map<string, { coin: Pick<NormalizedExtendedVirtualCoin,"txid"|"vout"|"script"|"value">; request?:EscrowExitRequest; version: number; saved?: { id: string; entity: string; pending: number }; error?:string }>();
  private dirty = new Set<string>();
  private destination?: Promise<string>;
  private unwatch: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private committing?: Promise<unknown>;
  private stopped = false;
  private requested = false;
  private foreground = false;
  private attempt = 0;
  private status: ExitStatus = { backedUp: 0, pending: 0, missing: 0, collecting: false, retrying: false,coveredSats:"0" };
  constructor(
    private readonly wallet: Wallet,
    private readonly account: string,
    private readonly key: Uint8Array,
    private readonly outbox: RecoveryOutbox,
    private readonly idle: () => boolean,
    private readonly allowed: () => boolean,
    private readonly changed: (status: ExitStatus) => void,
  ) {
    this.unwatch = watchRecoveryRecords(account, record => {
      const points=record.entity.startsWith("exit:") ? record.outputs??[record.entity.slice(5)] :
        /^financial:[0-9a-f]{64}:finalize$/.test(record.entity)
          ? [...this.outputs.keys()].filter(point=>point.startsWith(record.entity.split(":")[1]+":")) : [];
      let changed=false;
      for(const point of points) {
        const entry=this.outputs.get(point);
        if (!entry) continue;
        if (entry.saved?.id === record.event.id) { entry.saved.pending = record.pending; changed=true; }
        else if (!entry.saved || entry.saved.entity === record.entity || record.outputs?.includes(point)) {
          entry.version++; entry.saved = undefined; this.dirty.add(point); changed=true;
        }
      }
      if(!changed) return;
      this.publish({...this.counts(),collecting:this.status.collecting,retrying:this.status.retrying});
      this.wake();
    });
  }
  update(coins: NormalizedExtendedVirtualCoin[],escrow:EscrowExitRequest[]=[],tradeID?:string) {
    const present = new Set<string>();
    for (const coin of coins) {
      const point = `${coin.txid}:${coin.vout}`, previous = this.outputs.get(point);
      present.add(point);
      if (!previous || previous.coin.script !== coin.script || previous.coin.value !== coin.value) {
        this.outputs.set(point, { coin, version: 0 }); this.dirty.add(point);
      } else previous.coin = coin; // Never cache mutable spend eligibility.
    }
    for(const request of escrow){
      const point=`${request.txid}:${request.vout}`;
      present.add(point);
      this.includeEscrow(request);
    }
    // Passive own-output hints cannot erase peer graphs requested by flush.
    for (const [point,entry] of this.outputs) if (!present.has(point)&&
      (!entry.request||!this.foreground&&entry.request.binding.tradeID===tradeID)) {
      this.outputs.delete(point); this.dirty.delete(point);
    }
    this.wake();
  }
  wake() {
    this.requested = true;
    if (this.stopped || this.timer || this.running || !this.allowed() || !this.idle()) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.run(); }, 0);
  }
  private includeEscrow(request:EscrowExitRequest){
    const point=`${request.txid}:${request.vout}`;
    if(!this.outputs.has(point)){
      this.outputs.set(point,{coin:{txid:request.txid,vout:request.vout,value:request.value,script:escrowOutput(request)},request,version:0});
      this.dirty.add(point);
    }
  }
  async flush(targets:EscrowExitRequest[]=[]) {
    // Explicit Bitcoin preparation can need the other peer's public graphs.
    // Collection/signature verification stays in this same bounded owner.
    for(const target of targets)this.includeEscrow(target);
    this.foreground = true; // Explicit preparation joins the same collection path.
    this.requested = true;
    clearTimeout(this.timer); this.timer = undefined;
    try{
      await this.run();
      for(const target of targets){
        const entry=this.outputs.get(`${target.txid}:${target.vout}`);
        if(!entry?.saved)throw new Error(entry?.error??"The exact escrow recovery graph could not be collected. Retry when its provider is available.");
      }
    }finally{this.foreground=false;}
  }
  async close() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.unwatch(); this.outputs.clear(); this.dirty.clear();
    // Do not wait for network reads during an audit/discovery. An in-flight
    // graph is discarded on return; a local commit must finish before restore.
    await this.committing?.catch(() => {});
  }
  private publish(status: ExitStatus) {
    if (this.stopped || JSON.stringify(status) === JSON.stringify(this.status)) return;
    this.status = status;
    this.changed(status);
  }
  private counts(): ExitStatus {
    const status: ExitStatus = { backedUp: 0, pending: 0, missing: 0, collecting: false, retrying: false,coveredSats:"0" };
    let covered=0n;
    for (const { saved,coin } of this.outputs.values()) {
      if (!saved) status.missing++;
      else if (saved.pending) status.pending++;
      else {status.backedUp++;covered+=BigInt(coin.value);}
    }
    status.coveredSats=covered.toString();
    return status;
  }
  private run(): Promise<void> {
    if (this.running) return this.running;
    this.running = Promise.resolve().then(async () => {
      try {
        do {
          this.requested = false;
          if (this.stopped || !this.allowed()) return;
          const destination = await (this.destination ??= OnchainWallet.create(this.wallet.identity, CHAIN.sdk, this.wallet.onchainProvider).then(wallet => wallet.address));
          const pending = [...this.dirty];
          let retrying = false;
          const siblings=new Map<string,string[]>();
          let reader:ReturnType<typeof exitCollectionReader>;
          for (let index = 0; index < pending.length; index++) {
            if(index%16===0){siblings.clear();reader=exitCollectionReader(this.wallet.onchainProvider,()=>!this.stopped&&this.allowed());}
            const point = pending[index], entry = this.outputs.get(point);
            if (!entry) continue;
            const coin = entry.coin;
            if (this.stopped || !this.allowed()) return;
            if (!this.foreground && !this.idle()) { this.requested = true; return; }
            try {
              const version = entry.version;
              let saved;
              if(entry.request){
                const existing=await savedExit(this.account,this.key,coin.txid,coin.vout);
                if(existing){
                  if(existing.value.kind!=="escrow"||existing.value.script!==coin.script||existing.value.value!==coin.value||
                    recoveryDigest(existing.value.escrow!)!==recoveryDigest(entry.request.binding)||readExitPackage(existing.value).sweepAddress!==destination)
                    throw new Error("Saved escrow recovery differs from the exact collection target.");
                  saved=existing.saved;
                }
              }else saved=await savedOwnedExit(this.account, this.key, coin, destination);
              if (this.stopped || !this.allowed()) return;
              if (this.outputs.get(point) !== entry || entry.version !== version) continue;
              if (saved) {
                entry.saved = { id: saved.event.id, entity: saved.entity, pending: saved.pending };
                this.dirty.delete(point);
                if (saved.pending) this.outbox.wake();
              } else {
                this.publish({ ...this.counts(), collecting: true });
                const value=entry.request
                  ?await prepareEscrowExit(this.wallet,entry.request,reader!,destination,siblings)
                  :await prepareExitMaterial(this.wallet,coin as NormalizedExtendedVirtualCoin,reader!,siblings);
                if(entry.request)await verifyExitMaterial(value,undefined,reader!);
                if (this.stopped || !this.allowed()) return;
                if (this.outputs.get(point) !== entry) continue;
                // A fresh profile can independently collect the same output
                // with a new SDK timestamp/witness. Preserve each exact package
                // by content; it is not a fork of an authorization or payment.
                this.committing = queueRecovery(this.account, this.key, `exit:${recoveryDigest(value)}`, value);
                try {
                  const record = await this.committing as Awaited<ReturnType<typeof queueRecovery>>;
                  entry.saved = { id: record.event.id, entity: record.entity, pending: record.pending };
                  this.dirty.delete(point);
                } finally { this.committing = undefined; }
                if (this.stopped) return;
                this.publish({...this.counts(),collecting:true,retrying:false});
                this.outbox.wake();
              }
            } catch (error) {
              if (this.stopped) return;
              if(error instanceof SpentEscrowOutput){this.outputs.delete(point);this.dirty.delete(point);continue;}
              entry.error=(error instanceof Error?error.message:"Escrow recovery collection failed.").slice(0,300);
              retrying = true;
              this.dirty.add(point);
            }
            // Also yield during a cold local pass, not only network collection.
            if ((index + 1) % 16 === 0 || !entry.saved)
              await new Promise<void>(resolve => setTimeout(resolve, 0));
          }
          this.publish({ ...this.counts(), retrying });
          if (retrying) {
            this.timer = setTimeout(() => { this.timer = undefined; this.wake(); }, retryDelay(this.attempt++));
            return;
          }
          this.attempt = 0;
        } while (this.requested);
      } catch {
        if (!this.stopped) {
          this.publish({ ...this.status, collecting: false, retrying: true });
          this.timer = setTimeout(() => { this.timer = undefined; this.wake(); }, retryDelay(this.attempt++));
        }
      } finally {
        this.running = undefined;
        if (this.requested && !this.timer) this.wake();
      }
    });
    return this.running;
  }
}
import {CHAIN} from "../deployment";
