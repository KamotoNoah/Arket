import {test} from "node:test";
import assert from "node:assert/strict";
import {LAB_SCENES,LAB_DEFAULTS,labFixture,readSelection,selectionQuery,normalizeSelection,type LabSelection} from "./trade-scenes";
import {details,roleOf,validateTradePolicy,verifyTradeConsent} from "../trade/model";
import {allocateContributions} from "../trade/terms";

test("lab scenes cover the current trade states with coherent money for both maker roles",()=>{
  const states=new Set<string>();
  for(const scene of LAB_SCENES)for(const maker of ["buyer","seller"] as const)for(const viewer of ["buyer","seller"] as const){
    const selection=normalizeSelection({...LAB_DEFAULTS,scene:scene.id,maker,viewer,viewport:"phone"});
    const {trade,actor}=labFixture(selection);
    states.add(trade.state);
    validateTradePolicy(trade);
    assert.equal(trade.fixture,true);
    assert.equal(trade.maker_role,maker);
    assert.equal(new Set(details(trade).locks.map(lock=>lock.role)).size,details(trade).locks.length);
    if(trade.state!=="listed"||viewer===maker)assert.equal(roleOf(trade,actor),selection.viewer);
    if(details(trade).allocation){
      const total=details(trade).locks.reduce((sum,lock)=>sum+BigInt(lock.value),0n),allocation=allocateContributions(details(trade).locks,details(trade).allocation!);
      assert.equal(allocation.buyer+allocation.seller+allocation.arbiter,total);
    }
    // A sample must never double as an executable financial authorization.
    assert.throws(()=>verifyTradeConsent(trade));
  }
  assert.deepEqual([...states].sort(),["draft","listed","paused","matched","funded","payment_sent","releasing","completed","withdrawing","withdrawn","cancelling","refunding","refunded","disputed","adjudicating","resolved"].sort());
});

test("lab deep links preserve perspective and viewport; inaccessible drafts stay with their maker",()=>{
  const selection:LabSelection={...LAB_DEFAULTS,scene:"ruling-seller",maker:"buyer",viewer:"seller",viewport:"small"};
  assert.deepEqual(readSelection("?"+selectionQuery(selection)),selection);
  assert.deepEqual(readSelection("?state=draft&maker=seller&viewer=buyer&viewport=tablet"),{...LAB_DEFAULTS,scene:"draft",maker:"seller",viewer:"seller",viewport:"tablet"});
  assert.deepEqual(readSelection("?state=unknown&maker=bad&viewer=bad&viewport=__proto__"),{...LAB_DEFAULTS,scene:"draft",maker:"buyer",viewer:"buyer",viewport:"desktop"});
});
