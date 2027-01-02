import {fromBase64,toBase64} from "../protocol";
import {DEPLOYMENT} from "../deployment";
import {installed as shell,mobileShell,androidShell,desktopShell,appVisible as visible} from "../installed";
import {nativeTor} from "../tor-capability";
import {bindOnionRelays} from "../onion-bridge";
import { useSyncExternalStore } from "react";
import {handoverAdmission} from "./command-admission";
import {loadVault,removeVault,walletLockName,walletLockWaitMs,vaultDeviceBinding} from "./vault";
import {readLockMinutes,reloadTicket,savedSession,writeLockMinutes,type LockMinutes} from "./reload-session";
import { WalletStorageError, FinancialBusy,WalletPaymentPending,FinancialPending,PublishRefusal,RecoveryFailure,recoveryMessage,type RecoveryIssue,type WalletCommand,type WalletReply,type WalletState,type TorRoute } from "./types";
export const reconciling=(error:unknown)=>error instanceof FinancialPending;
function download(name:string,blob:Blob){
  const url=URL.createObjectURL(blob);
  const link=document.createElement("a");link.href=url;link.download=name;link.click();URL.revokeObjectURL(url);
}

export {nativeTor};
let torRoute:TorRoute|undefined=nativeTor?"idle":undefined;
let worker: Worker | undefined;
let releaseOnionRelays: (()=>void) | undefined;
// No wallet or room references cross auto-lock. A browser keeps only its
// notification handle. Android additionally requires active Trade sync.
type AlertTarget={browser?:ReturnType<typeof import("../trade/browser-notifications").browserNotifications>};
let backgroundSync=false,armed:AlertTarget|undefined;
let lockedAlerts:(AlertTarget&{epoch:number;stopTaps?:()=>void})|undefined;
let inboxOnUnlock=false;
function openLockedInbox(){
  if(lockedAlerts)inboxOnUnlock=true;
}
export function takeLockedInbox(){
  const pending=inboxOnUnlock;
  inboxOnUnlock=false;
  return pending;
}
export function armTradeSync(browser:AlertTarget["browser"]){
  const target={browser};
  armed=target;
  return ()=>{if(armed===target)armed=undefined;};
}
export const keepingTradeSync=()=>!!lockedAlerts;
function endTradeSync(){
  if(!lockedAlerts)return;
  const alerts=lockedAlerts;
  lockedAlerts=undefined;
  globalThis.removeEventListener?.("arket-open-updates",openLockedInbox);
  globalThis.removeEventListener?.("arket-open-inbox",openLockedInbox);
  try{alerts.stopTaps?.();alerts.browser?.clear();}catch{/* The OS may withdraw permission. */}
  if(androidShell)void shell?.invoke("trade_notification",{kind:"stop"}).catch(()=>{});
}
function beginTradeSync(epoch:number){
  if(!armed)return;
  try{
    const {browser}=armed;
    if(!androidShell&&!desktopShell&&!browser?.granted())return;
    if(browser)browser.clear();
    else void shell?.invoke("trade_notification",{kind:androidShell?"locked":"clear"}).catch(()=>{});
    lockedAlerts={browser,epoch,stopTaps:browser?.listen()};
    globalThis.addEventListener("arket-open-updates",openLockedInbox);
    globalThis.addEventListener("arket-open-inbox",openLockedInbox);
  }catch{endTradeSync();}
}
if(androidShell){
  globalThis.addEventListener("arket-suspend",event=>{backgroundSync=(event as CustomEvent).detail===true;});
  globalThis.addEventListener("arket-wake",()=>{backgroundSync=false;});
}
// Optional local diagnostics observes the existing worker; it never starts a wallet.
let workerDiagnosticObserver:((worker:Worker|undefined)=>void)|undefined;
export function observeWalletWorker(observer:(worker:Worker|undefined)=>void) {
  workerDiagnosticObserver=observer;if(worker)observer(worker);
  return ()=>{if(workerDiagnosticObserver===observer)workerDiagnosticObserver=undefined;};
}
// Invalidate continuity immediately; defer one transport wake for an actual
// offline/hidden episode. Focus alone neither reconnects nor starts a wallet.
let interrupted=false,resumeTimer:ReturnType<typeof setTimeout>|undefined;
let canRest=false,marketIdle=false,offline=false,backgroundWake=false;
function syncVisibility(){
  const idle=canRest&&!visible()&&state.status==="unlocked";
  if(idle===marketIdle)return;
  marketIdle=idle;
  worker?.postMessage({command:{method:"marketIdle",idle}});
  if(!idle&&!visible()){interrupted=true;resume(true);}
}
function resume(background=false){
  if(!interrupted||(!visible()&&!background)||expireIdle()||offline||globalThis.navigator?.onLine===false)return;
  if(resumeTimer){backgroundWake||=background;interrupted=false;return;}
  const instance=worker,session=state.sessionActor;
  interrupted=false;
  if(!instance||state.status!=="unlocked")return;
  backgroundWake=background;
  resumeTimer=setTimeout(()=>{
    resumeTimer=undefined;
    if(worker!==instance||state.sessionActor!==session||state.status!=="unlocked")return;
    if((!visible()&&(!backgroundWake||marketIdle))||offline||globalThis.navigator?.onLine===false){interrupted=true;return;}
    instance.postMessage({command:{method:"resume"}});
    if(state.preparation?.phase==="paused")void prepare();
  },100);
}
function networkChanged(online:boolean){
  offline=!online;
  for(const listener of listeners)listener();
  worker?.postMessage({command:{method:"networkChanged"}});
  interrupted=true;
  if(online)resume(!!shell&&!marketIdle);
}
for(const event of ["offline","online"])globalThis.addEventListener?.(event,()=>networkChanged(event==="online"));
function onVisibility(){
  syncVisibility();
  if(!visible()){interrupted=true;persistActivity();}
  else foreground();
}
globalThis.document?.addEventListener("visibilitychange",onVisibility);
if(shell){
  globalThis.addEventListener("arket-visibility",onVisibility);
  globalThis.addEventListener("arket-wake",()=>{interrupted=true;foreground();});
  globalThis.addEventListener("arket-network",()=>networkChanged(true));
  globalThis.addEventListener("arket-offline",()=>networkChanged(false));
}
function foreground(){
  if(!visible()||expireIdle())return;
  resume();
  if(state.status==="locked"&&!loggingOut&&calls.size===0)void resumeSavedSession().catch(()=>{});
}
globalThis.addEventListener?.("focus",foreground);
globalThis.addEventListener?.("pageshow",event=>{if((event as PageTransitionEvent).persisted){interrupted=true;resume();}});
let state: WalletState = { status: "loading", connected: false, ...(nativeTor?{torRoute}:{}) };
const listeners = new Set<() => void>();
const marketSubscribers=new Map<string,{change:(change:import("../protocol").Change)=>void;state:(error?:Error)=>void}>();
const chatResults=new Set<(result:import("./types").ChatResult)=>void>();
const calls = new Map<
  string,
  { resolve: (reply: WalletReply) => void; reject: (error: Error) => void; display?: (reply: WalletReply) => void; resumeTicket?:string }
>();
const reads = new Map<string, Promise<WalletReply>>();
let preparationAttempt=0;
let preparing: { session: string; work: Promise<void>; admission:Promise<void> } | undefined;
let loggingOut:Promise<void>|undefined;
let restarting=false;
let idleTimer:ReturnType<typeof setTimeout>|undefined;
let lastActive=0;
let lockEpoch=0;
let idleMinutes:LockMinutes=readLockMinutes();
function expireIdle(){
  if(state.status!=="unlocked"||!idleMinutes||Date.now()-lastActive<idleMinutes*60_000)return false;
  lockWorker("Wallet locked after inactivity.",undefined,{
    listen:androidShell?backgroundSync:!visible()||globalThis.document?.hasFocus?.()===false,
  });
  return true;
}
function scheduleIdle(){
  clearTimeout(idleTimer);idleTimer=undefined;
  if(state.status!=="unlocked"||!idleMinutes)return;
  if(!expireIdle())idleTimer=setTimeout(scheduleIdle,Math.max(0,lastActive+idleMinutes*60_000-Date.now()));
}
// The saved session outlives this page: a reopen continues the same unlocked
// wallet until the idle deadline, explicit lock or logout.
function persistActivity(mode:"initial"|"periodic"|"flush"="flush"){
  if(state.status==="unlocked")savedSession.persistActivity(lastActive,idleMinutes,mode);
}
function walletActivity(event:Event){
  if(state.status!=="unlocked"||!event.isTrusted||expireIdle())return;
  const previous=lastActive;
  lastActive=Date.now();
  if(lastActive-previous>=1000)scheduleIdle();
  persistActivity("periodic");
}
for(const event of ["pointerdown","keydown","wheel"])
  globalThis.document?.addEventListener(event,walletActivity,{capture:true,passive:true});
globalThis.addEventListener?.("pagehide",()=>{
  if(state.status!=="unlocked"||expireIdle())return;
  persistActivity();
});
// One writer per browser profile. A newer tab asks an idle unlocked tab to
// yield; a tab with an in-flight effect keeps the writer until it finishes.
let activeEffects=0;
const handover=typeof BroadcastChannel==="function"?new BroadcastChannel(`arket-wallet-handover:${DEPLOYMENT}`):undefined;
(handover as {unref?:()=>void}|undefined)?.unref?.();
handover?.addEventListener("message",(event:MessageEvent<unknown>)=>{
  const account=(event.data as {account?:unknown}|null)?.account;
  if(typeof account==="string"&&account===state.accountID&&state.status==="unlocked"&&!activeEffects&&!expireIdle()){
    persistActivity();worker?.postMessage({command:{method:"yieldWriter",account}});
  }
});
function update(next: WalletState,resumedActivity?:number) {
  // Opening progress belongs to this client session; worker snapshots remain
  // the authority for balance, backups and device permission.
  if (next.sessionActor && next.sessionActor === state.sessionActor && !next.preparation){
    const resumed = !state.connected && next.connected && state.preparation?.phase==="paused" &&
      !next.discoveryRequired && !next.marketRecoveryRequired;
    next = { ...next, preparation: resumed ? {phase:"ready"} : state.preparation };
  }
  const opened=next.status==="unlocked"&&(state.status!=="unlocked"||next.sessionActor!==state.sessionActor);
  state = nativeTor?{...next,torRoute}:next;
  if(opened){handover?.postMessage("stopLockedNotices");endTradeSync();idleMinutes=readLockMinutes();lastActive=resumedActivity??Date.now();scheduleIdle();}
  for (const listener of listeners) listener();
}
function lockWorker(message:string,next?:WalletState,{terminate,yielded=false,listen}:
  {terminate?:boolean;yielded?:boolean;listen?:boolean}={}) {
  lockEpoch++;
  inboxOnUnlock=false;
  endTradeSync();
  next??={status:state.status==="backup"?"empty":"locked",connected:false};
  clearTimeout(idleTimer);idleTimer=undefined;
  savedSession.close(yielded);
  canRest=marketIdle=false;
  clearTimeout(resumeTimer);resumeTimer=undefined;interrupted=false;
  const active=worker;
  if(terminate){
    worker=undefined;
    releaseOnionRelays?.();
    releaseOnionRelays=undefined;
    if(nativeTor)torRoute="idle";
    workerDiagnosticObserver?.(undefined);
    active?.terminate();
  }else if(active&&!yielded){
    if(listen&&state.status==="unlocked")beginTradeSync(lockEpoch);
    active.postMessage({command:{method:"lock",notice:lockedAlerts?.epoch} satisfies WalletCommand});
  }
  for(const call of calls.values())call.reject(new Error(message));
  calls.clear();marketSubscribers.clear();chatResults.clear();
  reads.clear();
  preparing = undefined;
  update(next);
}

function prepare(retryPaused=false): Promise<void> {
  const session=state.sessionActor,instance=worker;
  if(!session||!instance||state.status!=="unlocked"||(nativeTor&&torRoute!=="ready"))return Promise.resolve();
  if(preparing?.session===session&&!(retryPaused&&state.preparation?.phase==="paused"))return preparing.work;
  if(state.connected&&!state.discoveryRequired&&!state.marketRecoveryRequired&&state.preparation?.phase==="ready")
    return Promise.resolve();
  const attempt=++preparationAttempt;
  const current=()=>attempt===preparationAttempt&&worker===instance&&state.sessionActor===session&&state.status==="unlocked";
  const progress=(phase:NonNullable<WalletState["preparation"]>["phase"],message?:string,issue?:RecoveryIssue)=>{
    if(current())update({...state,preparation:{phase,message,issue}});
  };
  const restoreFailed=(error:unknown)=>{
    if(!current()||!state.marketRecoveryRequired)return;
        const issue=error instanceof RecoveryFailure?error.issue:{kind:"invalid" as const};
        const message=issue.kind==="check_failed"||issue.kind==="bitcoin_unavailable"||issue.kind==="unavailable"?recoveryMessage(issue)
          :issue.kind==="incomplete"
            ?"Account history couldn't be verified. Use your original recovery services or a device with saved records."
            :issue.kind==="unresolved"
              ?"A saved operation needs provider confirmation. Restoring backups cannot establish its outcome."
              :issue.kind==="authority"
                ?"The trade service could not check this device's access. Try again when it reconnects."
                :"Arket could not verify the saved trade records. Keep the original copies.";
    progress("paused",message,issue);
  };
  let finishAdmission!:()=>void;
  const admission=new Promise<void>(resolve=>{finishAdmission=resolve;});
  const work=(async()=>{
    try{
      progress("connecting");
      await rpc({method:"configure"});
      if(!current())return;
      if(!state.connected)await rpc({method:"connect"});
      if(!current())return;
      // Independent read-only work starts together. A held SDK scan must
      // not prevent authenticated reservation admission or unrelated balances.
      const restoration=state.marketRecoveryRequired?(async()=>{
        try{await rpc({method:"restoreReservations"});}
        catch(error){
          if(!current()||!state.marketRecoveryRequired)return;
          // The same authenticated restore used in Settings is also the
          // account opener's fallback. An outage/empty coordinator archive is
          // not permission to spend, nor a reason to ignore configured backups.
          if(!(error instanceof RecoveryFailure)||!["unavailable","incomplete"].includes(error.issue.kind)||!state.relays?.length||state.recoveryVerified)
            return error;
          progress("records");
          try{await rpc({method:"recovery",relays:state.relays});}
          catch(backupError){return backupError;}
          return state.marketRecoveryRequired?error:undefined;
        }
      })():Promise.resolve(undefined);
      void restoration.then(error=>{if(error)restoreFailed(error);finishAdmission();},error=>{restoreFailed(error);finishAdmission();});
      let discoveryMessage:string|undefined;
      if(state.discoveryRequired){
        progress("discovery");
        try{await rpc({method:"discover"});}
        catch(error){discoveryMessage=error instanceof Error?error.message:undefined;}
        if(!current())return;
        // A failed scan retains partial SDK descriptors and observation.
        if(!state.connected)await rpc({method:"connect"});
      }
      if(!current())return;
      if(state.marketRecoveryRequired&&state.preparation?.phase!=="paused")progress("records");
      const restoreError=await restoration;
      if(!current())return;
      if(restoreError&&state.marketRecoveryRequired)return;
      if(state.discoveryRequired){
        progress("paused",discoveryMessage??"We couldn't finish finding your funds. The amount shown is partial; retry to continue.");
        return;
      }
      progress("ready");
    }catch{
      if(!current())return;
      progress("paused",state.preparation?.phase==="discovery"
        ?"We couldn't finish finding your funds. Your wallet is still saved on this device. Try again to continue."
        :"Couldn’t update your balance. Your wallet is saved on this device.");
    }
  })().finally(()=>{finishAdmission();if(preparing?.work===work)preparing=undefined;});
  preparing={session,work,admission};
  return work;
}
function rpc(command: WalletCommand): Promise<WalletReply> {
  if (!["inspect", "configure", "connect", "activity", "destination", "recovery", "discover", "restoreReservations", "prepareExits", "send", "checkPayment", "receiveLightning", "quoteLightning", "payLightning"].includes(command.method)) return send(command);
  const key = JSON.stringify(command);
  const current = reads.get(key);
  if (current) return current;
  const result = send(command).finally(() => {if(reads.get(key)===result)reads.delete(key);});
  reads.set(key, result);
  return result;
}
function send(command: WalletCommand, transfer:Transferable[]=[], display?:(reply:WalletReply)=>void): Promise<WalletReply> {
  if(loggingOut)return Promise.reject(new Error("Logout is finishing."));
  if(restarting&&command.method!=="lockForRestart")return Promise.reject(new Error("The connection is restarting."));
  if (
    !worker &&
    !["inspect", "unlock", "create", "restore"].includes(command.method)
  )
    return Promise.reject(new Error("Unlock your wallet first."));
  try { worker ??= start(); }
  catch { return Promise.reject(new Error("Could not start the wallet worker. Reload Arket and retry.")); }
  const blocksHandover=handoverAdmission(command.method)==="posted";
  if(blocksHandover)activeEffects++;
  return new Promise<WalletReply>((resolve, reject) => {
    const id = crypto.randomUUID();
    calls.set(id, { resolve, reject, display, resumeTicket:command.method==="inspect"?command.handoff?.ticket:undefined });
    try { worker!.postMessage({ id, command },transfer); }
    catch {
      calls.delete(id);
      reject(new Error("The wallet could not receive this request."));
    }
  }).finally(()=>{if(blocksHandover)activeEffects--;});
}
function start(): Worker {
  if(nativeTor)torRoute="connecting";
  const instance = new Worker(new URL("./worker.ts", import.meta.url), {
    type: "module",
    name: nativeTor ? "arket-wallet-tor" : new URLSearchParams(globalThis.location?.search).get('diagnostics')==='1' ? "arket-wallet-diagnostics" : "arket-wallet",
  });
  if(nativeTor)releaseOnionRelays=bindOnionRelays(instance);
  workerDiagnosticObserver?.(instance);
  instance.onmessage = (event) => {
    if(worker!==instance)return; // Ignore queued replies from a locked/failed worker.
    if(event.data.lockedNotice!==undefined){
      if(lockedAlerts&&lockedAlerts.epoch===event.data.lockedNotice&&state.status==="locked"){
        if(event.data.updated!==true)endTradeSync();
        else if(lockedAlerts.browser)void lockedAlerts.browser.show("private").catch(()=>{});
        else void shell?.invoke("trade_notification",{kind:"private"}).catch(()=>{});
      }
      return;
    }
    if(event.data.writerYielded){lockWorker("Wallet opened in another tab.",undefined,{yielded:true});return;}
    if(nativeTor&&typeof event.data.torReady==="boolean"){
      const next=event.data.torReady?"ready":torRoute==="ready"||torRoute==="reconnecting"?"reconnecting":torRoute==="idle"?"idle":"retrying";
      if(torRoute!==next){
        torRoute=next;update(state);
        if(next==="ready"){
          const session=state.sessionActor, opening=preparing?.work;
          if(!opening)void prepare();
          else void opening.then(()=>{
            if(worker===instance&&session===state.sessionActor&&torRoute==="ready"&&state.preparation?.phase==="paused")void prepare();
          });
        }
      }
      return;
    }
    // A lock cancels calls but keeps the transport. A late refusal carries
    // the old wallet snapshot alongside its id, outside the result object.
    const call = calls.get(event.data.id);
    if(event.data.id && !call)return;
    if(event.data.state&&(state.status==="unlocked"||event.data.state.status!=="unlocked"))update(event.data.state);
    if(event.data.chat){
      for(const notify of chatResults)notify(event.data.chat);
      return;
    }
    if(event.data.serviceEvent){const update=event.data.serviceEvent,subscriber=marketSubscribers.get(update.observer);if(subscriber){if(update.change)subscriber.change(update.change);else subscriber.state(update.error?Object.assign(new Error(update.error),{code:update.code}):undefined);}return;}
    if (!call) return;
    if(event.data.display){call.display?.(event.data.display);return;}
    calls.delete(event.data.id);
    if (event.data.error) call.reject(event.data.storageIssue?new WalletStorageError(event.data.storageIssue):event.data.publishIssue?new PublishRefusal(event.data.publishIssue,event.data.error):event.data.recoveryIssue
      ?new RecoveryFailure(event.data.recoveryIssue)
      :event.data.pending==="wallet"?new WalletPaymentPending(event.data.error)
      :event.data.pending==="busy"?new FinancialBusy(event.data.error):event.data.pending==="effect"?new FinancialPending(event.data.error):new Error(event.data.error));
    else {
      const result = event.data.result as WalletReply;
      let resumedActivity:number|undefined;
      if(result.state?.status==="unlocked"&&call.resumeTicket){
        resumedActivity=savedSession.confirmResume(call.resumeTicket);
        if(resumedActivity===undefined){
          lockWorker("The saved session expired.");
          call.reject(new Error("The saved session expired."));
          return;
        }
      }
      if(result.reload){
        void savedSession.save(result.reload,()=>{
          if(result.state)update(result.state);
          persistActivity("initial");
          call.resolve(result);
        }).then(current=>{
          if(!current)call.reject(new Error("Wallet session changed."));
        },call.reject);
      }else{
        if(result.state)update(result.state,resumedActivity);
        call.resolve(result);
      }
    }
  };
  const failed = (event: Event) => {
    event.preventDefault();
    if(worker!==instance)return;
    const opening: WalletState | undefined = state.status==="loading"||state.status==="empty"||state.status==="backup"
      ? {status:"unavailable",openingIssue:"worker",connected:false} : undefined;
    lockWorker("The wallet worker stopped. Unlock again and check activity before repeating an action.",opening,{terminate:true});
  };
  instance.onerror = instance.onmessageerror = failed;
  return instance;
}
// Terminal sessions end with the process. Never issue or redeem a browser
// reload ticket for an unattended command or MCP server.
const sessionOnly=mobileShell||import.meta.env?.MODE==="terminal";
function reloadOptions(){
  // A phone process can disappear without observing a subsequent device
  // lock. Restore navigation after reauthentication, never an old unlock.
  if(sessionOnly)return {};
  const ticket=reloadTicket();
  return ticket?{reloadTicket:ticket}:{};
}
const deviceShell=mobileShell?shell:undefined;
export type DeviceVaultAccess={available:boolean;enabled:boolean;noneEnrolled:boolean};
let deviceVaultBusy:Promise<void>|undefined;
if(shell)globalThis.addEventListener("arket-lock",event=>{
  if(loggingOut||restarting||state.status==="unavailable")return;
  if(state.status==="empty"&&!calls.size)return;
  const listen=(event as CustomEvent).detail===true;
  if(listen&&state.status==="locked"&&keepingTradeSync()&&!calls.size){
    lockEpoch++; // Invalidate a pending biometric response even on a repeated screen lock.
    return;
  }
  const starting=state.status==="loading";
  // Also invalidate a pending inspect, biometric prompt or unlock response.
  const setup=state.status==="empty"||state.status==="backup";
  lockWorker("Wallet locked.",setup?{status:"empty",connected:false}:undefined,
    {terminate:state.status!=="unlocked",listen});
  void savedSession.invalidate().catch(()=>{});
  if(starting){
    const locked=state;
    void loadVault().then(vault=>{if(state===locked&&!vault)update({status:"empty",connected:false});}).catch(()=>{});
  }
});
async function deviceVault<T>(action:"status"|"enable"|"unlock"|"disable",password?:string):Promise<T|undefined>{
  if(!deviceShell)return;
  const expected=action==="unlock"?"locked":"unlocked";
  if(action!=="status"&&state.status!==expected)throw new Error("Wallet changed.");
  const instance=worker,session=state.sessionActor,epoch=lockEpoch;
  const current=()=>epoch===lockEpoch&&worker===instance&&session===state.sessionActor&&(action==="status"||state.status===expected);
  // A lock can render the password screen before the OS finishes dismissing
  // the last prompt. Only a read may wait across that boundary.
  while(deviceVaultBusy){
    if(action!=="status")throw new Error("Finish the current biometric request first.");
    await deviceVaultBusy;
    if(!current())return;
  }
  let finish!:()=>void;
  deviceVaultBusy=new Promise<void>(resolve=>{finish=resolve;});
  try{
    const vault=await loadVault();
    if(!vault||!current())return;
    const binding=vaultDeviceBinding(vault);
    let key:string|undefined;
    if(action==="enable"){
      const raw=(await rpc({method:"deviceVaultKey",binding,password:password!})).deviceVaultKey!;
      try{if(!current())throw new Error("Wallet changed.");key=toBase64(raw);}finally{raw.fill(0);}
    }
    const result=await deviceShell.invoke<T&{key?:string;hardwareUnavailable?:boolean}>("device_vault",{action,binding,...(key?{key}:{})})
      .catch(()=>{throw new Error("Biometric access was not completed. Use your wallet password.");});
    if(result?.hardwareUnavailable)throw new Error("This device can’t protect the wallet key with biometrics. Use your wallet password.");
    if(!current()){
      if(action==="enable")await deviceShell.invoke("device_vault",{action:"disable",binding}).catch(()=>{});
      throw new Error("Wallet changed.");
    }
    if(action==="unlock"){
      const raw=fromBase64(result.key??"");
      if(raw.length!==32){raw.fill(0);throw new Error("Biometric access is unavailable. Use your wallet password.");}
      try{await send({method:"unlock",device:{binding,key:raw},...reloadOptions()},[raw.buffer]);}
      finally{if(raw.byteLength)raw.fill(0);}
      return;
    }
    return result;
  }finally{deviceVaultBusy=undefined;finish();}
}
export async function withLockedWalletForRestart(restart:()=>Promise<void>){
  if(restarting||loggingOut||activeEffects||deviceVaultBusy||savedSession.busy||state.status==="loading")
    throw new Error("Finish the current wallet operation before changing the connection.");
  restarting=true;
  try{
    const next=worker?(await send({method:"lockForRestart"})).state:state;
    lockWorker("Wallet locked for connection restart.",next,{yielded:true});
    await savedSession.invalidate();
    await restart();
  }finally{restarting=false;}
}

export const wallet = {
  snapshot:()=>state,
  restWhenHidden(value:boolean){
    if(!shell)return;
    canRest=value;
    syncVisibility();
  },
  warmUnlock() {
    // Start only the module. No wallet command or credential leaves the form.
    if(nativeTor||worker||state.status!=="locked"||loggingOut||restarting)return;
    try{worker=start();}catch{/* Submit will retry through the normal error path. */}
  },
  retryTorRelay() {
    if (nativeTor) worker?.postMessage({ command: { method: "retryTorRelay" } satisfies WalletCommand });
  },
  deviceVaultStatus:()=>deviceVault<DeviceVaultAccess>("status"),
  enableDeviceVault:(password:string)=>deviceVault<void>("enable",password),
  enrollDeviceVault:async()=>{
    const vault=await loadVault();
    if(deviceShell&&vault)await deviceShell.invoke<void>("device_vault",{action:"enroll",binding:vaultDeviceBinding(vault)});
  },
  disableDeviceVault:()=>deviceVault<void>("disable"),
  unlockDeviceVault:()=>deviceVault<void>("unlock"),
 offerPolicy:(refresh=false)=>send({method:"offerPolicy",refresh}).then(reply=>reply.offerPolicy!),
 paymentInstructions:(paymentMethod:string,currency:string)=>send({method:"paymentInstructions",paymentMethod,currency}).then(reply=>reply.paymentInstructions!),
 offerPresets:(values?:import("../trade/presets").OfferPreset[])=>send({method:"offerPresets",values}).then(reply=>reply.offerPresets!),
 cacheTrades:(trades:import("../protocol").Trade[])=>send({method:"cacheTrades",trades}).then(()=>{},()=>{}),
 tradeUpdateRead:(mark?:import("./storage").TradeUpdateMark)=>send({method:"tradeUpdateRead",mark}).then(reply=>reply.tradeUpdateRead!),
 watchMarket(after:string,change:(value:import("../protocol").Change)=>void,state:(error?:Error)=>void){
  const watch=crypto.randomUUID();marketSubscribers.set(watch,{change,state});
  void send({method:"serviceWatch",watch,after}).catch(state);
  return ()=>{marketSubscribers.delete(watch);if(worker)void send({method:"serviceWatch",watch}).catch(()=>{});};
 },
 service:(operation:import("../service").ServiceOperation,payload:unknown={})=>send({method:"service",operation,payload}).then(reply=>reply.service!),
  prepare,
  // Marketplace-only protection. Opening and ordinary sends never call this.
  async prepareMarketplace(){
    const instance=worker,session=state.sessionActor;
    const current=()=>worker===instance&&state.sessionActor===session&&state.status==="unlocked";
    const opening=prepare(),active=preparing;
    await (active&&active.session===session?active.admission:opening);
    if(!current()||!state.connected)throw new Error("Connect your wallet before preparing a trade.");
    if(state.marketRecoveryRequired)throw new RecoveryFailure(state.preparation?.issue??"incomplete");
  },
  async prepareTrade(trade?:import("../protocol").Trade){
    if(trade?.state==="draft"){
      if(worker&&state.status==="unlocked"&&state.connected)await rpc({method:"reviewTrade",trade});
      return;
    }
    const instance=worker,session=state.sessionActor;await wallet.prepareMarketplace();
    if(worker!==instance||state.sessionActor!==session||state.status!=="unlocked")throw new Error("Wallet session changed.");
    await rpc({method:"reviewTrade",trade});
  },
  recoverOrdinary:()=>rpc({method:"recoverOrdinary"}),
  inspect: () => rpc({ method: "inspect" }),
  create: () => rpc({ method: "create" }),
  restore: (phrase: string, password: string,ordinaryOnly=false) =>
    rpc({ method: "restore", phrase, password, ...(ordinaryOnly?{ordinaryOnly:true}:{}),...reloadOptions() }),
  unlock: (password: string) => rpc({ method: "unlock", password,...reloadOptions() }),
  recovery:(relays:string[])=>rpc({method:"recovery",relays}),
  retryBackups:()=>rpc({method:"retryBackups"}),
  retryReputation:()=>rpc({method:"retryReputation"}),
  protect: (password:string) => rpc({ method: "protect",password,...reloadOptions() }),
  setLockMinutes(value:LockMinutes){
    writeLockMinutes(value);
    idleMinutes=value;
    if(state.status==="unlocked"){lastActive=Date.now();scheduleIdle();}
  },
  reveal: (password: string) => rpc({ method: "reveal", password }),
  connect: () => rpc({ method: "connect" }),
  destination:(value:string)=>rpc({method:"destination",value}),
  async reviewLnurlArk({address,uri,amount,expiresAt}:Awaited<ReturnType<typeof import("./lnurl-payer").recipientArk>>){
    // Parse once in the connected wallet. The callback cannot substitute
    // another address or amount via a URI, or add another payment method.
    const {destinations}=await rpc({method:"destination",value:uri??address});
    const target=destinations?.[0];
    if(destinations?.length!==1||target?.rail!=="ark"||target.address!==address||
      target.amount!==(uri===undefined?undefined:amount))
      throw new Error("The Ark destination differs from the requested payment.");
    return {rail:"ark" as const,address,amount,expiresAt};
  },
  activity:(request:import("./activity").ActivityRequest)=>rpc({method:"activity",...request}),
  receiveBitcoin:(enabled?:boolean)=>rpc({method:"receiveBitcoin",enabled}),
  offlineDeposit:()=>rpc({method:"offlineDeposit"}),
  bitcoinDeposits:()=>rpc({method:"bitcoinDeposits"}),
  receiveView:(open:boolean)=>worker?.postMessage({command:{method:"receiveView",open}}),
  delegation:(enabled:boolean)=>rpc({method:"delegation",enabled}),
  readReceipts:(enabled:boolean)=>rpc({method:"readReceipts",enabled}),
  retryDelegation:()=>rpc({method:"retryDelegation"}),
  receiveLightning:(amount?:string,id?:string,reusable?:boolean)=>rpc({method:"receiveLightning",amount,id,reusable}),
  quoteLightning:(invoice:string,target?:string)=>rpc({method:"quoteLightning",invoice,target}),
  payLightning:(id:string)=>rpc({method:"payLightning",id}),
  // A reopened view needs its own read, not a promise retained by a closed one.
  lightningDetails:(id:string)=>send({method:"lightningDetails",id}),
  discover: (force?: boolean) => rpc({ method: "discover", force }),
  renew:()=>rpc({method:"renew"}),
  conversion:(action:"review"|"send"|"cancel"|"inspect",id?:string)=>rpc({method:"conversion",action,id}),
  withdrawal:(command:Omit<Extract<WalletCommand,{method:"withdrawal"}>,"method">)=>rpc({method:"withdrawal",...command}),
  escrowRenewal:(trade:import("../protocol").Trade,reviewID?:string)=>rpc({method:"escrowRenewal",trade,reviewID}),
  bitcoinRecovery:(action:"review"|"quote"|"prepare"|"sponsor"|"execute"|"stop",relays:string[],outpoint?:string,maxFee?:string,parent?:string,sponsorships?:string[],display?:(reply:WalletReply)=>void)=>
    send({method:"bitcoinRecovery",action,relays,outpoint,maxFee,parent,sponsorships},[],display),
  prepareExits: () => rpc({ method: "prepareExits" }),
  send: (address:string,amount:string,expiresAt?:number) => rpc({method:"send",address,amount,expiresAt}),
  checkPayment: (id:string) => rpc({method:"checkPayment",id}),
  prepareTradeExit: (request: import("./contracts").EscrowExitRequest) => rpc({ method:"prepareTradeExit",request }),
  webPush:async(request:import("./types").WebPushRequest)=>{
    const {webPush}=await send({method:"webPush",request});
    if(!webPush)throw new Error("Browser alert settings are unavailable.");
    return webPush;
  },
  telegram:async(request:import("./telegram").TelegramRequest)=>{
    const {telegram}=await send({method:"telegram",request});
    if(!telegram)throw new Error("Telegram settings are unavailable. Reopen Settings to try again.");
    return telegram;
  },
  tradeIDs:(display?:(reply:WalletReply)=>void)=>send({method:"tradeIDs"},[],display),
  tradeStart:(terms:import("../trade/catalog").OfferTerms)=>rpc({method:"tradeStart",terms}),
  tradeAction:(request:import("./types").TradeActionRequest)=>rpc({...request,method:"tradeAction"}),
  tradeEvidence:(trade:import("../protocol").Trade,statement:string,chatDisclosure:"all"|"none")=>rpc({method:"tradeEvidence",trade,statement,chatDisclosure}),
  caseChat:async(trade:import("../protocol").Trade,after?:string,message?:{id:string;text:string})=>
    (await rpc({method:"caseChat",trade,after,message})).caseChat!,
  tradeChat:(trade:import("../protocol").Trade,after?:string,admissionOnly?:boolean)=>rpc({method:"tradeChat",trade,after,admissionOnly}),
  markChatRead:(trade:import("../protocol").Trade,seen:string[])=>rpc({method:"tradeChat",trade:{id:trade.id},seen}),
  watchTradeChat(notify:(result:import("./types").ChatResult)=>void){
    chatResults.add(notify);
    return ()=>{chatResults.delete(notify);};
  },
  async sendTradeChat(trade:import("../protocol").Trade,text:string){
    const {chatSaved}=await rpc({method:"tradeChat",trade,text});
    if(!chatSaved)throw new Error("The message could not be saved.");
    return chatSaved;
  },
  tradeObserved:(trade:import("../protocol").Trade)=>send({method:"tradeObserved",trade}),
  bitcoinDispute:(trade:import("../protocol").Trade,action:"review"|"approve"|"handoff",id?:string,display?:(reply:WalletReply)=>void)=>
    send({method:"bitcoinDispute",trade,action,id},[],display),
  async exportExits(relays: string[]) {
    const { exitExport } = await rpc({ method: "exportExits", relays });
    if(!exitExport)throw new Error("Recovery download is unavailable.");
    download("arket-bitcoin-recovery.json.gz",new Blob([exitExport],{type:"application/gzip"}));
  },
  writer: (action:Extract<WalletCommand,{method:"writer"}>["action"]) => rpc({method:"writer",action}),
  async tradeIdentity(tradeID: string, maker?:string, awardAddress?:string) {
    const {identity,pendingAvailability}=await rpc({method:"tradeIdentity",tradeID,maker,awardAddress});
    return {...identity!,...(pendingAvailability?{pendingAvailability}:{})};
  },
  async authorizeTrade(tradeID: string, sessionActor: string) {
    return (await rpc({ method: "authorize", tradeID, sessionActor }))
      .identity!.actor;
  },
  lock() {
    // Cancelling phrase-first setup must also discard its volatile worker.
    lockWorker("Wallet locked.",undefined,{terminate:state.status==="backup"});
  },
  logout(forgetAlerts?:(signal:AbortSignal)=>Promise<void>):Promise<void>{
    if(loggingOut)return loggingOut;
    if(deviceVaultBusy)return Promise.reject(new Error("Finish the current biometric request first."));
    const account=state.accountID;
    if(state.status!=="unlocked"||!account)return Promise.reject(new Error("Unlock your wallet first."));
    // Stop signing, subscriptions, retries and queued callers before storage I/O.
    lockWorker("Wallet logged out.",{status:"loading",connected:false,loggingOut:true},{terminate:true});
    let removed=false,alertWarning:string|undefined;
    const work=(async()=>{
      // Worker termination and Web Lock release can complete on separate turns.
      await navigator.locks.request(walletLockName(account),{signal:AbortSignal.timeout(walletLockWaitMs)},async lock=>{
        if(!lock)throw new Error("This wallet is open in another tab.");
        if(deviceShell){
          const vault=await loadVault();
          if(vault?.accountID===account)await deviceShell.invoke("device_vault",{action:"disable",binding:vaultDeviceBinding(vault)});
        }
        if(forgetAlerts&&"serviceWorker" in navigator&&"PushManager" in globalThis){
          const signal=AbortSignal.timeout(3000);
          try{
            await Promise.race([
              forgetAlerts(signal),
              new Promise((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true})),
            ]);
          }catch{alertWarning="Couldn’t confirm alerts were removed. Turn off notifications for this site in your browser.";}
        }
        await removeVault(account);
        removed=true;
      });
      // An installed app returns to its connection choice: the next wallet
      // never inherits the route, and nothing opens before it is made.
      await shell?.invoke<void>("leave_wallet",{});
      update({status:"empty",connected:false,logoutError:alertWarning});
    })().catch(error=>{
      update(removed?
        {status:"empty",connected:false,logoutError:"Your saved sign-in was removed. Arket couldn’t open connection settings."}:
        {status:"locked",connected:false,logoutError:"The saved sign-in could not be removed. Your wallet is locked. Unlock it to try again."});
      throw error;
    }).finally(()=>{if(loggingOut===work)loggingOut=undefined;});
    loggingOut=work;return work;
  },
};
export const subscribeWallet = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const useWallet = () => useSyncExternalStore(subscribeWallet, () => state);
export const useOnline = () => useSyncExternalStore(subscribeWallet, () => !offline && navigator.onLine);
function resumeSavedSession(){
  if(restarting||sessionOnly)return Promise.resolve(false);
  return savedSession.resume(
    ()=>!calls.size&&(state.status==="locked"||state.status==="loading"),
    handoff=>send({method:"inspect",handoff}),
  );
}
async function openBrowserWallet(){
  // A phone may have been suspended through the lock signal. Drop any
  // persistent resume credentials before inspecting the saved envelope.
  if(sessionOnly)await savedSession.invalidate().catch(()=>{});
  else if(await resumeSavedSession())return;
  // The installed Tor window is already proxied. Its existing worker may
  // open the public coordinator route while this reads the local vault header.
  if(nativeTor){await send({method:"inspect"});return;}
  // Only the presence of the encrypted envelope is needed before unlock.
  const vault=await loadVault();
  if(!worker&&state.status==="loading")update({status:vault?"locked":"empty",connected:false});
}
if (typeof window !== "undefined")
  void openBrowserWallet().catch(error => {
    // A failed read says nothing about whether this device has a vault.
    if(state.status==="loading")update({status:"unavailable",connected:false,
      openingIssue:error instanceof WalletStorageError?error.issue:"worker"});
  });
