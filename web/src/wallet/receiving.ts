import type {ReceivingOptions,ReceivingSession} from "./lightning";
import type {RecoveryHead} from "./recovery";
import {usedLightningReceiver} from "./storage";
import {FinancialPending,WalletRefusal,type WalletCommand} from "./types";

// The SDK's input exclusions stay active even when this wallet has never
// swapped. Only a saved record or a Lightning command needs its drive loop.
export function receivingSession(options:ReceivingOptions){
  let session:ReceivingSession|undefined;
  let checking:Promise<void>|undefined;
  let closed=false,empty=false,restoring=false;
  const lifetime=new AbortController();
  let precheck:ReturnType<typeof import("./lnurl-receiver").precheckReceiver>|undefined;
  let checked=false,used=false,requested=false;

  function current(){
    if(closed)throw new Error("Wallet session changed.");
  }
  async function prepareReceiver(){
    checked=true;
    used=await usedLightningReceiver(options.keys,current);
    if(!used||requested)return;
    const {precheckReceiver}=await import("./lnurl-receiver");
    const active=options.connection(),state=options.view();
    if(active&&!closed&&!requested&&state.connected&&state.lightningEnabled&&!state.marketRecoveryRequired)
      precheck=precheckReceiver(active.wallet,AbortSignal.any([lifetime.signal,AbortSignal.timeout(10000)]));
  }
  async function reusableReceiver(){
    requested=true;
    if(!options.connection())await options.connect();
    current();
    const active=options.connection();
    if(options.view().marketRecoveryRequired)throw new FinancialPending("Retry account recovery before creating an invoice.");
    if(!active||!options.view().lightningEnabled)
      throw new WalletRefusal("Connect your wallet and complete account recovery before creating an invoice.");
    const {receiverLnurl}=await import("./lnurl-receiver");
    const lookup=precheck;
    precheck=undefined;
    const url=await receiverLnurl(active.wallet,AbortSignal.any([lifetime.signal,AbortSignal.timeout(30000)]),lookup);
    current();
    if(!used)used=await usedLightningReceiver(options.keys,current,true).catch(()=>false);
    current();
    if(active!==options.connection())throw new Error("Wallet session changed.");
    return url;
  }

  async function open(){
    if(!session){
      const {ReceivingSession}=await import("./lightning");
      if(closed)throw new Error("Wallet session changed.");
      session??=new ReceivingSession(options);
    }
    return session;
  }

  function receivingHint(){
    if(closed||restoring)return;
    if(!checked&&!requested&&options.connection()&&options.view().connected&&options.view().lightningEnabled&&!options.view().marketRecoveryRequired)
      void prepareReceiver().catch(()=>{});
    if(session)return session.receivingHint();
    const active=options.connection();
    if(!active||empty||checking||options.view().marketRecoveryRequired)return;
    // The SDK restores the full record store, including refunded sends it
    // may need to recheck. A reservation or live-state filter would miss them.
    checking=active.swaps.getSwapRecordsPage({limit:1}).then(async page=>{
      if(closed||restoring||active!==options.connection())return;
      if(!page.items.length){empty=true;return;}
      const receiver=await open();
      if(!restoring&&active===options.connection())receiver.receivingHint();
    }).catch(()=>{}).finally(()=>{checking=undefined;});
  }

  return {
    open,receivingHint,
    async receive(command:Extract<WalletCommand,{method:"receiveLightning"}>){
      if(command.reusable)return reusableReceiver();
      // A preset top-up can create or rebind a receiver before Unified opens.
      // Never use a lookup from before that change to decide whether to claim.
      if(command.amount!==undefined){requested=true;precheck=undefined;}
      return (await open()).receive(command);
    },
    get pending(){return checking?checking.then(()=>session?.pending):session?.pending;},
    close(){closed=true;lifetime.abort();precheck=undefined;session?.close();session=undefined;},
    async backup(id:string){
      if(!closed&&options.connection())await (await open()).backup(id);
    },
    flushBackups:()=>session?.flushBackups(),
    async restore(heads:Map<string,RecoveryHead>){
      if(!session&&![...heads.keys()].some(key=>key.startsWith("rfq:")))return;
      // Only restore may restart the drive while the archive is being merged.
      restoring=true;
      try{await (await open()).restore(heads);}
      finally{restoring=false;}
    },
  };
}
