import assert from "node:assert/strict";
import {test} from "node:test";
import {command,deliver,newInboxes,sceneEvent} from "./telegram-lab";
import {LAB_TIME,labFixture,type SceneID} from "./trade-scenes";

test("lab settlement sends progress then confirmation, without turning a decline into a second report",()=>{
  function texts(action:string,scene:SceneID){
    const {trade}=labFixture({scene,maker:"seller",viewer:"buyer"});
    const boxes=deliver(newInboxes(),{action,trade,now:LAB_TIME},LAB_TIME);
    assert.deepEqual(boxes.buyer.messages,boxes.seller.messages);
    return boxes.buyer.messages.map(row=>row.text.split("\n")[1]).reverse();
  }
  assert.deepEqual(texts("release","completed"),["Release is in progress.","Trade completed. Funds were released."]);
  assert.deepEqual(texts("refund","refunded"),["Trade cancelled. Returns are in progress.","Cancellation returns were confirmed."]);
  assert.deepEqual(texts("cancel_early","early-cancelled"),["Trade cancelled. Check your deposit return in Arket."]);
  assert.deepEqual(texts("decline","payment_sent"),["The cancellation request was declined."]);
  assert.deepEqual(texts("chat","payment_sent"),[]);
  assert.deepEqual(texts("case_reply","disputed"),[]);
  assert.deepEqual(texts("evidence","disputed"),[]);
  for(const scene of ["draft","verifying","service-outage","expired","funding-pending"] as const)
    assert.equal(sceneEvent(scene,"buyer","room"),undefined);
});

test("only the recipient sees a chat alert after a gap of more than five minutes",()=>{
  const event=sceneEvent("funded","seller","room")!;
  let boxes=newInboxes();
  function chat(sender:"seller"|"buyer",after:number){
    boxes=deliver(boxes,{...event,action:"chat",sender},LAB_TIME+after);
    return [boxes.buyer.messages.length,boxes.seller.messages.length];
  }
  assert.deepEqual(chat("seller",0),[1,0]);
  assert.deepEqual(chat("buyer",300000),[1,0]);
  assert.deepEqual(chat("buyer",300001),[1,0]);
  assert.deepEqual(chat("buyer",600002),[1,1]);
});

test("a paused withdrawal asks only the maker to check the deposit return",()=>{
  const event=sceneEvent("paused","seller","room")!;
  const boxes=deliver(newInboxes(),{...event,action:"withdraw"},LAB_TIME);
  assert.deepEqual(boxes.buyer.messages,[]);
  assert.equal(boxes.seller.messages[0].text,"Trade 334772\nOffer paused. Check your deposit return in Arket.");
});

test("the maker's confirmed lock invites only the taker back before payment readiness",()=>{
  for(const maker of ["seller","buyer"] as const){
    const event=sceneEvent("seller-funded",maker,"room")!;
    const taker=maker==="seller"?"buyer":"seller";
    for(const action of [event.action,"lock"]){
      const boxes=deliver(newInboxes(),{...event,action},LAB_TIME);
      assert.deepEqual(boxes[maker].messages,[]);
      assert.match(boxes[taker].messages[0].text,/The maker locked their funds/);
    }
    const match=sceneEvent("matched",maker,"room")!;
    assert.deepEqual(deliver(newInboxes(),{...match,action:"complete"},LAB_TIME),newInboxes());
  }
});

test("only the taker is notified about their automatic return",()=>{
  for(const maker of ["seller","buyer"] as const){
    const event=sceneEvent("bond-pending",maker,"room")!;
    const taker=maker==="seller"?"buyer":"seller";
    for(const action of ["contribution_returned","return_follow_up"]){
      const boxes=deliver(newInboxes(),{...event,action},LAB_TIME);
      assert.deepEqual(boxes[maker].messages,[]);
      assert.match(boxes[taker].messages[0].text,action==="return_follow_up"?/batch return/:/funds have returned/);
    }
  }
});

test("manual funding alerts go only to a seller who listed the offer",()=>{
  for(const maker of ["seller","buyer"] as const){
    const event=sceneEvent("matched",maker,"room")!;
    const boxes=deliver(newInboxes(),{...event,action:"fund_manually"},LAB_TIME);
    assert.deepEqual(boxes.buyer.messages,[]);
    assert.equal(boxes.seller.messages.length,maker==="seller"?1:0);
  }
});

test("a simulated code expires, is single-use and is invalidated after five bad attempts",()=>{
  const stopped=command(newInboxes().buyer,{kind:"stop"},0);
  assert.deepEqual(stopped.preferences,{trades:true,offers:false,rules:[]});
  const pending=command(stopped,{kind:"start",code:"123456"},0);
  const confirm={kind:"confirm",code:"123456"} as const;
  assert.equal(command(pending,confirm,600000).linked,false);
  const connected=command(pending,confirm,599999);
  assert.equal(connected.linked,true);
  assert.equal(command(connected,confirm,599999),connected);
  let failed=pending;
  for(let i=1;i<=5;i++)failed=command(failed,{kind:"confirm",code:"000000"},i);
  assert.equal(command(failed,confirm,10).linked,false);
  assert.equal(failed.pairing,undefined);
});
