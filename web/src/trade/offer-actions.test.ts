import assert from "node:assert/strict";
import {test} from "node:test";
import {CHAIN} from "../deployment";
import {labFixture,LAB_TIME,type SceneID} from "../dev/trade-scenes";
import type {Trade} from "../protocol";
import {readTradeDetails} from "./lifecycle";
import {listingDisplay} from "./listings";
import {offerActions,savedOfferChange} from "./offer-actions";

function fixture(scene:SceneID,retired=false){
  const {trade}=labFixture({scene,maker:"seller",viewer:"seller"});
  const terms=readTradeDetails(trade);
  terms.operator=(retired?CHAIN.retiredSigners[0]:CHAIN.signer).slice(2);
  trade.details=JSON.stringify(terms);
  return {trade,terms,end:terms.publicUntil!*1000};
}

for(const scene of ["listed","paused"] as const){
  test(`${scene} maker keeps a return at expiry and can renew only with the active provider key`,()=>{
    for(const retired of [false,true]){
      const {trade,end}=fixture(scene,retired);
      const before=offerActions(trade,trade.maker,{now:end-1});
      assert.equal(before.change,retired?undefined:scene==="listed"?"pause":"resume");
      assert.equal(before.renew,undefined);
      assert.deepEqual(before.withdraw,{disabled:false,review:true});

      const expired=offerActions(trade,trade.maker,{now:end});
      assert.equal(expired.change,undefined);
      assert.deepEqual(expired.renew,retired?undefined:{disabled:false,review:false});
      assert.deepEqual(expired.withdraw,{disabled:false,review:false});
    }
  });
}

test("a paused offer that never became public can only be closed",()=>{
  const {trade,terms}=fixture("paused");
  delete terms.publicUntil;
  const actions=offerActions({...trade,details:JSON.stringify(terms)},trade.maker,{now:LAB_TIME});
  assert.equal(actions.change,undefined);
  assert.equal(actions.renew,undefined);
  assert.deepEqual(actions.withdraw,{disabled:false,review:true});
});

test("renewal after withdrawal waits for expiry and requires review of the new deposit",()=>{
  for(const retired of [false,true]){
    const {trade,end}=fixture("withdrawn",retired);
    assert.equal(offerActions(trade,trade.maker,{now:end-1}).renew,undefined);
    const actions=offerActions(trade,trade.maker,{now:end});
    assert.equal(actions.withdraw,undefined);
    assert.deepEqual(actions.renew,retired?undefined:{disabled:false,review:true});
  }
  const {trade,end}=fixture("withdrawing");
  assert.equal(offerActions(trade,trade.maker,{now:end}).renew,undefined);
});

test("only a maker with details gets fresh offer actions",()=>{
  for(const scene of ["draft","listed","paused","withdrawn"] as const){
    const {trade,terms}=fixture(scene);
    const summary:Trade={...trade,details:undefined,listing_display:listingDisplay(terms)};
    for(const now of [LAB_TIME,LAB_TIME+86400000]){
      for(const actions of [
        offerActions(trade,undefined,{now}),
        offerActions(trade,"other",{now}),
        offerActions(summary,trade.maker,{now}),
      ]){
        assert.equal(actions.change,undefined);
        assert.equal(actions.withdraw,undefined);
        assert.equal(actions.renew,undefined);
        assert.equal(actions.publish,false);
        assert.equal(actions.discard,false);
      }
    }
  }
});

test("a saved change takes precedence through expiry, retirement and a competing match",()=>{
  for(const availability of [{action:"pause",pending:true},{action:"pause",pending:false,unknown:true}] as const){
    for(const retired of [false,true]){
      const {trade,end}=fixture("paused",retired);
      const before=offerActions(trade,trade.maker,{now:end-1,availability});
      assert.equal(before.change,"pause");
      assert.equal(before.withdraw?.disabled,true);
      const after=offerActions(trade,trade.maker,{now:end,availability});
      assert.equal(after.change,"pause");
      assert.equal(after.withdraw?.disabled,true);
      assert.equal(after.renew?.disabled,retired?undefined:true);
    }
    const {trade}=fixture("matched");
    const taken=offerActions(trade,trade.maker,{availability});
    assert.equal(taken.change,"pause");
    assert.equal(taken.withdraw,undefined);
    assert.equal(taken.renew,undefined);
    assert.equal(offerActions(trade,trade.taker,{availability}).change,undefined);
  }
});

test("only the saved change for this offer can be retried on a newer listing",()=>{
  const {trade,end}=fixture("listed");
  const changes=[
    {id:"other",action:"discard",revision:"3"},
    {id:trade.id,action:"resume",revision:"2"},
  ] as const;
  const availability=savedOfferChange(trade.id,changes);
  assert.equal(availability?.retryRevision,"2");
  assert.equal(availability?.unknown,true);
  assert.equal(savedOfferChange("unrelated",changes),undefined);
  const actions=offerActions(trade,trade.maker,{now:end-1,availability});
  assert.equal(actions.change,"resume");
  assert.equal(actions.withdraw?.disabled,true);
  assert.equal(offerActions(trade,trade.maker,{now:end-1}).change,"pause");
});

test("draft expiry preserves reserved work and never offers a second publication or deletion",()=>{
  const {trade,terms}=fixture("draft");
  const end=terms.draftExpiresAt!*1000;
  for(const change of [{rollover:{operation:"saved"}},{locks:[{role:"maker_bond"}]},
    {funding:{maker:{operation:"saved",locks:[]}}}]){
    const reserved={...trade,details:JSON.stringify({...terms,...change})};
    for(const now of [end-1,end]){
      const actions=offerActions(reserved,trade.maker,{now});
      assert.equal(actions.draftInactive,false);
      assert.equal(actions.discard,false);
      assert.equal(actions.publish,false);
    }
  }
  const deleting=offerActions(trade,trade.maker,{now:end-1,availability:{action:"discard",pending:false,unknown:true}});
  assert.equal(deleting.change,"discard");
  assert.equal(deleting.discard,false);
  assert.equal(deleting.publish,false);
  for(const retired of [false,true]){
    const {trade}=fixture("draft",retired);
    const active=offerActions(trade,trade.maker,{now:end-1});
    assert.equal(active.publish,!retired);
    assert.equal(active.discard,true);
    const expired=offerActions(trade,trade.maker,{now:end});
    assert.equal(expired.draftInactive,true);
    assert.equal(expired.publish,false);
    assert.equal(expired.discard,false);
  }
});
