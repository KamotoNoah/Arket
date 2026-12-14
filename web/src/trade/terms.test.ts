import { test } from "node:test";
import assert from "node:assert/strict";
import { allocateContributions, allocateContribution, contributionRoles, returnContributions, depositSats, percentBps, percentText, saleReserveIssue } from "./terms";



test("a seller reserve covers the exact quote or a lower quote with spendable change",()=>{
  assert.equal(saleReserveIssue(100000n,100001n),"overLimit");
  assert.equal(saleReserveIssue(100000n,100000n),undefined);
  assert.equal(saleReserveIssue(100000n,99999n),"smallChange");
  assert.equal(saleReserveIssue(100000n,99671n),"smallChange");
  assert.equal(saleReserveIssue(100000n,99670n),undefined);
});
test("five-percent deposits and range pricing use integer ceilings", () => {
  assert.equal(depositSats(100000n), 5000n);
  assert.equal(depositSats(100001n), 5001n);
});
test("three independent allocations conserve asymmetric contributions with per-row rounding",()=>{
 const amounts={principal_sats:"100001",maker_bond_sats:"10000",taker_bond_sats:"5001"};
 const allocation=contributionRoles.map(role=>({role,buyerBps:6000,sellerBps:3500,arbiterBps:500}));
 const result=allocateContributions(amounts,allocation);
 assert.deepEqual([result.buyer,result.seller,result.arbiter],[69002n,40250n,5750n]);
 assert.equal(result.rows.reduce((sum,row)=>sum+row.value,0n),result.buyer+result.seller+result.arbiter);
 assert.deepEqual(allocateContribution(1n,{buyerBps:5000,sellerBps:5000,arbiterBps:0}),{buyer:1n,seller:0n,arbiter:0n});
 for(const maker of ["buyer","seller"] as const){
  const returned=allocateContributions(amounts,returnContributions(maker));
  assert.equal(returned.buyer,maker==="buyer"?10000n:5001n);assert.equal(returned.seller,maker==="buyer"?105002n:110001n);assert.equal(returned.arbiter,0n);
 }
 const exact=allocateContributions({principal_sats:"100000",maker_bond_sats:"5000",taker_bond_sats:"5000"},returnContributions("seller"));
 assert.equal(exact.buyer,5000n);assert.equal(exact.seller,105000n);
 for(const rows of [allocation.slice(1),[allocation[0],allocation[0],allocation[2]],[{...allocation[0],buyerBps:6001},...allocation.slice(1)]])assert.throws(()=>allocateContributions(amounts,rows));
});
test("dust is checked only after all three contributions are combined",()=>{
 const amounts={principal_sats:"100000",maker_bond_sats:"5000",taker_bond_sats:"5000"};
 const rows=contributionRoles.map(role=>({role,buyerBps:30,sellerBps:9970,arbiterBps:0}));
 assert.equal(allocateContributions(amounts,rows).buyer,330n);
 assert.throws(()=>allocateContributions(amounts,rows.map(row=>({...row,buyerBps:29,sellerBps:9971}))),/330/);
 assert.equal(allocateContributions(amounts,rows.map(row=>({...row,buyerBps:0,sellerBps:0,arbiterBps:10000}))).arbiter,110000n);
});
test("percentage input has exact basis-point precision", () => {
  for (const value of ["0", "0.01", "33.33", "99.99", "100"]) assert.equal(percentBps(percentText(percentBps(value))), percentBps(value));
  for (const value of ["100.01", "-1", "NaN", "0.001", "1e2"]) assert.throws(() => percentBps(value));
});
