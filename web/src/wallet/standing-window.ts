import {ed25519} from "@noble/curves/ed25519.js";
import {encrypt,getConversationKey} from "nostr-tools/nip44";
import {generateSecretKey,getPublicKey} from "nostr-tools/pure";
import {COORDINATOR,NETWORK,hex} from "../protocol";
import {blindStanding,finalizeStanding,standingTier,verifyStanding,veteranThreshold,type StandingPass,type StandingKeys,type StandingBlind} from "../trade/standing";
import type {Receipt} from "../protocol";

export class StandingClosurePending extends Error {
  readonly code="standing_pending";
  constructor(readonly trade:string){super("Your previous trade is still updating. Try again shortly.");}
}

type StandingWindowIntent={purpose:"open";initial:{new:true}|StandingPass}|{purpose:"join"|"close"};
export type StandingWindowEnvelope={sender:string;box:string};
export function validStandingEnvelope(value:StandingWindowEnvelope|undefined){
  return typeof value?.sender==="string"&&/^[a-f0-9]{64}$/.test(value.sender)&&typeof value.box==="string"&&value.box.length>0;
}
type WindowClaim={count:number;blinded:string;standing:StandingWindowEnvelope;standingRevision?:string};
export type WindowStatus={count:number;extra?:number;forfeited?:boolean;revision:string;ready:boolean;closed:boolean;closure?:{
  archive:import("./coordinator-recovery").StoredCoordinatorRecovery;command:string;count:number;signature?:string;
}};
// Points above Veteran stay in the encrypted checkpoint, outside the pass.
// The outer value is fixed on entry. The window holds the latest running total
// above Veteran so repeated observations never add the same points twice.
export type StandingWindowState={pass?:StandingPass;extra?:number;window?:{
  secret:number[];count:number;extra?:number;opened:boolean;revision?:string;
  closing?:{trade:string;payload:WindowClaim;blind?:StandingBlind};
}};

function validExtra(extra:number,count:number){
  return Number.isSafeInteger(extra)&&extra>=0&&extra<=Number.MAX_SAFE_INTEGER-veteranThreshold&&
    (extra===0||count===veteranThreshold);
}

function observedExtra(state:StandingWindowState,status:WindowStatus){
  const earned=status.extra??0;
  const carried=status.forfeited||status.count<veteranThreshold?0:state.extra??0;
  if(!validExtra(earned,status.count)||earned>Number(status.revision)||!validExtra(carried+earned,status.count)||
      status.forfeited!==undefined&&typeof status.forfeited!=="boolean")throw new Error("Invalid reputation observation.");
  return carried+earned||undefined;
}

// The signed offer or take may be shown to the other trader. Use a fresh
// outer sender per proof so that consent does not reveal the standing key.
export function sealStandingWindow(secret:Uint8Array,service:string,intent:StandingWindowIntent,
    trade:string,actor:string):StandingWindowEnvelope {
  const {purpose}=intent;
  const key=hex(ed25519.getPublicKey(secret));
  const initial=intent.purpose==="open"?intent.initial:undefined;
  const credential=!initial?null:"new" in initial?[true,0,"",""]:[false,initial.count,initial.serial,initial.signature];
  const message=new TextEncoder().encode(JSON.stringify(["arket.standing-window.v1",NETWORK,COORDINATOR,key,purpose,trade,actor,credential]));
  const signature=hex(ed25519.sign(message,secret));
  const sender=generateSecretKey();
  try{
    return {sender:getPublicKey(sender),box:encrypt(JSON.stringify({key,...intent,signature}),getConversationKey(sender,service))};
  }finally{sender.fill(0);}
}

// Read/replace is implemented by the account's authenticated record owner.
// Serialize its short mutations, not the trade lifetime or a network request.
export function standingWindowState(options:{
  issuer:StandingKeys;
  service:()=>Promise<string>;
  read:()=>Promise<StandingWindowState|undefined>;
  write:(state:StandingWindowState)=>Promise<void>;
}){
  let retryBox:string|undefined, attempts=0, readFailures=0;
  async function pendingClaim(){
    const closing=(await options.read())?.window?.closing;
    return closing && {trade:closing.trade,box:closing.payload.standing.box};
  }
  let tail=Promise.resolve();
  const ordered=<T>(work:()=>Promise<T>)=>{
    const next=tail.then(work);tail=next.then(()=>{},()=>{});return next;
  };
  const envelope=(secret:number[],service:string,intent:StandingWindowIntent,trade:string,actor:string)=>{
    const bytes=Uint8Array.from(secret);
    try{return sealStandingWindow(bytes,service,intent,trade,actor);}
    finally{bytes.fill(0);}
  };
  async function saveReplacement(window:NonNullable<StandingWindowState["window"]>,grant:Receipt["standing"]){
    const {closing,extra}=window;
    if(!closing||!validExtra(extra??0,closing.payload.count))throw new Error("Invalid reputation checkpoint.");
    const count=closing.payload.count;
    if(count===0){
      if(grant)throw new Error("Unexpected replacement reputation pass.");
      await options.write({});return;
    }
    if(!closing.blind||!grant||grant.count!==count)throw new Error("The saved reputation receipt has no matching replacement pass.");
    const pass=await finalizeStanding(options.issuer,count,closing.blind,grant.signature);
    await options.write({pass,...(extra?{extra}:{})});
  }
  return {
    async admit(trade:string,actor:string){
      const service=await options.service();
      return ordered(async()=>{
        const state=await options.read()??{};
        if(!state.window){
          if(state.pass&&!await verifyStanding(options.issuer,state.pass))throw new Error("The saved reputation pass does not verify.");
          state.window={secret:Array.from(crypto.getRandomValues(new Uint8Array(32))),count:state.pass?.count??0,extra:state.extra,opened:false};
          await options.write(state);
        }
        const w=state.window;
        if(w.closing)throw new StandingClosurePending(w.closing.trade);
        return envelope(w.secret,service,w.opened?{purpose:"join"}:{purpose:"open",initial:state.pass??{new:true}},trade,actor);
      });
    },
    async statusProof(trade:string,actor:string,checkpoint?:StandingWindowState){
      const service=await options.service(),state=checkpoint??await options.read();
      if(!state?.window)return;
      const window=state.window;
      return {proof:envelope(window.secret,service,{purpose:"join"},trade,actor),generation:hex(ed25519.getPublicKey(Uint8Array.from(window.secret)))};
    },
    async observe(trade:string,actor:string,status:WindowStatus,generation:string){
      const service=await options.service();
      return ordered(async()=>{
        const state=await options.read(),w=state?.window;
        if(!w||!state||hex(ed25519.getPublicKey(Uint8Array.from(w.secret)))!==generation)return;
        if(w.closing)return w.closing;
        if(status.closed)throw new Error("The saved reputation receipt must be recovered.");
        if(!/^\d{1,19}$/.test(status.revision)||!Number.isInteger(status.count)||status.count<0||status.count>options.issuer.length)
          throw new Error("Invalid reputation observation.");
        if(w.revision!==undefined&&BigInt(status.revision)<BigInt(w.revision))return;
        if(!status.ready&&w.opened&&w.revision===status.revision&&w.count===status.count)return;
        // A delayed reply must not overwrite a later committed outcome.
        w.extra=observedExtra(state,status);
        w.opened=true;w.count=status.count;w.revision=status.revision;
        state.pass=undefined;
        if(status.ready){
          const blind=status.count?await blindStanding(options.issuer,status.count):undefined;
          // Another completion can change the points while the pass stays Veteran.
          const revision=status.extra===undefined?{}:{standingRevision:status.revision};
          w.closing={trade,payload:{count:status.count,...revision,blinded:blind?.blinded??"",standing:envelope(w.secret,service,{purpose:"close"},trade,actor)},blind};
        }
        await options.write(state);
        return w.closing;
      });
    },
    failClosure(trade:string,payload:WindowClaim){return ordered(async()=>{
      const state=await options.read(),closing=state?.window?.closing;
      if(!state?.window||!closing||closing.trade!==trade||closing.payload.standing.box!==payload.standing.box)return;
      // Call only after a definitive refusal of these exact signed bytes.
      state.window.closing=undefined;
      await options.write(state);
    });},
    complete(trade:string,receipt:Receipt,payload:WindowClaim){return ordered(async()=>{
      const w=(await options.read())?.window,closing=w?.closing;
      if(!closing||closing.trade!==trade||receipt.trade.id!==trade)throw new Error("The saved reputation receipt belongs to another trade.");
      // A zero-count receipt has no blind signature to distinguish offer cycles.
      if(closing.payload.standing.box!==payload.standing.box)throw new Error("The saved reputation receipt belongs to another claim.");
      await saveReplacement(w,receipt.standing);
    });},
    recoverClosure(generation:string,checkpoint:StandingWindowState,grant:Receipt["standing"]){return ordered(async()=>{
      const w=(await options.read())?.window,archived=checkpoint.window;
      if(!w||hex(ed25519.getPublicKey(Uint8Array.from(w.secret)))!==generation)return;
      if(!archived?.closing||hex(ed25519.getPublicKey(Uint8Array.from(archived.secret)))!==generation)
        throw new Error("The replacement belongs to a different reputation record.");
      await saveReplacement(archived,grant);
    });},
    recoverAdmission(expected:StandingWindowState,source:StandingWindowState,status:WindowStatus){return ordered(async()=>{
      const current=await options.read();
      if(JSON.stringify(current)!==JSON.stringify(expected)||current?.window?.closing)
        throw new Error("Reputation changed during recovery. Check the current record again.");
      const window=source.window;
      if(!window||window.secret.length!==32||!Number.isInteger(status.count)||status.count<0||status.count>options.issuer.length||
          !/^\d{1,19}$/.test(status.revision))throw new Error("Invalid reputation observation.");
      if(status.closed){
        if(!window.closing||!status.closure||window.closing.payload.count!==status.count)throw new Error("The saved reputation receipt is missing.");
        await saveReplacement(window,status.closure.signature?{count:status.count,signature:status.closure.signature}:undefined);
      }else{
        if(current?.window?.opened&&current.window.secret.every((byte,i)=>byte===window.secret[i]))return false;
        await options.write({extra:source.extra,window:{secret:window.secret,count:status.count,
          extra:observedExtra(source,status),revision:status.revision,opened:true}});
      }
      return true;
    });},
    async checkpoint(){
      return ordered(async()=>{
        const state=await options.read();
        // A completed closure leaves an authenticated pass, or {} for zero points.
        if(!state)throw new Error("The exact reputation state is missing.");
        return state;
      });
    },
    restore(checkpoint:StandingWindowState){return ordered(async()=>{
      const incoming=checkpoint.window;
      if(!incoming||!Array.isArray(incoming.secret)||incoming.secret.length!==32||incoming.secret.some(n=>!Number.isInteger(n)||n<0||n>255)||
          !Number.isInteger(incoming.count)||incoming.count<0||incoming.count>options.issuer.length||
          !validExtra(incoming.extra??0,incoming.count)||!validExtra(checkpoint.extra??0,veteranThreshold))
        throw new Error("Saved reputation recovery is invalid.");
      if(checkpoint.pass&&!await verifyStanding(options.issuer,checkpoint.pass))throw new Error("Saved reputation pass does not verify.");
      const current=await options.read();
      if(current?.window&&hex(Uint8Array.from(current.window.secret))===hex(Uint8Array.from(incoming.secret))&&current.window.closing&&!incoming.closing)return;
      // Caller supplies ordered authenticated archive records; the operation
      // guard still owns whether the target account is current.
      await options.write(checkpoint);
    });},
    // The saved closing envelope identifies one claim across projections and retries.
    pendingClaim,
    // Until a closing is durable, throw back to the outbox so it retains
    // the exact observation. A saved claim has only one retry owner.
    async retainClaim(trade:string,claim:()=>Promise<unknown>,schedule:(box:string)=>void){
      const pending=await pendingClaim();
      if(pending?.trade===trade){schedule(pending.box);return;}
      try{await claim();}
      catch(error){
        const saved=await pendingClaim();
        if(saved?.trade!==trade)throw error;
        schedule(saved.box);
      }
    },
    retryDelay(box?:string){
      // An unavailable store must never reset a known claim's budget.
      if(!box)return readFailures<5?4000+5000*++readFailures:undefined;
      readFailures=0;
      if(retryBox!==box){retryBox=box;attempts=0;}
      if(attempts>=5)return;
      return 4000+5000*++attempts;
    },
    resumeRetries(){attempts=readFailures=0;},
    async projection(){
      const state=await options.read(),count=state?.window?.count??state?.pass?.count??0;
      const extra=state?.window?state.window.extra:state?.extra;
      return {count:count+(extra??0),tier:standingTier(count)};
    },
  };
}
