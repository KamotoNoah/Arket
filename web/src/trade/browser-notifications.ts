import workerURL from "./notification-worker.js?url&no-inline";
import type {TradeNotice} from "./notifications";

// No remote strings or amounts on the lock screen. Only a local portrait
// and an opaque tag accompany this fixed copy.
const copy={
  accepted:["Offer accepted","Your trading partner is ready. Review the next step."],
  ready:["Ready for payment","Open your trade to review the payment details."],
  reported:["Payment reported","Check your account before releasing funds."],
  funding_due:["Funding deadline soon","Open Arket to check your trade funding."],
  payment_due:["Payment window ending","Review your trade before the deadline."],
  recover:["Funds ready to return","Open Arket to review your return."],
  offer_due:["Offer ending soon","Review the listing time in Arket."],
  escrow_due:["Check your escrow","Open Arket to check whether renewal needs your attention."],
  case_reply:["Arbiter reply","Open Arket to read your private message."],
  statement_due:["Statement deadline soon","Submit your dispute statement before time runs out."],
  message:["New trade message","Your trading partner sent you a message."],
  cancel:["Cancellation requested","Your trading partner is waiting for your reply."],
  declined:["Cancellation declined","Your trade is still open. Review the next step."],
  cancelled:["Trade cancelled","Open your trade to check the return of funds."],
  dispute:["Dispute opened","Each trader has 24 hours to submit a statement."],
  ruling:["Ruling available","Review the decision in your trade."],
  follow_up:["Your trade needs attention","Open Arket to review your options."],
  completed:["Trade complete","Your receipt is ready in Arket."],
  resolved:["Dispute settled","Your settlement details are ready in Arket."],
  multiple:["New trade updates","Open your inbox to catch up on your trades."],
} satisfies Record<TradeNotice["kind"],[string,string]>;

const openInbox=()=>window.dispatchEvent(new Event("arket-open-updates"));

// Most mobile browsers require showNotification() on an active registration.
// Keep its scope away from the wallet. navigator.serviceWorker.ready would
// wait for a worker controlling this document, which we intentionally avoid.
async function notificationWorker(){
  const url=new URL(workerURL,location.href);
  const registration=await navigator.serviceWorker.register(url,{
    scope:new URL("./trade-alerts/",url).pathname,updateViaCache:"none",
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
  let mobile:ReturnType<typeof notificationWorker>|undefined;
  let version=0;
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
    version++;
    closeDesktop();
    const worker=mobile;
    if(worker)void enqueue(async()=>{
      const {registration}=await worker;
      for(const notice of await registration.getNotifications({tag}))notice.close();
    });
  };
  const click=(event:MessageEvent)=>{
    if(event.data===tag&&event.origin===location.origin)openInbox();
  };

  return {
    granted,
    request:()=>Notification.requestPermission(),
    listen(){
      // Browser privacy controls can deny access to this getter.
      try{
        const service=navigator.serviceWorker;
        service?.addEventListener("message",click);
        return ()=>service?.removeEventListener("message",click);
      }catch{return;}
    },
    clear,
    async show(kind:TradeNotice["kind"],portrait?:string){
      if(!granted())return;
      const ticket=++version;
      const [title,body]=copy[kind];
      const icon=portrait?"data:image/png;base64,"+portrait:"/assets/brand/fox.svg";
      const options={body,tag,icon};
      closeDesktop();
      if(!mobile){
        try{
          const notice=new Notification(title,options);
          current=notice;
          notice.onclick=()=>{
            if(current!==notice)return;
            closeDesktop();
            window.focus();
            openInbox();
          };
          return;
        }catch(error){
          if(!(error instanceof TypeError)||!navigator.serviceWorker)return;
        }
      }
      mobile??=notificationWorker().catch(error=>{mobile=undefined;throw error;});
      const {registration,client}=await mobile;
      await enqueue(async()=>{
        if(ticket===version&&granted())await registration.showNotification(title,{...options,data:client});
      });
    },
  };
}
