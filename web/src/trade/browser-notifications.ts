import workerURL from "./notification-worker.js?url&no-inline";
import type {TradeNotice} from "./notifications";
import copy from "../../../native/notice-content.json" with {type:"json"};

export const pushTag="arket-trades-inbox";
// A local expiry is only a hint to renew an existing subscription. No push
// endpoint or account identifier is stored in page storage.
export const pushExpiryKey="arket.trade-alerts.expires";
export function pushExpiry(){
  try{return Number(localStorage.getItem(pushExpiryKey))||0;}catch{return 0;}
}
const openInbox=()=>{window.dispatchEvent(new Event("arket-open-updates"));};

const scope=()=>new URL("./trade-alerts/",new URL(workerURL,location.href));
export async function savedAlertWorker(){
  const url=scope();
  const registration=await navigator.serviceWorker.getRegistration(url);
  if(registration?.scope===url.href)return registration;
}

// Clearing page storage need not clear the browser's subscription. If its
// status cannot be checked, keep the live notification discreet as well.
async function privateAlerts(){
  if(pushExpiry()>0)return true;
  if(!("PushManager" in window)||!("serviceWorker" in navigator))return false;
  try{return !!await (await savedAlertWorker())?.pushManager?.getSubscription();}
  catch{return true;}
}

export async function removePush(registration:ServiceWorkerRegistration,subscription:PushSubscription){
  await subscription.unsubscribe();
  try{localStorage.removeItem(pushExpiryKey);}catch{}
  for(const notice of await registration.getNotifications({tag:pushTag}))notice.close();
}

// Sign-out stops the signer first. Revoke the local subscription under the
// same wallet lock, without depending on a coordinator or loading a new chunk.
export async function forgetPush(signal:AbortSignal){
  const registration=await savedAlertWorker();
  const sub=await registration?.pushManager?.getSubscription();
  signal.throwIfAborted();
  if(registration&&sub)await removePush(registration,sub);
  else try{localStorage.removeItem(pushExpiryKey);}catch{}
}

// Most mobile browsers require showNotification() on an active registration.
// Keep its scope away from the wallet. navigator.serviceWorker.ready would
// wait for a worker controlling this document, which we intentionally avoid.
export async function notificationWorker(){
  const url=new URL(workerURL,location.href);
  const registration=await navigator.serviceWorker.register(url,{
    scope:scope().pathname,updateViaCache:"none",
  });
  const worker=registration.active??registration.installing??registration.waiting;
  if(!worker)throw Error("No notification worker");
  const client=await new Promise<string>((resolve,reject)=>{
    const {port1,port2}=new MessageChannel();
    const timeout=setTimeout(()=>finish(),10_000);
    const finish=(id?:string)=>{
      clearTimeout(timeout);
      worker.removeEventListener("statechange",ready);
      port1.close();
      if(id)resolve(id);else reject(Error("Notification worker unavailable"));
    };
    const ready=()=>{
      if(worker.state==="redundant")finish();
      if(worker.state==="activated"){
        port1.onmessage=event=>finish(event.data);
        worker.postMessage("arket-notification-client",[port2]);
      }
    };
    worker.addEventListener("statechange",ready);
    ready();
  });
  return {registration,client};
}

export function browserNotifications(){
  if(!globalThis.isSecureContext||window!==window.top||typeof Notification!=="function"||
    typeof Notification.requestPermission!=="function")return;
  const tag="arket-trades-"+crypto.randomUUID();
  const granted=()=>Notification.permission==="granted";
  let current:Notification|undefined;
  // The OS tag names one replaceable slot. Only the tab knows which trade
  // belongs to the last successful post. Its tap can arrive after replacement.
  let posted:{tap:string;open:()=>void}|undefined;
  let mobile:ReturnType<typeof notificationWorker>|undefined;
  let version=0,cleared=0;
  // A tab can regain focus or lock while the OS is still posting. Serialize
  // replacements and closes so an earlier post can't land after its clear.
  let pending=Promise.resolve();
  const enqueue=(task:()=>Promise<void>)=>pending=pending.then(task).catch(()=>{});

  const closeDesktop=()=>{
    const notice=current;
    current=undefined;
    notice?.close();
  };
  const clear=()=>{
    cleared=++version;
    posted=undefined;
    closeDesktop();
    const worker=mobile;
    if(worker)void enqueue(async()=>{
      const {registration}=await worker;
      for(const notice of await registration.getNotifications())if(notice.tag===tag||notice.tag===pushTag)notice.close();
    });
  };
  return {
    granted,
    request:()=>Notification.requestPermission(),
    listen(inbox:()=>void=openInbox){
      const click=(event:MessageEvent)=>{
        if(event.origin!==location.origin||event.data?.tag!==tag||typeof event.data.tap!=="string")return;
        if(posted&&posted.tap===event.data.tap)posted.open();
        else inbox();
      };
      // Browser privacy controls can deny access to this getter.
      try{
        const service=navigator.serviceWorker;
        service?.addEventListener("message",click);
        return ()=>service?.removeEventListener("message",click);
      }catch{return;}
    },
    clear,
    async show(kind:TradeNotice["kind"]|"private",portrait?:string,open:()=>void=openInbox){
      if(!granted())return;
      const ticket=++version;
      // Keep this slot private even if a live alert replaces a push.
      const subscribed=await privateAlerts();
      if(ticket!==version||!granted())return;
      const [title,body]=copy[subscribed?"private":kind];
      const icon=subscribed?"/assets/brand/arket-192.png":portrait?"data:image/png;base64,"+portrait:"/assets/brand/fox.svg";
      const options={body,tag:subscribed?pushTag:tag,icon};
      if(!mobile&&!subscribed){
        try{
          const notice=new Notification(title,options);
          closeDesktop();
          current=notice;
          notice.onclick=()=>{
            if(current!==notice)return;
            closeDesktop();
            window.focus();
            open();
          };
          return;
        }catch(error){
          if(!(error instanceof TypeError)||!navigator.serviceWorker)return;
        }
      }
      mobile??=notificationWorker().catch(error=>{mobile=undefined;throw error;});
      const {registration,client}=await mobile;
      await enqueue(async()=>{
        if(ticket!==version||!granted())return;
        const target=subscribed?undefined:{tap:crypto.randomUUID(),open};
        await registration.showNotification(title,target?{...options,data:{client,tap:target.tap}}:options);
        // A queued replacement can still fail. Keep this post's target until
        // another succeeds, unless a clear retired it while the OS was busy.
        if(ticket>cleared){
          closeDesktop();
          posted=target;
        }
      });
    },
  };
}
