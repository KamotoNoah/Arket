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
  let links:ReturnType<typeof import("./lnurl-receiver").receiverLinks>|undefined;
  let checked=false,used=false,requested=false;

  function current(){
    if(closed)throw new Error("Wallet session changed.");
  }
  async function binding(active:NonNullable<ReturnType<ReceivingOptions["connection"]>>){
    const {receiverLinks}=await import("./lnurl-receiver");
    current();
    links??=receiverLinks(lifetime.signal);
    return links(active.wallet);
  }
  async function prepareReceiver(){
    checked=true;
    used=await usedLightningReceiver(options.keys,current);
    if(!used||requested)return;
    const active=options.connection(),state=options.view();
    if(active&&state.connected&&state.lightningEnabled&&!state.marketRecoveryRequired){
      const receiver=await binding(active);
      if(!closed&&!requested&&active===options.connection())await receiver.warm();
    }
  }
  async function reusableReceiver(){
    requested=true;
    if(!options.connection())await options.connect();
    current();
    const active=options.connection();
    if(options.view().marketRecoveryRequired)throw new FinancialPending("Retry account recovery before creating an invoice.");
    if(!active||!options.view().lightningEnabled)
      throw new WalletRefusal("Connect your wallet and complete account recovery before creating an invoice.");
    const receiver=await binding(active);
    const link=await receiver.get();
    current();
    if(active!==options.connection())throw new Error("Wallet session changed.");
    if(!used)used=await usedLightningReceiver(options.keys,current,true).catch(()=>false);
    current();
    if(active!==options.connection())throw new Error("Wallet session changed.");
    return link;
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
      if(command.reusable)return (await reusableReceiver()).url;
      return (await open()).receive(command,reusableReceiver);
    },
    get pending(){return checking?checking.then(()=>session?.pending):session?.pending;},
    close(){closed=true;lifetime.abort();links=undefined;session?.close();session=undefined;},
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
