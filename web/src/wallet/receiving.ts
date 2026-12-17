import type {ReceivingOptions,ReceivingSession} from "./lightning";
import type {RecoveryHead} from "./recovery";

// The SDK's input exclusions stay active even when this wallet has never
// swapped. Only a saved record or a Lightning command needs its drive loop.
export function receivingSession(options:ReceivingOptions){
  let session:ReceivingSession|undefined;
  let checking:Promise<void>|undefined;
  let closed=false,empty=false,restoring=false;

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
    get pending(){return checking?checking.then(()=>session?.pending):session?.pending;},
    close(){closed=true;session?.close();session=undefined;},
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
