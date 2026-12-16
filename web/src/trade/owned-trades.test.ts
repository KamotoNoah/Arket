import assert from "node:assert/strict";
import {test} from "node:test";
import type {Trade} from "../protocol";
import {ownedTrades} from "./owned-trades";

function trade(revision:string,state:Trade["state"],details?:string,id="trade"):Trade{
  return {id,revision,state,details} as Trade;
}

function fixture(){
  let rows:Trade[]=[];
  const notified:Trade[]=[],cached:Trade[]=[],opened:string[]=[];
  const projection=ownedTrades({
    publish:value=>{rows=value;},
    notifyWorker:async value=>{notified.push(value);},
    cacheWorker:async values=>{cached.push(...values);},
    opened:id=>opened.push(id),
  });
  return {projection,get rows(){return rows;},notified,cached,opened};
}

test("late history pages cannot roll back details, change discovery or notify on denied rows",async()=>{
  const f=fixture(),p=f.projection;
  const current=trade("9007199254740993","completed","{}");
  p.apply("detail",[current]);
  await Promise.resolve();
  const previous=f.rows;
  p.apply("page",[trade("9007199254740992","matched","{}"),trade(current.revision,"completed"),
    trade(current.revision,"funded",'{"stale":true}')]);
  p.apply("active",[trade(current.revision,"funded"),trade("1","matched","{}")]);
  p.apply("cache",[trade(current.revision,"funded","{}")]);
  p.recipientHint(trade(current.revision,"funded"));
  await Promise.resolve();
  assert.equal(f.rows,previous);
  assert.equal(p.choose(trade(current.revision,"funded","{}")),current);
  assert.equal(p.hint(current.id)?.state,"completed");
  assert.equal(p.confirmed(current.id,"completed",current.revision),true);
  assert.equal(p.confirmed(current.id,"funded",current.revision),false);
  assert.deepEqual(f.notified,[current]);
  assert.deepEqual(f.cached,[current]);
  assert.deepEqual(f.opened,[current.id]);

  const corrected=trade(current.revision,"payment_sent",'{"corrected":true}');
  p.apply("active",[corrected]);
  assert.equal(p.choose(current),corrected);
  assert.equal(p.confirmed(current.id,"payment_sent",current.revision),true);
  const newer=trade("9007199254740994","resolved","{}"),other=trade("1","refunded",undefined,"other");
  p.apply("page",[other,other,newer]);
  assert.deepEqual(f.rows,[other,newer]);
});

test("a newer summary retires old coverage until matching authenticated details arrive",async()=>{
  const f=fixture(),p=f.projection;
  const prior=trade("4","matched","{}"),summary=trade("5","completed");
  p.apply("detail",[prior]);
  await Promise.resolve();
  p.apply("page",[summary]);
  p.apply("detail",[prior]);
  p.retry();
  assert.equal(p.choose(prior),summary);
  assert.equal(p.choose(trade("5","matched","{}")),summary);
  assert.equal(p.confirmed(summary.id,summary.state),false);
  assert.equal(p.hasRevision("detail",summary.id),false);
  assert.deepEqual(f.notified,[prior]);
  assert.deepEqual(f.cached,[prior]);
  const full={...summary,details:"{}"};
  p.apply("detail",[full]);
  await Promise.resolve();
  assert.equal(p.hasRevision("detail",summary.id,5n),true);
  assert.equal(p.confirmed(summary.id,summary.state,"5"),true);
  assert.equal(p.choose(summary),full);
  assert.deepEqual(f.rows,[full]);
  assert.deepEqual(f.notified,[prior,full]);
  assert.deepEqual(f.cached,[prior,full]);
});

test("only authenticated details can cover a recent snapshot omission",async()=>{
  const f=fixture(),p=f.projection;
  const display=trade("5","funded","{}"),omitted=trade("5","funded");
  p.apply("cache",[display]);
  p.recipientChecked(display.id,5n);
  assert.throws(()=>p.apply("recent",[trade("1","completed","{}","other"),omitted]),/Missing recent trade details/);
  await Promise.resolve();
  assert.deepEqual(f.rows,[display]);
  assert.deepEqual(f.notified,[]);
  assert.deepEqual(f.cached,[]);
  assert.equal(p.confirmed(display.id,display.state),false);
  p.apply("active",[{...display}]);
  p.apply("recent",[omitted]);
  assert.equal(p.confirmed(display.id,display.state),true);
});
