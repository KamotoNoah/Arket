import {useEffect, useLayoutEffect, useRef, useState} from "react";
import {RefreshCw} from "lucide-react";
import {copyPrivate,installed} from "../installed";
import {Notice} from "../ui/controls";
import {wallet, reconciling, type DeviceVaultAccess} from "./client";
import {RecoveryFailure, type WalletState} from "./types";

type Scope =
  | "deposits"
  | "delegation"
  | "readReceipts"
  | "setup"
  | "wallet"
  | "services"
  | "device"
  | "biometric"
  | "financial"
  | "send"
  | "receive"
  | "lnurl"
  | "phrase";

export function useWalletActions(state:WalletState) {
  const current=useRef(state);
  current.current=state;
  const [pending, setPending] = useState<Partial<Record<Scope, string>>>({}),
    [errors, setErrors] = useState<Partial<Record<Scope, Error>>>({});
  async function run(
    scope: Scope,
    label: string,
    action: () => Promise<unknown>,
  ) {
    const account = state.accountID;
    const session = state.sessionActor;
    const isCurrent = () =>
      current.current.accountID === account &&
      current.current.sessionActor === session;
    setPending((old) => ({ ...old, [scope]: label }));
    setErrors((old) => ({ ...old, [scope]: undefined }));
    try {
      await action();
    } catch (error) {
      if (isCurrent())
        setErrors((old) => ({
          ...old,
          [scope]:
            error instanceof Error
              ? error
              : new Error(
                  "This action could not be completed. Its saved records are still on this device.",
                ),
        }));
    } finally {
      if (isCurrent() || scope === "setup")
        setPending((old) => ({ ...old, [scope]: undefined }));
    }
  }
  function feedback(scope: Scope) {
    const error = errors[scope];
    return (
      <>
        {pending[scope] && scope !== "setup" ? (
          <p className="loading-status" role="status">
            <RefreshCw className="pending-icon" aria-hidden="true" />
            {pending[scope]}
          </p>
        ) : null}
        {error && !(scope==="services"&&error instanceof RecoveryFailure&&state.recoveryIssue?.kind===error.issue.kind&&state.recoveryIssue.service===error.issue.service) && (
          <Notice
            tone={reconciling(error) ? "caution" : "danger"}
            role={reconciling(error) ? "status" : "alert"}
          >
            {error.message}
          </Notice>
        )}
      </>
    );
  }
  useLayoutEffect(()=>{
    if(state.status==="locked"||state.status==="empty"||state.loggingOut){
      setPending({});
      setErrors({});
    }
  },[state.status]);
  return {current,run,feedback,pending,errors,setErrors};
}

export function useDeviceAccess(state:WalletState,showDeviceAccess:boolean){
  const [deviceAccess,setDeviceAccess]=useState<DeviceVaultAccess>();
  useEffect(()=>{
    let current=true;
    setDeviceAccess(undefined);
    if(!showDeviceAccess)return;
    const refresh=()=>void wallet.deviceVaultStatus().then(value=>{if(current)setDeviceAccess(value);}).catch(()=>{});
    refresh();
    if(state.status==="unlocked")window.addEventListener("arket-wake",refresh);
    return ()=>{current=false;window.removeEventListener("arket-wake",refresh);};
  },[showDeviceAccess,state.status,state.sessionActor]);
  return [deviceAccess,setDeviceAccess] as const;
}

export function usePrivatePhrase(sensitive:boolean){
  const [visible, setVisible] = useState(false),
    [phraseCopied, setPhraseCopied] = useState(false);
  async function copyPhrase(phraseText:string){
    try{
      await copyPrivate(phraseText.trim().replace(/\s+/g," "));
      setPhraseCopied(true);
      window.setTimeout(()=>setPhraseCopied(false),2000);
    }catch{setPhraseCopied(false);}
  }
  useLayoutEffect(()=>{
    if(!sensitive)return;
    void installed?.invoke("protect_screen",{active:true}).catch(()=>{});
    const hide=()=>setVisible(false);
    const cover=()=>{if(document.hidden)hide();};
    const copy=(event:ClipboardEvent)=>{
      if(!installed||event.defaultPrevented)return;
      const selection=window.getSelection();
      const region=document.querySelector("[data-phrase-grid][data-revealed]");
      // A selection can start outside the grid. Never copy a password field.
      if(!region||!selection?.containsNode(region,true)||selection.isCollapsed)return;
      event.preventDefault();
      void copyPrivate(selection.toString()).catch(()=>setPhraseCopied(false));
    };
    document.addEventListener("copy",copy);
    document.addEventListener("visibilitychange",cover);
    window.addEventListener("arket-hide",hide);
    window.addEventListener("arket-suspend",hide);
    return ()=>{
      document.removeEventListener("copy",copy);
      document.removeEventListener("visibilitychange",cover);
      window.removeEventListener("arket-hide",hide);
      window.removeEventListener("arket-suspend",hide);
      void installed?.invoke("protect_screen",{active:false}).catch(()=>{});
    };
  },[sensitive]);
  return {visible,setVisible,phraseCopied,setPhraseCopied,copyPhrase};
}
