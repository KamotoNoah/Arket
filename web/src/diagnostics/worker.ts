/// <reference lib="webworker" />
import {record,type Recording} from './recorder';
import {observeRecoveryChecks} from '../wallet/timings';
import {diagnosticTap,type Stage} from './tap';

// Worker-side recorder. Owners outside this module report stages through the
// inert tap in tap.ts; it is attached only while a recording is active.
export function install(readTimings:()=>Record<string,number>,readSpans:(since:number)=>unknown=()=>[]) {
let current:Recording|undefined, token='', timer:ReturnType<typeof setInterval>|undefined;
let baseline=readTimings(), since=Date.now(), stopRecoveryChecks:(()=>void)|undefined;
const tap=(stage:Stage)=>{if(current)current.stage(stage);};
const release=()=>{current=undefined;if(diagnosticTap.stage===tap)diagnosticTap.stage=undefined;};
function report() {
  if(!current)return;
  self.postMessage({arketDiagnostics:{token,report:current.snapshot(),spans:readSpans(since),timings:Object.fromEntries(Object.entries(readTimings()).map(([key,value])=>[key,value-baseline[key]]))}});
}
return (command:unknown)=>{
  if(!command||typeof command!=='object')return;
  const value=command as {action?:unknown;token?:unknown;seconds?:unknown};
  if(value.action==='start'&&typeof value.token==='string'&&typeof value.seconds==='number'&&Number.isFinite(value.seconds)) {
    current?.stop();clearInterval(timer);token=value.token;baseline=readTimings();since=Date.now();current=record(value.seconds);
    diagnosticTap.stage=tap;
    stopRecoveryChecks?.();stopRecoveryChecks=observeRecoveryChecks(current.recoveryCheck);
    report();timer=setInterval(()=>{
      report();
      if(current?.snapshot().stopped){clearInterval(timer);stopRecoveryChecks?.();stopRecoveryChecks=undefined;release();}
    },5000);
  } else if(value.token===token&&value.action==='stop') {
    current?.stop();clearInterval(timer);stopRecoveryChecks?.();stopRecoveryChecks=undefined;report();release();
  }
};
}
