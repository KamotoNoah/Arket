import assert from "node:assert/strict";
import {test} from "node:test";
import {classifyCommandError,commandAdmission,commandContention,handoverAdmission} from "./command-admission";
import {FinancialBusy,FinancialPending,RecoveryFailure,WalletPaymentPending,WalletRefusal} from "./types";
import {ServiceError} from "../service";
import type {Trade} from "../protocol";

const trade = {} as Trade; // Only the action affects contention.

test("trade verification errors keep internal account details out of the message",()=>{
  const state={status:"unlocked",connected:true} as const;
  for(const error of [new Error("Could not read the saved reputation."),new Error("Financial trade: The listing or standing pass is no longer available."),
    Object.assign(new Error("internal detail"),{code:"standing_admission"})]){
    assert.equal(classifyCommandError("1",error,state).error,"Your wallet couldn’t verify this trade. If this continues, check Backup & recovery.");
  }
});

test("backup failures expose only a bounded reason and hostname, never relay text or the full URL",()=>{
  const state={status:"unlocked",connected:true} as const;
  for(const [reason,expected] of [
    ["connect-failed",/connect to/],["auth-failed",/verify your wallet/],
    ["write-unacked",/confirm the save/],["write-refused",/refused to save/],
    ["read-timeout",/too long/],["read-refused",/refused to return/],
    ["disconnected",/connection closed/],["cooldown",/waiting before/],["no-reader",/ready to read/],
  ] as const){
    const url=reason==="no-reader"?undefined:"wss://backup.example:8443/private?token=secret";
    const failure=new RecoveryFailure("unavailable","private relay response",url,reason);
    const reply=classifyCommandError("recovery",failure,state);
    assert.deepEqual(reply.recoveryIssue,{kind:"unavailable",reason,...(url?{service:"backup.example"}:{})});
    assert.match(reply.error,expected);
    assert.doesNotMatch(JSON.stringify(reply),/private|secret|8443/);
  }
  const archive=classifyCommandError("restoreReservations",new RecoveryFailure("unavailable","private"),state);
  assert.doesNotMatch(archive.error,/private|backup/i);
});

test("coordinator refusals explain the next step without exposing reply text or authorizing a retry",()=>{
  const state={status:"unlocked",connected:true} as const;
  for(const [status,code,expected] of [
    [409,"publish_unobserved",/verify your deposit on Ark/],
    [409,"standing_admission",/Backup & recovery/],
    [409,"writer_unobserved",/confirmed the saved transaction/],
    [409,"renewal_fee_changed",/Review the renewal again/],
    [409,"draft_expired",/draft has expired/],
    [409,"funding_expired",/funding window has closed/],
    [409,"writer_busy",/other device/],
    [409,"writer_stale",/Trade access changed/],
    [409,"writer_expired",/access expired/],
    [409,"writer_uncertain",/needs confirmation on Ark/],
    [409,"writer_intent_conflict",/match this request to the saved transaction/],
    [409,"writer_not_submitted",/Check the saved payment/],
    [409,"trade_state",/current trade state/],
    [409,"revision_changed",/latest details/],
    [400,"trade_terms",/price, fees and timing/],
    [503,"unavailable",/temporarily unavailable/],
    [409,"unknown",/coordinator declined/],
  ] as const){
    const refusal=new ServiceError(status,code,"Financial trade: private server detail");
    for(const error of [refusal,new Error(refusal.message,{cause:refusal})]){
      const reply=classifyCommandError("publish",error,state);
      assert.match(reply.error,expected);
      assert.doesNotMatch(reply.error,/private|Financial|could not complete this request/);
      assert.equal(reply.pending,undefined);
      assert.equal(reply.publishIssue,undefined);
    }
  }
});

test("a deadline gives a safe next step without claiming whether the request was accepted",()=>{
  const state={status:"unlocked",connected:true} as const;
  const error=new DOMException("Financial private detail","TimeoutError");
  const reply=classifyCommandError("publish",error,state);
  assert.match(reply.error,/didn’t receive a reply in time. Check progress/);
  assert.doesNotMatch(reply.error,/private/);
  assert.equal(reply.pending,undefined);
  assert.equal(reply.publishIssue,undefined);
});

test("metadata and reads do not inherit the trade funding gate",()=>{
  for(const action of ["pause","resume","discard"] as const)
    assert.deepEqual(commandContention({method:"tradeAction",trade,action}),{});
  assert.deepEqual(commandContention({method:"tradeChat",trade}),{});
  assert.deepEqual(commandContention({method:"caseChat",trade}),{});
  assert.equal(commandContention({method:"tradeAction",trade,action:"match"}).sdk,undefined);
  assert.equal(commandContention({method:"tradeAction",trade,action:"release"}).sdk,"tradeFunding");
  assert.deepEqual(commandContention({method:"tradeAction",trade,action:"sync"}),{deferTradeSync:true});
});

test("handover distinguishes posted effects, worker-owned work and interruptible opening",()=>{
  assert.equal(handoverAdmission("tradeAction"),"posted");
  assert.equal(handoverAdmission("discover"),"worker");
  assert.equal(handoverAdmission("cacheTrades"),"worker");
  assert.equal(handoverAdmission("caseChat"),"worker");
  assert.equal(handoverAdmission("connect"),"interruptible");
  assert.equal(handoverAdmission("configure"),"interruptible");
});

test("contention distinguishes waiting for exact work from starting work",()=>{
  assert.equal(commandContention({method:"writer",action:"release"}).bitcoinExit,"refuse");
  assert.equal(commandContention({method:"writer",action:"claim"}).withdrawal,undefined);
  assert.equal(commandContention({method:"discover"}).withdrawal,"wait");
  assert.equal(commandContention({method:"receiveLightning",id:"saved"}).sdk,undefined);
  const invoice=commandContention({method:"receiveLightning",amount:"1000"});
  assert.equal(invoice.sdk,"refuse");
  assert.equal(invoice.withdrawal,"refuse");
});

test("the admission gate defers exact sync and rechecks SDK contention after a withdrawal",async()=>{
  let finish!:()=>void;
  let active:Promise<void>|undefined=new Promise<void>(resolve=>{finish=resolve;});
  let sdkBusy=false;
  const admission=commandAdmission({withdrawal:()=>active,sdkBusy:()=>sdkBusy,deferTrade:()=>{throw new Error("deferred");}});
  assert.throws(()=>admission.admit({method:"tradeAction",action:"sync",trade}),/deferred/);
  assert.equal(admission.admit({method:"tradeAction",action:"pause",trade}),undefined);
  const waiting=admission.admit({method:"discover"});
  assert.ok(waiting);
  active=undefined;sdkBusy=true;finish();
  await assert.rejects(waiting,/No new payment has started/);
});

test("recovery reads leave the exit available and disputes allow ordinary wallet work",async()=>{
  const admission=commandAdmission({withdrawal:()=>undefined,sdkBusy:()=>false,deferTrade:()=>{throw new Error("deferred");}});
  for(const action of ["review","quote"] as const){
    const read={method:"bitcoinRecovery" as const,action,relays:[]};
    await admission.runBitcoinExit(read,async()=>{
      assert.equal(admission.ordinaryBitcoinBusy(),false);
      await admission.runBitcoinExit({method:"bitcoinDispute",action:"review",trade},async()=>{
        assert.equal(admission.busy(),false);
        assert.equal(admission.handoverBusy(),true);
        admission.requireFunding();
        await assert.rejects(admission.runBitcoinExit(read,async()=>({})),FinancialBusy);
        return {};
      });
      return {};
    });
    assert.equal(admission.handoverBusy(),false);
  }
});

test("paused execution and sponsorship keep ownership until detached work settles",async()=>{
  const finished:string[]=[];
  const admission=commandAdmission({withdrawal:()=>undefined,sdkBusy:()=>false,
    deferTrade:()=>{throw new Error("deferred");},exitFinished:method=>finished.push(method)});
  for(const action of ["execute","sponsor"] as const){
    let signal!:AbortSignal,settle!:()=>void;
    const execution=new Promise<void>(resolve=>{settle=resolve;});
    await admission.runBitcoinExit({method:"bitcoinRecovery",action,relays:[]},async(abort,detach)=>{
      signal=abort.signal;
      detach(execution);
      return {};
    });
    admission.stopBitcoinExit();
    assert.equal(signal.aborted,true);
    assert.throws(admission.requireFunding,/Bitcoin recovery is active/);
    await assert.rejects(admission.runBitcoinExit({method:"bitcoinDispute",action:"handoff",trade},async()=>({})),FinancialBusy);
    assert.deepEqual(finished,[]);
    settle();
    await execution;
    assert.equal(admission.busy(),false);
    assert.deepEqual(finished.splice(0),["bitcoinRecovery"]);
  }
});

test("foreground and matched follow-up keep one ordered lane after a failed command",async()=>{
  const admission=commandAdmission({withdrawal:()=>undefined,sdkBusy:()=>false,deferTrade:()=>{throw new Error("deferred");}});
  const stages:string[]=[];
  const first=admission.enqueue(async()=>{stages.push("command");throw new Error("failed");},()=>{
    assert.equal(admission.foreground,0);
    stages.push("wake");
  });
  const next=admission.enqueue(async()=>{stages.push("follow-up");});
  assert.equal(admission.foreground,1);
  await assert.rejects(first,/failed/);
  await next;
  assert.deepEqual(stages,["command","wake","follow-up"]);
});

test("session-guarded concurrent reads reject stale sessions before publishing and classify command errors",async()=>{
  const admission=commandAdmission({withdrawal:()=>undefined,sdkBusy:()=>false,deferTrade:()=>{throw new Error("deferred");}});
  const replies:unknown[]=[];
  let current=true;
  admission.runSessionGuard("req-1",msg=>replies.push(msg),()=>current?()=>{if(!current)throw new Error("Wallet session changed.");}:undefined,
    async()=>{current=false;return {tradeIDs:["a"]};},()=>"unavailable");
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(replies,[{id:"req-1",error:"unavailable"}]);

  const state={status:"unlocked",connected:true} as const;
  assert.equal(classifyCommandError("1",new Error("internal stack detail"),state).error,"Arket could not complete this request.");
  assert.equal(classifyCommandError("2",new WalletPaymentPending("Financial check earlier payment"),state).pending,"wallet");
  assert.equal(classifyCommandError("3",new FinancialBusy("Financial busy"),state).pending,"busy");
  assert.equal(classifyCommandError("4",new FinancialPending("Financial pending"),state).pending,"effect");
  assert.equal(classifyCommandError("5",new RecoveryFailure("unavailable"),state).recoveryIssue?.kind,"unavailable");
  // A refusal written for the trader keeps its own words; raw errors stay hidden.
  assert.equal(classifyCommandError("6",new WalletRefusal("This invoice has expired. Ask for a new invoice."),state).error,"This invoice has expired. Ask for a new invoice.");
  assert.equal(classifyCommandError("6",new WalletRefusal("x"),state).pending,undefined);
});
