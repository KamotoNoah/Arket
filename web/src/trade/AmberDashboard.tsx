import {useState} from "react";
import {generateSecretKey, type EventTemplate} from "nostr-tools/pure";
import {AdminBoard,type AdminQuery,type AdminSnapshot} from "./AdminBoard";
import {Button,Field,Notice} from "../ui/controls";

async function post(path:string,data?:unknown){
  const response=await fetch("/api/admin/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data??{})});
  if(!response.ok)throw new Error(response.status===404?"Amber access is not configured.":(await response.text()).slice(0,200));
  return response;
}
async function query(value:AdminQuery):Promise<AdminSnapshot>{
  return (await post("query",{...value,at:Math.floor(Date.now()/1000)})).json();
}
export function AmberDashboard(){
  const [active,setActive]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [bunker,setBunker]=useState(""),[waiting,setWaiting]=useState(false),[signed,setSigned]=useState("");
  async function run(action:()=>Promise<void>){
    setBusy(true);setError("");
    try{await action()}catch(e){setError(e instanceof Error?e.message:"Sign-in failed.")}finally{setBusy(false)}
  }
  async function login(){
    const {challenge,pubkey,origin}=await (await post("challenge")).json();
    const event:EventTemplate={kind:27235,created_at:Math.floor(Date.now()/1000),content:"",tags:[["u",origin+"/api/admin/login"],["method","POST"],["challenge",challenge]]};
    if(!bunker){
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
    try{await signer.connect();await post("login",await signer.signEvent(event));setActive(true)}finally{await signer.close()}
  }
  if(active)return <section><Button onClick={()=>void run(async()=>{await post("logout");setActive(false)})}>Sign out of dashboard</Button>
    <a href="/api/admin/treasury-backup" download>Export treasury recovery record</a>
    <AdminBoard query={query} revision={0} disabled={busy}/>{error&&<Notice tone="danger">{error}</Notice>}</section>;
  return <section className="form-stack"><details><summary>Use Amber for the read-only dashboard</summary>
    <Field label="Desktop bunker URI (leave empty on Android)"><input type="password" value={bunker} onChange={e=>setBunker(e.target.value)}/></Field>
    <Button disabled={busy} onClick={()=>void run(login)}>Sign in with Amber</Button>
    {waiting&&<><Field label="Signed event copied by Amber"><textarea value={signed} onChange={e=>setSigned(e.target.value)}/></Field><Button disabled={busy} onClick={()=>void run(async()=>{await post("login",JSON.parse(signed));setSigned("");setWaiting(false);setActive(true)})}>Complete sign-in</Button></>}
    {error&&<Notice tone="danger">{error}</Notice>}</details></section>
}
