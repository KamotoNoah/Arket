import {test} from "node:test";
import assert from "node:assert/strict";
import {tradeSoundPlayer,updateSound} from "./update-sound";

const event=(action:string,state:string,source:"peer"|"you"|"platform"="peer")=>({action,state,source});

test("each payment step has its own cue and only a completed release celebrates",()=>{
  for(const source of ["you","peer"] as const){
    const cue=(action:string,state:string)=>updateSound(event(action,state,source));
    assert.equal(cue("publish","listed"),"listed");
    assert.equal(cue("publish","paused"),"attention");
    assert.equal(cue("match","matched"),"matched");
    assert.equal(cue("match","funded"),"ready");
    assert.equal(cue("complete","matched"),"secured");
    assert.equal(cue("open_bitcoin","disputed"),"attention");
    assert.equal(cue("payout","funded"),"ready");
    assert.equal(cue("paid","payment_sent"),"reported");
    assert.equal(cue("release","releasing"),"releasing");
    assert.equal(cue("complete","completed"),"completed");
    for(const state of ["refunding","withdrawn","refunded","resolved"])
      assert.equal(cue("complete",state),"closed");
    assert.equal(cue("decline","payment_sent"),"attention");
    assert.equal(cue("dispute","disputed"),"attention");
    assert.equal(cue("complete","unknown"),undefined);
  }
});

test("local chat, evidence acknowledgements and internal updates do not echo",()=>{
  assert.equal(updateSound(event("chat","funded")),"message");
  assert.equal(updateSound(event("escrow_follow_up","disputed","platform")),"attention");
  assert.equal(updateSound(event("return_follow_up","refunding","platform")),"attention");
  assert.equal(updateSound(event("fund_manually","matched","platform")),"attention");
  assert.equal(updateSound(event("contribution_returned","refunding","platform")),"closed");
  assert.equal(updateSound(event("review","refunding","platform")),undefined);
  for(const action of ["chat","funding","pair_bond","withdraw","refund","evidence","prepared","standing","admin","review","unknown"])
    assert.equal(updateSound(event(action,"completed","you")),undefined);
});

test("bursts play one cue, preserve important milestones and never queue chat",()=>{
  const heard:string[]=[];
  const play=tradeSoundPlayer(sound=>heard.push(sound));
  const message=event("chat","funded");
  play([event("match","matched"),event("complete","matched"),message],0);
  play([event("complete","matched")],80);
  play([event("payout","funded"),message],220);
  play([message,message],900);
  play([message],1000);
  play([event("paid","payment_sent")],1100);
  play([event("release","releasing"),event("complete","completed"),message],1200);
  play([message],1300);
  play([message],3000);
  assert.deepEqual(heard,["matched","ready","message","reported","completed","message"]);
});
