import {DEPLOYMENT} from "../deployment";
import {bytesToHex} from "@noble/hashes/utils.js";
import {clearSessionCapsule,saveSessionCapsule,takeSessionCapsule} from "./vault";

// An unlocked session is sealed under a fresh random ticket. The capsule lives
// in the vault store, wrapped by a non-extractable key stored beside it; the
// ticket lives in local storage. Both remain on this device until the idle
// deadline, explicit lock or logout removes them.
export type ReloadCapsule={iv:Uint8Array<ArrayBuffer>;ciphertext:ArrayBuffer};
export const lockOptions=[5,15,30,60,240,720,1440,0] as const;
export type LockMinutes=(typeof lockOptions)[number];
export function formatLockMinutes(value:LockMinutes):string{
  if(value===0)return "Only when I lock it";
  if(value>=60){const hours=value/60;return `${hours} ${hours===1?"hour":"hours"}`;}
  return `${value} minutes`;
}
const preferenceKey=`arket.wallet.lock-minutes:${DEPLOYMENT}`;
const reloadKey=`arket.wallet.reload:${DEPLOYMENT}`;

export function readLockMinutes():LockMinutes{
  try{
    const value=localStorage.getItem(preferenceKey);
    return lockOptions.find(option=>String(option)===value)??30;
  }catch{}
  return 30;
}
export function writeLockMinutes(value:LockMinutes){
  if(!lockOptions.includes(value))throw new Error("Choose an available lock time.");
  localStorage.setItem(preferenceKey,String(value));
}

type Handoff={ticket:string;lastActive:number};
// A saved session past its idle deadline is removed, never presented as locked.
export function readHandoff(idleMinutes:LockMinutes,now=Date.now(),expectedTicket?:string):Handoff|undefined{
  try{
    const value=JSON.parse(localStorage.getItem(reloadKey)??"null") as Handoff|null;
    if(expectedTicket!==undefined&&value?.ticket!==expectedTicket)return;
    if(value&&validTicket(value.ticket)&&Number.isFinite(value.lastActive)&&value.lastActive<=now&&
      (!idleMinutes||now-value.lastActive<idleMinutes*60_000))return value;
    if(value){
      if(validTicket(value.ticket))clearHandoff(value.ticket);
      else localStorage.removeItem(reloadKey);
    }
  }catch{}
}
export function writeHandoff(ticket:string,lastActive:number){
  try{localStorage.setItem(reloadKey,JSON.stringify({ticket,lastActive} satisfies Handoff));}catch{}
}
function clearHandoff(ticket:string){
  try{
    if((JSON.parse(localStorage.getItem(reloadKey)??"null") as Handoff|null)?.ticket===ticket)
      localStorage.removeItem(reloadKey);
  }catch{}
  void clearSessionCapsule(ticket).catch(()=>{});
}
// Deliberate shell restart is the only lock path that waits for both halves.
export async function invalidateSavedSession(){
  localStorage.removeItem(reloadKey);
  if(localStorage.getItem(reloadKey)!==null)throw new Error("Could not clear saved wallet sign-in.");
  await clearSessionCapsule();
}
export const validTicket=(value:unknown):value is string=>typeof value==="string"&&/^[0-9a-f]{64}$/.test(value);
export const reloadTicket=()=>bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

type SessionCapsule={ticket:string;capsule:ReloadCapsule};
let currentTicket:string|undefined;
let durableTicket:string|undefined;
let persistedActivity=0;
let saving=0;
let resuming:{ticket:string;admitted:boolean;cancelled:boolean}|undefined;

// Owns the browser half of saved sign-in. The client owns worker commands,
// visible wallet state and the idle timer.
export const savedSession={
  get busy(){return !!resuming||saving>0;},

  async resume(canInspect:()=>boolean,inspect:(handoff:SessionCapsule)=>Promise<unknown>){
    if(resuming)return false;
    const handoff=readHandoff(readLockMinutes());
    if(!handoff)return false;
    const attempt={ticket:handoff.ticket,admitted:false,cancelled:false};
    resuming=attempt;
    try{
      const capsule=await takeSessionCapsule(attempt.ticket);
      if(!capsule||attempt.cancelled||!canInspect()||
        !readHandoff(readLockMinutes(),Date.now(),attempt.ticket))return false;
      attempt.admitted=true;
      await inspect({ticket:attempt.ticket,capsule});
      return true;
    }finally{
      if(resuming===attempt)resuming=undefined;
    }
  },

  confirmResume(ticket:string){
    if(!resuming?.admitted||resuming.ticket!==ticket)return;
    const handoff=readHandoff(readLockMinutes(),Date.now(),ticket);
    if(!handoff)return;
    currentTicket=durableTicket=ticket;
    return handoff.lastActive;
  },

  async save(saved:SessionCapsule,publish:()=>void){
    currentTicket=saved.ticket;
    saving++;
    try{
      const durable=await saveSessionCapsule(saved.ticket,saved.capsule).then(()=>true,()=>false);
      if(currentTicket!==saved.ticket){
        if(durable)await clearSessionCapsule(saved.ticket).catch(()=>{});
        return false;
      }
      if(durable)durableTicket=saved.ticket;
      publish();
      return true;
    }finally{saving--;}
  },

  persistActivity(lastActive:number,idleMinutes:LockMinutes,mode:"initial"|"periodic"|"flush"){
    const ticket=currentTicket;
    if(!ticket||durableTicket!==ticket)return;
    if(mode==="periodic"&&lastActive-persistedActivity<5000)return;
    if(mode!=="initial"&&!readHandoff(idleMinutes,Date.now(),ticket))return;
    persistedActivity=lastActive;
    writeHandoff(ticket,lastActive);
  },

  close(yielded:boolean){
    const ticket=currentTicket??(resuming?.admitted?resuming.ticket:undefined);
    if(ticket&&!yielded)clearHandoff(ticket);
    currentTicket=durableTicket=undefined;
    persistedActivity=0;
    // Keep restart gated until an outstanding capsule read or inspect settles.
    if(resuming){resuming.admitted=false;resuming.cancelled=true;}
  },

  invalidate:invalidateSavedSession,
};
