// Secret-free cumulative counters. Journey tests take deltas around clicks;
// intervals can overlap between browsers and must not be summed as wall time.
// Bytes are event JSON, excluding framing/TLS and live subscription hint echoes.
export const timings={relayMs:0,relayPublishMs:0,relayReadMs:0,relayPublications:0,relayReads:0,
  backupBytes:0,readbackBytes:0,coordinatorMs:0,inputGuardMs:0,sdkMs:0,sdkPreflightMs:0,bitcoinMs:0,replayedSDKMs:0,missingSDKTimings:0,verificationMs:0,journalValidationMs:0,encodingMs:0,coordinatorWaitMs:0,
  financialQueueMs:0,workerQueueMs:0,sdkPreparationMs:0,writerLockMs:0,coordinatorDBQueueMs:0,serviceWrapMs:0,serviceVerifyMs:0,serviceWriteMs:0,serviceCursorReads:0,serviceReplyReads:0,serviceReplyEvents:0,recoveryRecordReads:0,recoveryDecodes:0,tradeMemberAllocations:0};
export type TimingSample={id:string;operation:string;step:string;startedAt:number;
  outcome:"running"|"pending"|"completed"|"failed";elapsedMs?:number;counters?:typeof timings;unknown?:("sdkMs"|"coordinatorMs")[]};
const received=new Set<string>();
export function serviceTiming(response:Pick<import("../service").ServiceResponse,"timing"|"timingReceipt"|"replayed"|"unknownTiming">,elapsed:number){
  timings.coordinatorWaitMs+=elapsed;
  if(response.unknownTiming)timings.missingSDKTimings++;
  const receipt=response.timingReceipt;
  if(receipt){
    if(received.has(receipt))return;
    received.add(receipt);
    if(received.size>256)received.delete(received.values().next().value!);
  }
  for(const field of ["sdkMs","sdkPreflightMs","coordinatorMs","inputGuardMs","bitcoinMs","writerLockMs","coordinatorDBQueueMs"] as const){
    const value=response.timing?.[field];
    if(typeof value!=="number"||!Number.isFinite(value)||value<0)continue;
    timings[field]+=value;
    if(field==="sdkMs"&&response.replayed)timings.replayedSDKMs+=value;
  }
}

// Only the active worker recorder consumes these outcomes. Never pass an
// event, request identifier, or error from the transport to this observer.
export type RecoveryCheck =
  | {outcome:"acknowledged"|"write-timeout"|"write-failed";elapsedMs:number}
  | {outcome:"verified"|"incomplete";expected:number;returned:number}
  | {outcome:"read-failed";expected:number};
type RecoveryCheckObserver=(relay:string,check:RecoveryCheck)=>void;
export let recordRecoveryCheck:RecoveryCheckObserver|undefined;
export function observeRecoveryChecks(observer:RecoveryCheckObserver){
  recordRecoveryCheck=observer;
  return ()=>{if(recordRecoveryCheck===observer)recordRecoveryCheck=undefined;};
}
