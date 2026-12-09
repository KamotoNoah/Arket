import type {WalletActivity} from "./activity";

type Listener=(account:string,rows:WalletActivity[])=>boolean;
const listeners=new Set<Listener>();

export function watchReceipts(listener:Listener){
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}

export function showReceiveReceipts(account:string,rows:WalletActivity[]){
  for(const listener of listeners)if(listener(account,rows))return true;
  return false;
}
