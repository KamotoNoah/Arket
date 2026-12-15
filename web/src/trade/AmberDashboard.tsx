import {useEffect,useRef,useState,type ReactNode} from "react";
import {generateSecretKey,getPublicKey, type EventTemplate} from "nostr-tools/pure";
import {QRCodeSVG} from "qrcode.react";
import {QrCode} from "lucide-react";
import {post} from "./admin-api";
import {Button,Field,Notice} from "../ui/controls";

async function challenge(){
  const {challenge,pubkey,origin}=await (await post("challenge")).json();
  const event:EventTemplate={kind:27235,created_at:Math.floor(Date.now()/1000),content:"",tags:[["u",origin+"/api/admin/login"],["method","POST"],["challenge",challenge]]};
  return {event,pubkey};
}
export function AmberDashboard({children}:{children:ReactNode}){
  const [active,setActive]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [bunker,setBunker]=useState(""),[waiting,setWaiting]=useState(false),[signed,setSigned]=useState("");
  useEffect(()=>{
    const controller=new AbortController();
    let timer:number|undefined;
    const lock=()=>{setActive(false);setError("")};
    async function restore(){
      try{
        const response=await fetch("/api/admin/session",{cache:"no-store",signal:controller.signal});
        if(controller.signal.aborted)return;
        if(!response.ok){if(active&&response.status===403)lock();return}
        const {expiresAt}=await response.json();
        if(controller.signal.aborted||!Number.isFinite(expiresAt))return;
        const remaining=expiresAt-Date.now();
        if(remaining<=0){lock();return}
        setActive(true);timer=window.setTimeout(lock,remaining);
      }catch{/* The next protected request also checks the session. */}
    }
    void restore();
    window.addEventListener("arket-admin-expired",lock);
    return ()=>{controller.abort();clearTimeout(timer);window.removeEventListener("arket-admin-expired",lock)};
  },[active]);
  async function run(action:()=>Promise<void>){
    setBusy(true);setError("");
    try{await action()}catch(e){setError(e instanceof Error?e.message:"Sign-in failed.")}finally{setBusy(false)}
  }
  async function login(){
    if(!bunker){
      const {event,pubkey}=await challenge();
      setWaiting(true);
      location.href="nostrsigner:"+encodeURIComponent(JSON.stringify({...event,pubkey}))+ "?"+new URLSearchParams({type:"sign_event",current_user:pubkey,returnType:"event",compressionType:"none"});
      return;
    }
    const {BunkerSigner,parseBunkerInput}=await import("nostr-tools/nip46");
    if(!bunker.startsWith("bunker://"))throw new Error("Enter the bunker connection URI from Amber.");
    const pointer=await parseBunkerInput(bunker);
    if(!pointer)throw new Error("Invalid Amber connection.");
    const signer=BunkerSigner.fromBunker(generateSecretKey(),pointer,{skipSwitchRelays:true});
    setBunker("");
    try{await signer.connect();await post("login",await signer.signEvent((await challenge()).event));setActive(true)}finally{await signer.close()}
  }
  const [uri,setURI]=useState("");
  const pendingQR=useRef<AbortController|null>(null);
  useEffect(()=>()=>pendingQR.current?.abort(),[]);
  async function scan(){
    const controller=new AbortController();
    pendingQR.current=controller;
    const timeout=window.setTimeout(()=>controller.abort("expired"),120000);
    try{
      const [{BunkerSigner,createNostrConnectURI},{SimplePool}]=await Promise.all([import("nostr-tools/nip46"),import("nostr-tools/pool")]);
      if(controller.signal.aborted)return;
      const key=generateSecretKey();
      const pool=new SimplePool();
      const close=()=>pool.destroy();
      controller.signal.addEventListener("abort",close,{once:true});
      try{
        const candidates=["wss://relay.primal.net","wss://relay.ditto.pub"];
        const checks=await Promise.allSettled(candidates.map(relay=>pool.ensureRelay(relay,{connectionTimeout:6000,abort:controller.signal})));
        controller.signal.throwIfAborted();
        const relays=candidates.filter((_,index)=>checks[index].status==="fulfilled");
        if(!relays.length)throw new Error("Could not reach a Nostr relay. Try again or use a bunker URI.");
        const link=createNostrConnectURI({clientPubkey:getPublicKey(key),secret:crypto.randomUUID(),relays,name:"Arket Administration",perms:["sign_event:27235"]});
        const connection=BunkerSigner.fromURI(key,link,{pool,skipSwitchRelays:true},controller.signal);
        setURI(link);
        const signer=await connection.catch(()=>{throw new Error("The Nostr relay disconnected. Generate a new code or use a bunker URI.");});
        try{
          controller.signal.throwIfAborted();
          const {event}=await challenge();
          controller.signal.throwIfAborted();
          const signedEvent=await Promise.race([signer.signEvent(event),new Promise<never>((_,reject)=>controller.signal.addEventListener("abort",()=>reject(controller.signal.reason),{once:true}))]);
          controller.signal.throwIfAborted();
          await post("login",signedEvent);
          if(!controller.signal.aborted)setActive(true);
        }finally{await signer.close()}
      }finally{controller.signal.removeEventListener("abort",close);close();key.fill(0)}
    }catch(e){if(!controller.signal.aborted)throw e}
    finally{
      window.clearTimeout(timeout);
      if(pendingQR.current===controller){pendingQR.current=null;setURI("");if(controller.signal.reason==="expired")setError("This code expired. Generate a new code to try again.")}
    }
  }
  if(active)return <section>
    <div className="admin-session">
      <Button onClick={()=>void run(async()=>{await post("logout");setActive(false)})}>Sign out of dashboard</Button>
      <a href="/api/admin/treasury-backup" download>Export treasury recovery record</a>
    </div>
    {children}{error&&<Notice tone="danger">{error}</Notice>}</section>;
  return <section className="form-stack admin-access"><h2>Sign in with Amber</h2>
    <Button disabled={busy} onClick={()=>void run(scan)}><QrCode aria-hidden="true"/>Show Nostr Connect QR code</Button>
    {uri&&<div className="admin-pair"><a href={uri} aria-label="Open Nostr Connect in Amber"><QRCodeSVG value={uri} size={224} marginSize={4} title="Nostr Connect sign-in code"/></a><p>Scan with Amber and approve the sign-in request.</p><Button onClick={()=>pendingQR.current?.abort()}>Cancel pairing</Button></div>}
    <Field label="Desktop bunker URI (leave empty on Android)"><input type="password" value={bunker} onChange={e=>setBunker(e.target.value)}/></Field>
    <Button variant={waiting?"secondary":"primary"} disabled={busy} onClick={()=>void run(login)}>Sign in with Amber</Button>
    {waiting&&<><Field label="Signed event copied by Amber"><textarea value={signed} onChange={e=>setSigned(e.target.value)}/></Field><Button variant="primary" disabled={busy} onClick={()=>void run(async()=>{await post("login",JSON.parse(signed));setSigned("");setWaiting(false);setActive(true)})}>Complete sign-in</Button></>}
    {error&&<Notice tone="danger">{error}</Notice>}</section>
}
