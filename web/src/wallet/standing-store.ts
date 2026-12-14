import {bytesToHex} from "@noble/hashes/utils.js";
import type {StandingKeys} from "../trade/standing";
import {deviceKey,type WalletKeys} from "./keys";
import {standingWindowState,type StandingWindowState} from "./standing-window";
import {deviceScope,getSecret,putSecret} from "./storage";

const name="standing:window";
const enc=new TextEncoder();
export type StandingOwner=ReturnType<typeof standingOwner>;

// The pass, its active window and any unfinished closure share one atomic row.
// An unreadable row must never authorize a new admission.
export function standingOwner(keys:WalletKeys,issuer:StandingKeys,options:{service:()=>Promise<string>;current:()=>void}){
  const {accountID:account}=keys;
  const context=crypto.subtle.digest("SHA-256",enc.encode(JSON.stringify(issuer))).then(digest=>
    enc.encode(`arket.standing.v1\0${account}\0${name}\0${bytesToHex(new Uint8Array(digest))}`));
  let secret:Promise<CryptoKey>|undefined;
  const key=()=>secret??=(async()=>{
    const scope=await deviceScope(account);options.current();
    const raw=deviceKey(keys,scope);
    try{return await crypto.subtle.importKey("raw",new Uint8Array(raw),"AES-GCM",false,["encrypt","decrypt"]);}
    finally{raw.fill(0);}
  })().catch(error=>{secret=undefined;throw error;});
  return standingWindowState({
    issuer,service:options.service,
    async read(){
      options.current();
      const record=await getSecret(account,name);options.current();
      if(!record)return;
      const keyData=await key();
      let state:StandingWindowState;
      try{
        const plain=await crypto.subtle.decrypt({name:"AES-GCM",iv:record.slice(0,12),additionalData:await context},keyData,record.slice(12));
        state=JSON.parse(new TextDecoder().decode(plain));
      }catch{
        throw new Error("Could not read the saved reputation. The encrypted record is still in this wallet.");
      }
      options.current();
      return state;
    },
    async write(state){
      const iv=crypto.getRandomValues(new Uint8Array(12));
      const sealed=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:await context},await key(),enc.encode(JSON.stringify(state)));
      const record=new Uint8Array(iv.length+sealed.byteLength);
      record.set(iv);record.set(new Uint8Array(sealed),iv.length);
      options.current();
      await putSecret(account,name,record,options.current);
    },
  });
}
