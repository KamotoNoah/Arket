import {ed25519} from "@noble/curves/ed25519.js";
import type {components} from "../api.gen";
import {COORDINATOR, NETWORK, hex} from "../protocol";
import {CoordinatorChannel, digest, ServiceError} from "../service";

type Permit=Omit<components["schemas"]["NoticeRequest"],"after">;
type Result=components["schemas"]["NoticeResult"];
type Reader=Pick<CoordinatorChannel,"call"|"close"|"wake">;

// A fresh relay identity can ask only whether a private update occurred.
// Nothing in the timer's closure can resume the original observer session.
export function noticePermit(sessionHash:string,floor:string,service:string,recipient:string,observer:Uint8Array):Permit{
  const expires=Math.floor(Date.now()/1000)+6*3600;
  const bytes=new TextEncoder().encode(JSON.stringify(["arket.notice.v1",NETWORK,COORDINATOR,
    service,recipient,sessionHash,floor,String(expires)]));
  return {session_hash:sessionHash,floor,expires,signature:hex(ed25519.sign(bytes,observer))};
}

export function lockedNotices(source:CoordinatorChannel,observer:Uint8Array,report:(updated:boolean)=>void){
  if(!source.session||!source.observedThrough)return;
  const reader=new CoordinatorChannel(source.connection,source.pool,false);
  try{
    const permit=noticePermit(digest(source.session+source.publicKey),source.observedThrough,
      source.connection.service,reader.publicKey,observer);
    return listenForNotices(reader,permit,report);
  }catch(error){reader.close();throw error;}
}

export function listenForNotices(reader:Reader,permit:Permit,report:(updated:boolean)=>void){
  let after=permit.floor,closed=false,running=false;
  let timer:ReturnType<typeof setTimeout>;
  const left=()=>permit.expires*1000-Date.now();
  function close(){
    if(closed)return;
    closed=true;
    clearTimeout(timer);
    reader.close();
    report(false);
  }
  async function check(){
    if(closed||running)return;
    if(left()<=0)return close();
    running=true;
    clearTimeout(timer);
    try{
      const result=await reader.call<Result>("notices",{...permit,after});
      if(closed)return;
      if(left()<=0||typeof result?.cursor!=="string"||!/^(0|[1-9][0-9]{0,17})$/.test(result.cursor)||
        typeof result.updated!=="boolean"||BigInt(result.cursor)<BigInt(after))return close();
      if(result.updated&&result.cursor!==after)report(true);
      after=result.cursor;
    }catch(error){
      // A lost reply leaves the cursor unchanged. A rejected grant cannot
      // be renewed until the user unlocks again.
      if(error instanceof ServiceError&&error.status<500&&![408,429].includes(error.status))return close();
    }finally{
      running=false;
      if(!closed)timer=setTimeout(check,Math.min(left(),60_000));
    }
  }
  // Let the lock handler finish discarding keys before making any request.
  timer=setTimeout(check,0);
  return {close,wake(){if(!closed){reader.wake();void check();}}};
}
