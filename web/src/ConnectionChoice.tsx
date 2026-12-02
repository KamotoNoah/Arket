import { useCallback, useEffect, useState } from "react";
import { Button, Dialog, Notice } from "./ui/controls";

type Route = "direct" | "tor";
type Connection = [Route | "", "first" | "running" | "offline" | "starting", boolean?, boolean?];
const native = globalThis as typeof globalThis & {
  arketAndroidShell?: true;
  arketMobileShell?: true;
  __TAURI__?: { core: { invoke<T>(command: string, args?: object): Promise<T> } };
};
export const androidShell=import.meta.env?.MODE==="native"&&native.arketAndroidShell===true;
export const mobileShell=androidShell||(import.meta.env?.MODE==="native"&&native.arketMobileShell===true);
const shell=native.__TAURI__;
async function change(choice:Route,retry=false,lock=false){
  const apply=()=>shell!.core.invoke<void>("set_connection",{choice,retry});
  if(!lock)return apply();
  if(location.pathname==="/connection.html"){
    // A failed saved-Tor startup can leave an otherwise resumable vault.
    const {invalidateSavedSession}=await import("./wallet/reload-session");
    await invalidateSavedSession();
    return apply();
  }
  const {withLockedWalletForRestart}=await import("./wallet/client");
  return withLockedWalletForRestart(apply);
}
export const resetTorConnection=()=>change("tor",true,true);

function Options({onDone,onBusy}: {onDone?:()=>void;onBusy?:(busy:boolean)=>void}){
  const [connection,setConnection]=useState<Connection>();
  const [selected,setSelected]=useState<Route>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  useEffect(()=>{
    let current=true;
    void shell?.core.invoke<Connection>("connection_choice").then(value=>{
      if(!current)return;
      setConnection(value);
      setSelected(value[0]||undefined);
      if(value[1]!=="starting"||onDone)return;
      setBusy(true);
      void change("tor").catch(reason=>{
        if(!current)return;
        setConnection(["tor","offline",value[2],value[3]]);
        setError(typeof reason==="string"?reason:"Could not start Tor. Arket has not switched to Direct.");
        setBusy(false);
      });
    }).catch(()=>{if(current)setError("Could not read the saved connection preference.");});
    return ()=>{current=false;};
  },[onDone]);

  function submit(choice=selected){
    if(!choice||!connection||busy)return;
    if(onDone&&connection[0]===choice){onDone();return;}
    setBusy(true);onBusy?.(true);setError("");
    void change(choice,false,!!connection[0]&&connection[0]!==choice).catch(async reason=>{
      const state=await shell!.core.invoke<Connection>("connection_choice").catch(()=>connection);
      setConnection(state);
      setError(typeof reason==="string"?reason:reason instanceof Error?reason.message:"Could not change the connection.");
      setBusy(false);onBusy?.(false);
    });
  }
  const running=connection?.[1]==="running";
  const restart=!!selected&&(running||androidShell&&connection?.[1]==="offline")&&selected!==connection?.[0];
  const directOnly=connection?.[2]===false;
  const restarting=onDone||running;
  if(connection?.[3]===false) return <>
    {!onDone&&<header><h1>Connect through Tor</h1><p>Arket uses Tor on this installation. It hides your IP address from the services Arket uses.</p></header>}
    {onDone&&<p>This installation uses Tor.</p>}
    {(error||directOnly||connection[1]==="offline")&&<Notice tone="caution">{error||"Tor is unavailable right now."}</Notice>}
    <Button variant="primary" disabled={busy||directOnly&&!onDone} onClick={()=>onDone?onDone():submit("tor")}>
      {busy?"Starting Tor…":onDone?"Done":connection[1]==="offline"?"Retry Tor":"Connect through Tor"}
    </Button>
  </>;
  return <>
    {!onDone&&<header>
      <h1>{running?"Connection settings":"How should Arket connect?"}</h1>
      <p>{directOnly?"Tor is unavailable on this installation. Arket will not connect directly without your choice.":`This choice applies only to this installation. You can change it in ${mobileShell?"Settings → Preferences":"Settings → Connection"}.`}</p>
    </header>}
    <form className="connection-options" onSubmit={event=>{event.preventDefault();submit();}}>
      <fieldset disabled={!connection||busy}>
        <legend className="sr-only">Connection type</legend>
        <label><input name="route" type="radio" checked={selected==="direct"} onChange={()=>setSelected("direct")}/>
          <span><strong>Direct connection</strong><small>Usually faster. Connections stay encrypted, but the services Arket uses can see your IP address.</small></span>
        </label>
        {connection&&!directOnly&&<label><input name="route" type="radio" checked={selected==="tor"} onChange={()=>setSelected("tor")}/>
          <span><strong>Use Tor</strong><small>Hides your IP address from those services. It can be slower, and some services may block it. Tor does not hide information you share in a trade.</small></span>
        </label>}
      </fieldset>
      {onDone&&directOnly&&<p>Tor is unavailable on this installation.</p>}
      {restart&&<p>{androidShell?"Arket will close. Reopen it to use the new connection.":"Arket will restart and lock the wallet."} Saved operations are retained.</p>}
      {(error||connection?.[1]==="offline")&&<Notice tone="caution">{error||"Tor is unavailable. Arket has not switched to Direct."}</Notice>}
      <Button variant="primary" type="submit" disabled={!connection||!selected||busy||directOnly&&selected==="tor"}>
        {busy?"Applying connection choice…":restart?(androidShell?"Save and close":"Save and restart"):restarting?"Done":connection?.[1]==="offline"&&selected==="tor"?"Retry Tor":"Continue"}
      </Button>
    </form>
  </>;
}

export function ConnectionScreen(){
  return <main className="connection-setup">
    <img src="/assets/brand/wordmark.svg" width="86" alt="Arket"/>
    <Options/>
  </main>;
}

export function ConnectionSettings({nativeMenu=false}:{nativeMenu?:boolean}){
  const [open,setOpen]=useState(false),[busy,setBusy]=useState(false);
  useEffect(()=>{
    if(!nativeMenu)return;
    const show=()=>setOpen(true);
    window.addEventListener("arket-connection-settings",show);
    return ()=>window.removeEventListener("arket-connection-settings",show);
  },[nativeMenu]);
  const close=()=>{if(!busy)setOpen(false);};
  // Stable callback while the dialog is open: editing a radio option must not
  // reread or overwrite the installed route.
  const done=useCallback(()=>setOpen(false),[]);
  return <>
    {!nativeMenu&&<Button variant="quiet" onClick={()=>setOpen(true)}>Connection settings</Button>}
    <Dialog title="Connection settings" description="This applies only to this installation." open={open} onClose={close}>
      <Options onDone={done} onBusy={setBusy}/>
    </Dialog>
  </>;
}
