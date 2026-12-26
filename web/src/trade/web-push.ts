import {notificationWorker,savedAlertWorker,pushExpiry,pushExpiryKey,removePush} from "./browser-notifications";
import type {WebPushRequest,WebPushStatus} from "../wallet/types";

type Request=(request:WebPushRequest)=>Promise<WebPushStatus>;
const week=7*24*3600;

export function supportsPush(){
  try{
    return window.isSecureContext&&window===window.top&&!location.hostname.endsWith(".onion")&&
      !!navigator.serviceWorker&&"PushManager" in window&&Notification.permission==="granted";
  }catch{return false;}
}

function record(expires?:number){
  try{
    if(expires)localStorage.setItem(pushExpiryKey,String(expires));
    else localStorage.removeItem(pushExpiryKey);
  }catch{/* Browser storage is optional. Never persist a subscription URL here. */}
}

export async function maintainPush(request:Request,current:()=>boolean){
  const expires=pushExpiry();
  if(!expires||expires>Date.now()/1000+week||!supportsPush())return;
  const registration=await savedAlertWorker();
  if(!current())return;
  const sub=await registration?.pushManager.getSubscription();
  if(!current())return;
  if(!sub){record();return;}
  // A late unlock or another tab must never recreate a revoked subscription.
  const state=await request({action:"renew",endpoint:sub.endpoint});
  if(current())record(state.subscribed?state.expires:undefined);
}

// Prepare the worker and public application key before the user's gesture.
// Only the explicit button calls PushManager.subscribe.
export async function pushControls(request:Request){
  const saved=await savedAlertWorker();
  const existing=await saved?.pushManager.getSubscription();
  const status=await request({action:"status",endpoint:existing?.endpoint});
  if(!status.available&&!existing)return;
  const {registration}=await notificationWorker();
  const enabled=!!existing&&status.subscribed;
  if(enabled)record(status.expires);
  return {
    enabled, stale:!!existing&&!enabled,
    async change(){
      if(existing){
        if(enabled)await request({action:"unsubscribe",endpoint:existing.endpoint});
        await removePush(registration,existing);
        return false;
      }
      if(!status.publicKey)throw Error("Missing browser alert key.");
      const sub=await registration.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:status.publicKey});
      try{
        const state=await request({action:"subscribe",endpoint:sub.endpoint});
        if(!state.subscribed||!state.expires)throw Error("Subscription not confirmed.");
        record(state.expires);
        return true;
      }catch(error){
        await sub.unsubscribe().catch(()=>{});
        throw error;
      }
    },
  };
}
