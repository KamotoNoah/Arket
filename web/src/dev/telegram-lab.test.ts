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
  assert.deepEqual(texts("decline","payment_sent"),["The cancellation request was declined."]);
  assert.deepEqual(texts("chat","payment_sent"),[]);
  assert.deepEqual(texts("evidence","disputed"),[]);
  for(const scene of ["draft","verifying","service-outage","expired","funding-pending"] as const)
    assert.equal(sceneEvent(scene,"buyer","room"),undefined);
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
