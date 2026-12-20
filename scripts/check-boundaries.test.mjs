import {test} from "node:test";
import assert from "node:assert/strict";
import {checkBoundaries} from "./check-boundaries.mjs";
const sources=entries=>Object.entries(entries).map(([path,text])=>({path,text}));
test("production rejects static, dynamic, re-exported and type-only fixture imports",()=>{
 for(const statement of ['import "../../test/fixture"','export * from "../dev/fixture"','void import("../dev/fixture")','type Fixture=import("../../test/fixture").Fixture']){
  const failures=checkBoundaries(sources({"web/src/trade/room.ts":statement,"web/test/fixture.ts":"export type Fixture={};","web/src/dev/fixture.ts":"export type Fixture={};"}));assert.equal(failures.length,1);assert.match(failures[0],/production imports fixture/);
 }
 assert.deepEqual(checkBoundaries(sources({"web/src/trade/room.test.ts":'import "../../test/fixture"',"web/src/dev/lab.tsx":'import "../../test/fixture"'})),[]);
});
test("worker checks indirect runtime UI while type-only contracts remain allowed",()=>{
 const common={"web/src/wallet/worker.ts":'import "./owner"',"web/src/wallet/owner.ts":'import {type WalletState} from "./WalletPanel"',"web/src/wallet/WalletPanel.tsx":'import "react"'};
 assert.deepEqual(checkBoundaries(sources(common)),[]);
 assert.match(checkBoundaries(sources({...common,"web/src/wallet/owner.ts":'export {WalletPanel} from "./WalletPanel"'}))[0],/Wallet worker imports UI/);
});
test("pure presentation rejects indirect runtime owners without rejecting model types",()=>{
 const common={"web/src/trade/view.ts":'import type {TradeDetails} from "./model"',"web/src/trade/model.ts":'import "../wallet/contracts"',"web/src/wallet/contracts.ts":""};
 assert.deepEqual(checkBoundaries(sources(common)),[]);
 assert.match(checkBoundaries(sources({...common,"web/src/trade/view.ts":'import "./model"'}))[0],/Pure trade presentation imports a runtime owner/);
});
test("the trade model verifies payments without loading the wallet signers",()=>{
 for(const name of ["trade","contract-signing"]){
  const modules={"web/src/trade/model.ts":'import "./verify"',"web/src/trade/verify.ts":`import "../wallet/${name}"`,[`web/src/wallet/${name}.ts`]:""};
  assert.match(checkBoundaries(sources(modules))[0],/Pure trade model imports a live/);
 }
});
test("reading trade deadlines on Home keeps the transaction SDK lazy",()=>{
 const modules={"web/src/trade/owned-trades.ts":'import "./lifecycle"',"web/src/trade/lifecycle.ts":'import type {Transaction} from "@arkade-os/sdk"'};
 assert.deepEqual(checkBoundaries(sources(modules)),[]);
 assert.match(checkBoundaries(sources({...modules,"web/src/trade/lifecycle.ts":'import {Transaction} from "@arkade-os/sdk"'}))[0],/Pure trade presentation/);
});
test("trade projections, follow-up and chat can share wallet types without loading a wallet or UI",()=>{
 for(const name of ["listings","room-view","trade-guidance","follow-up","trade-chat","offer-draft","offer-actions"]){
  const entry=`web/src/trade/${name}.ts`;
  const client={"web/src/wallet/client.ts":""};
  assert.deepEqual(checkBoundaries(sources({...client,[entry]:'type Wallet = typeof import("../wallet/client").wallet'})),[]);
  for(const dependency of ["../wallet/client","react"]){
   assert.match(checkBoundaries(sources({...client,[entry]:`import "${dependency}"`}))[0],/Pure trade presentation/);
  }
 }
});
test("TypeScript extension substitution and directory resolution preserve runtime boundaries",()=>{
 for(const [specifier,target] of [["./adapter.js","adapter.ts"],["./adapter.mjs","adapter.mts"],["./adapter.cjs","adapter.cts"],["./adapter","adapter/index.ts"]]){
  const common={"web/src/wallet/worker.ts":`import '${specifier}'`,["web/src/wallet/"+target]:"import 'react'"};
  assert.match(checkBoundaries(sources(common))[0],/Wallet worker imports UI/,specifier);
  assert.deepEqual(checkBoundaries(sources({...common,"web/src/wallet/worker.ts":`import type {} from '${specifier}'`})),[]);
 }
 assert.match(checkBoundaries(sources({"web/src/trade/view.ts":"import '../wallet/adapter.js'","web/src/wallet/adapter.ts":""}))[0],/Pure trade presentation/);
 assert.match(checkBoundaries(sources({"web/src/trade/owner.ts":"export * from '../../test/fixture.mjs'","web/test/fixture.mts":""}))[0],/production imports fixture/);
});
test("visual lab rejects transitive live loaders and transports, but shares type contracts",()=>{
 for(const target of ["wallet/client","wallet/storage","wallet/vault","trade/storage","service"]){
  const paths={"web/src/dev/trade-lab.tsx":"import '../wallet/ActivityView'",
   "web/src/wallet/ActivityView.tsx":`import '../${target}'`,[`web/src/${target}.ts`]:""};
  assert.match(checkBoundaries(sources(paths)).join("\n"),/Visual lab imports a live owner/);
  assert.deepEqual(checkBoundaries(sources({...paths,"web/src/wallet/ActivityView.tsx":`import type {} from '../${target}'`})),[]);
 }
});
