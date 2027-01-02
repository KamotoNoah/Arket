import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {OnchainWallet,SingleKey} from "@arkade-os/sdk";
import {expect} from "@playwright/test";
import {boardingFixture} from "../web/test/boarding-fixture";
import {routeExecutor} from "../web/test/executor-fixture";
import {arkOnly} from "../web/src/wallet/ark";
import type {ActivityList} from "../web/src/wallet/activity";
import type {WalletState} from "../web/src/wallet/types";
import type {ConversionReview} from "../web/src/wallet/sdk-maintenance";
import type {WithdrawalReview} from "../web/src/wallet/withdrawal";
import {browserFactory,type BrowserWallet} from "./browser.ts";

type Review<T>={review:T;bind:Record<string,string>};
type Withdrawal=NonNullable<WalletState["withdrawal"]>;

test("terminal offline deposits require approval and leave regular receiving separate",{
  skip:!process.env.ARKET_TEST_DATABASE_URL,timeout:60_000,
},async t=>{
  const fixture=await boardingFixture({executor:true});
  const profile=await mkdtemp(join(tmpdir(),"arket-cli-offline-"));
  const open=browserFactory({origin:fixture.url,network:"mutinynet",coordinator:"arket-local-v1",release:null});
  let active:BrowserWallet|undefined;
  t.after(async()=>{
    try{await active?.close();}
    finally{await fixture.close();await rm(profile,{recursive:true,force:true});}
  });
  const wallet=active=await open(profile);
  const {attempts}=await routeExecutor(wallet.context,fixture.url+"/executor",fixture.info.signerPubkey);
  const deposits=()=>attempts.filter(a=>a.onchain);
  await wallet.call("generate");
  await wallet.call("protect",{password:crypto.randomUUID()});
  const options={offline:"true"};
  const {review}=await wallet.call<Review<{maxFeeSatsPerDeposit:number}>>("bitcoin.receive",options);
  assert.equal(review.maxFeeSatsPerDeposit,1000);
  assert.equal(deposits().length,0);
  const offline=await wallet.call("bitcoin.receive",{...options,confirm:"true"});
  assert.equal(deposits().length,1);
  assert.deepEqual(offline,{address:deposits()[0].address,maxFeeSatsPerDeposit:1000});
  // A watch on the initial Ark receive key would be extended to another
  // Bitcoin address as soon as the SDK finishes separating the two keys.
  const initialRenewal=attempts.find(a=>!a.onchain);
  assert.ok(initialRenewal);
  assert.notEqual(deposits()[0].owner,initialRenewal.owner);
  assert.deepEqual(await wallet.call("bitcoin.receive",{...options,confirm:"true"}),offline);
  assert.equal(deposits().length,1);
  const regular=await wallet.call<{address:string}>("bitcoin.receive",{confirm:"true"});
  assert.match(regular.address,/^tb1p/);
  assert.notEqual(regular.address,deposits()[0].address);
  await wallet.call("bitcoin.pause",{confirm:"true"});
  await assert.rejects(wallet.call("bitcoin.receive",options),/resume conversion/);
  assert.equal(deposits().length,1);
});

test("terminal Bitcoin deposit, reviewed conversion and withdrawal receipt after reopening",{
  skip:!process.env.ARKET_TEST_DATABASE_URL,timeout:120_000,
},async t=>{
  const fixture=await boardingFixture();
  const profile=await mkdtemp(join(tmpdir(),"arket-cli-bitcoin-"));
  const open=browserFactory({origin:fixture.url,network:"mutinynet",coordinator:"arket-local-v1",release:null});
  let active:BrowserWallet|undefined;
  t.after(async()=>{
    try{await active?.close();}
    finally{await fixture.close();await rm(profile,{recursive:true,force:true});}
  });
  // A nonzero fee requires explicit review instead of automatic conversion.
  fixture.info.fees.intentFee.onchainInput="100.0";
  const wallet=active=await open(profile);
  const password=crypto.randomUUID();
  await wallet.call("generate");
  await wallet.call("protect",{password});
  const pause=await wallet.call<Review<unknown>>("bitcoin.pause");
  assert.ok(pause.review);
  await wallet.call("bitcoin.pause",{...pause.bind,confirm:"true"});
  const automatic=async()=>(await wallet.call<{conversionEnabled:boolean}>("bitcoin.status")).conversionEnabled;
  assert.equal(await automatic(),false);
  const receive=await wallet.call<Review<unknown>>("bitcoin.receive");
  assert.ok(receive.review);
  const {address}=await wallet.call<{address:string}>("bitcoin.receive",{...receive.bind,confirm:"true"});
  assert.match(address,/^tb1p/);
  assert.equal(await automatic(),true);
  // Without an executor the regular address must never be advertised as offline.
  await assert.rejects(wallet.call("bitcoin.receive",{offline:"true"}),/Offline Bitcoin deposits are unavailable/);
  await wallet.call("bitcoin.pause",{confirm:"true"});
  const deposit=await fixture.deposit(address,42_000);
  const pending=await wallet.call<{bitcoin:{pendingSats:string;confirmedSats:string}}>("balance");
  assert.equal(pending.bitcoin.pendingSats,"42000");
  assert.equal(pending.bitcoin.confirmedSats,"42000");
  assert.equal(await automatic(),false);
  await wallet.call("bitcoin.receive",{confirm:"true"});
  const conversion=await wallet.call<Review<ConversionReview>>("bitcoin.convert");
  assert.equal(conversion.review.gross,"42000");
  assert.equal(conversion.review.fee,"100");
  assert.equal(conversion.review.net,"41900");
  assert.equal(conversion.review.inputs[0].outpoint,deposit.txid+":0");
  assert.equal(fixture.calls.register,0);
  const converted=await wallet.call<{phase:string}>("bitcoin.convert",{...conversion.bind,confirm:"true"});
  assert.equal(converted.phase,"completed");
  await expect.poll(async()=>(await wallet.call<{availableSats:string}>("balance")).availableSats,
    {timeout:30_000}).toBe("41900");

  const destination=await OnchainWallet.create(SingleKey.fromRandomBytes(),"mutinynet",arkOnly);
  const args={address:destination.address,amount:"20000"};
  const withdrawal=await wallet.call<Review<WithdrawalReview>>("bitcoin.withdraw",args);
  assert.equal(withdrawal.review.address,args.address);
  assert.equal(withdrawal.review.amount,args.amount);
  assert.equal(fixture.calls.register,1);
  const paid=await wallet.call<Withdrawal>("bitcoin.withdraw",{...args,...withdrawal.bind,confirm:"true"});
  assert.ok(paid.id);
  assert.equal(paid.phase,"confirmed");
  await wallet.close();
  active=undefined;
  const reopened=active=await open(profile);
  await reopened.call("unlock",{password});
  const saved=await reopened.call<Withdrawal>("bitcoin.status",{id:paid.id});
  assert.equal(saved.phase,"confirmed");
  assert.equal(saved.txid,paid.txid);
  assert.equal(saved.amount,args.amount);
  assert.equal(saved.address,args.address);
  const {items}=await reopened.call<ActivityList>("history");
  assert.ok(items.some(row=>row.kind==="Bitcoin boarding"&&row.amount===41_900));
  assert.ok(items.some(row=>row.kind==="Bitcoin withdrawal"&&row.id===paid.id&&row.status==="confirmed"));
  assert.equal(fixture.calls.register,2);
  assert.equal(fixture.calls.finalize,2);
  assert.deepEqual(fixture.calls.errors,[]);
});
