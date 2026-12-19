import {useEffect,useRef,useState,type ReactNode} from "react";
import type {BunkerSigner as Signer} from "nostr-tools/nip46";
import type {EventTemplate} from "nostr-tools/pure";
import {QRCodeSVG} from "qrcode.react";
import {QrCode} from "lucide-react";
import {post} from "./admin-api";
import {Button,Field,Notice} from "../ui/controls";

function requestSignal(signal?:AbortSignal){
  const timeout=AbortSignal.timeout(10_000);
  return signal?AbortSignal.any([signal,timeout]):timeout;
}

// NIP-46 requests can stay pending after the relay has accepted the event.
// Closing the signer alone does not settle these promises.
function whilePairing<T>(request:Promise<T>,signal:AbortSignal){
  return new Promise<T>((resolve,reject)=>{
    const stop=()=>reject(signal.reason);
    signal.addEventListener("abort",stop,{once:true});
    request.then(resolve,reject).finally(()=>signal.removeEventListener("abort",stop));
    if(signal.aborted)stop();
  });
}

async function challenge(signal?:AbortSignal){
  const {challenge,pubkey,origin}=await (await post("challenge",undefined,requestSignal(signal))).json();
  const event:EventTemplate={kind:27235,created_at:Math.floor(Date.now()/1000),content:"",tags:[["u",origin+"/api/admin/login"],["method","POST"],["challenge",challenge]]};
  return {event,pubkey};
}
async function sessionExpiry(signal?:AbortSignal){
  const response=await fetch("/api/admin/session",{cache:"no-store",signal:requestSignal(signal)});
  if(!response.ok)throw new Error("Could not verify the dashboard session. Sign in again.");
  const {expiresAt}=await response.json();
  if(!Number.isFinite(expiresAt)||expiresAt<=Date.now())throw new Error("Dashboard session expired. Sign in again.");
  return expiresAt as number;
}

export function AmberDashboard({children}:{children:ReactNode}){
  const [expiresAt,setExpiresAt]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [bunker,setBunker]=useState(""),[waiting,setWaiting]=useState(false),[signed,setSigned]=useState("");
  const restoring=useRef<AbortController|null>(null);
  useEffect(()=>{
    const controller=new AbortController();
    restoring.current=controller;
    void sessionExpiry(controller.signal).then(until=>{
      if(!controller.signal.aborted)setExpiresAt(until);
    },()=>{/* No verified session. Keep the sign-in screen. */});
    return ()=>controller.abort();
  },[]);
  useEffect(()=>{
    if(!expiresAt)return;
    const lock=()=>{setExpiresAt(0);setError("");};
    const check=()=>{if(Date.now()>=expiresAt)lock();};
    const timer=window.setTimeout(lock,Math.max(0,expiresAt-Date.now()));
    document.addEventListener("visibilitychange",check);
    window.addEventListener("pageshow",check);
    window.addEventListener("arket-admin-expired",lock);
    return ()=>{
      clearTimeout(timer);
      document.removeEventListener("visibilitychange",check);
      window.removeEventListener("pageshow",check);
      window.removeEventListener("arket-admin-expired",lock);
    };
  },[expiresAt]);
  async function completeLogin(event:unknown,signal?:AbortSignal){
    await post("login",event,requestSignal(signal));
    if(signal?.aborted)return;
    const until=await sessionExpiry(signal);
    if(signal?.aborted)return;
    setSigned("");setWaiting(false);setBunker("");setExpiresAt(until);
  }
  async function run(action:()=>Promise<void>){
    restoring.current?.abort();
    setBusy(true);setError("");
    try{await action();}
    catch(e){
      if(e instanceof DOMException&&e.name==="TimeoutError")setError("The dashboard request timed out. Check your connection and try again.");
      else setError(e instanceof Error?e.message:"Sign-in failed.");
    }finally{setBusy(false);}
  }
  async function login(){
    if(bunker){
      if(!bunker.startsWith("bunker://"))throw new Error("Enter the bunker connection URI from Amber.");
      return pair(bunker);
    }
    const {event,pubkey}=await challenge();
    setSigned("");setWaiting(true);
    location.href="nostrsigner:"+encodeURIComponent(JSON.stringify({...event,pubkey}))+ "?"+new URLSearchParams({type:"sign_event",current_user:pubkey,returnType:"event",compressionType:"none"});
  }
  async function submitCopied(){
    let event:unknown;
    try{event=JSON.parse(signed);}
    catch{throw new Error("Paste the complete signed event from Amber.");}
    await completeLogin(event);
  }
  const [uri,setURI]=useState("");
  const [pairing,setPairing]=useState<AbortController>();
  useEffect(()=>()=>pairing?.abort(),[pairing]);
  async function pair(address?:string){
    const controller=new AbortController(),{signal}=controller;
    setPairing(controller);
    const timer=window.setTimeout(()=>controller.abort("expired"),120_000);
    try{
      const [{BunkerSigner,createNostrConnectURI,parseBunkerInput},{SimplePool},{generateSecretKey,getPublicKey}]=await whilePairing(Promise.all([
        import("nostr-tools/nip46"),import("nostr-tools/pool"),import("nostr-tools/pure"),
      ]),signal);
      signal.throwIfAborted();
      const key=generateSecretKey(),pool=new SimplePool();
      const options={pool,skipSwitchRelays:true};
      let signer:Signer|undefined;
      try{
        if(address){
          const pointer=await parseBunkerInput(address);
          signal.throwIfAborted();
          if(!pointer?.relays.length)throw new Error("Enter a bunker URI with a relay address from Amber.");
          signer=BunkerSigner.fromBunker(key,pointer,options);
          setBunker("");
          await whilePairing(signer.connect(),signal);
        }else{
          const candidates=["wss://relay.primal.net","wss://relay.ditto.pub"];
          const checks=await whilePairing(Promise.allSettled(
            candidates.map(relay=>pool.ensureRelay(relay,{connectionTimeout:6000,abort:signal}))
          ),signal);
          signal.throwIfAborted();
          const relays=candidates.filter((_,index)=>checks[index].status==="fulfilled");
          if(!relays.length)throw new Error("Could not reach a Nostr relay. Try again or use a bunker URI.");
          const link=createNostrConnectURI({clientPubkey:getPublicKey(key),secret:crypto.randomUUID(),relays,name:"Arket Administration",perms:["sign_event:27235"]});
          setURI(link);
          signer=await whilePairing(BunkerSigner.fromURI(key,link,options,signal),signal)
            .catch(()=>{throw new Error("The Nostr relay disconnected. Generate a new code or use a bunker URI.");});
        }
        signal.throwIfAborted();
        const {event}=await challenge(signal);
        signal.throwIfAborted();
        const signedEvent=await whilePairing(signer.signEvent(event),signal);
        signal.throwIfAborted();
        await completeLogin(signedEvent,signal);
      }finally{
        try{await signer?.close();}finally{pool.destroy();key.fill(0);}
      }
    }catch(error){
      if(!signal.aborted)throw error;
      if(signal.reason==="expired")setError(address?"Amber pairing timed out. Enter a fresh bunker URI to try again.":"This code expired. Generate a new code to try again.");
    }finally{
      window.clearTimeout(timer);
      setPairing(undefined);setURI("");
    }
  }
  if(expiresAt)return <section>
    <div className="admin-session">
      <Button disabled={busy} onClick={()=>void run(async()=>{await post("logout",undefined,requestSignal());setExpiresAt(0)})}>Sign out of dashboard</Button>
      <a href="/api/admin/treasury-backup" download>Export treasury recovery record</a>
    </div>
    {children}{error&&<Notice tone="danger">{error}</Notice>}</section>;
  return <section className="form-stack admin-access"><h2>Sign in with Amber</h2>
    <Button disabled={busy} onClick={()=>void run(()=>pair())}><QrCode aria-hidden="true"/>Show Nostr Connect QR code</Button>
    {pairing&&<div className="admin-pair">
      {uri?<><a href={uri} aria-label="Open Nostr Connect in Amber"><QRCodeSVG value={uri} size={224} marginSize={4} title="Nostr Connect sign-in code"/></a>
        <p>Scan with Amber and approve the sign-in request.</p></>:<p role="status">Waiting for Amber…</p>}
      <Button onClick={()=>pairing.abort()}>Cancel pairing</Button>
    </div>}
    <Field label="Desktop bunker URI (leave empty on Android)"><input type="password" disabled={busy} value={bunker} onChange={e=>setBunker(e.target.value)}/></Field>
    <Button variant={waiting?"secondary":"primary"} disabled={busy} onClick={()=>void run(login)}>Sign in with Amber</Button>
    {waiting&&<><Field label="Signed event copied by Amber"><textarea disabled={busy} value={signed} onChange={e=>setSigned(e.target.value)}/></Field><Button variant="primary" disabled={busy} onClick={()=>void run(submitCopied)}>Complete sign-in</Button></>}
    {error&&<Notice tone="danger">{error}</Notice>}</section>
}
