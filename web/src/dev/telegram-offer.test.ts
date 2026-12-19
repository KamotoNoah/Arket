import assert from "node:assert/strict";
import {test} from "node:test";
import type {Trade} from "../protocol";
import type {TelegramRule} from "../wallet/telegram";
import {telegramOffer} from "./telegram-offer";
import {LAB_TIME,labFixture} from "./trade-scenes";

const any:TelegramRule={side:"either",currency:"",method:""};
const {trade}=labFixture({scene:"mixed-offer",maker:"seller",viewer:"buyer"});

test("lab offer alerts use the taker's side, ordered public terms and simulated expiry",()=>{
  const expected="New offer · Buy BTC\n100.00 EUR · Market price\nSEPA Instant, SEPA transfer, SWIFT international transfer\nFind offer 334772 in Arket.";
  assert.equal(telegramOffer(trade,[any,{...any,method:"swift"}],LAB_TIME),expected);
  assert.equal(telegramOffer(trade,[any],LAB_TIME+86400_000),undefined);
  assert.equal(telegramOffer({...trade,state:"paused"},[any],LAB_TIME),undefined);
  assert.equal(telegramOffer({...trade,details:"invalid"},[any],LAB_TIME),undefined);
});

test("lab filters match an inclusive intersection and preserve the full advertised range",()=>{
  const offer:Trade={...trade,id:"a1b2c3d4-sample",maximum_fiat_minor:"5000",
    listing_display:{minimumFiat:"1000",premiumBps:-125,methods:["wise","sepa"]}};
  const match:TelegramRule={side:"buy",currency:"EUR",method:"sepa",minBps:-125,maxBps:-125};
  const expected="New offer · Buy BTC\n10.00–50.00 EUR · Premium -1.25%\nWise, SEPA transfer\nFind offer sample in Arket.";
  assert.equal(telegramOffer(offer,[{...match,minMinor:"5000"}],LAB_TIME),expected);
  assert.equal(telegramOffer(offer,[{...any,side:"sell"},{...match,maxMinor:"1000"}],LAB_TIME),expected);
  const misses:Partial<TelegramRule>[]=[{minMinor:"5001"},{maxMinor:"999"},{maxBps:-126},{minBps:-124},
    {currency:"USD"},{method:"cash-deposit"},{side:"sell"},{minMinor:"01"},{minMinor:"2000",maxMinor:"1500"}];
  for(const miss of misses)assert.equal(telegramOffer(offer,[{...match,...miss}],LAB_TIME),undefined);
});

test("custom alerts match named options without including free-form text",()=>{
  const offer:Trade={...trade,listing_display:{methods:["wise","custom:Local Pay","usdc","custom:送金"]}};
  const message=telegramOffer(offer,[{...any,method:"custom"}],LAB_TIME);
  assert.match(message!,/\nWise, Custom, USDC\n/);
  assert.equal(telegramOffer(offer,[any],LAB_TIME),message);
  assert.equal(telegramOffer(offer,[{...any,method:"paypal"}],LAB_TIME),undefined);
  assert.equal(telegramOffer({...offer,listing_display:{methods:["custom"]}},[any],LAB_TIME),undefined);
});

test("fixed amounts keep currency precision and invalid listings stay silent",()=>{
  const offer:Trade={...trade,maker_role:"buyer",fiat_currency:"JPY",fiat_minor:"5000",
    maximum_fiat_minor:undefined,listing_display:{methods:["wise"],premiumBps:250}};
  assert.match(telegramOffer(offer,[{...any,side:"sell"}],LAB_TIME)!,/Sell BTC\n5000 JPY · Premium \+2\.50%/);
  for(const changes of [{fiat_currency:"XYZ"},{fiat_minor:"00"},{maximum_fiat_minor:"1000000001"},
    {listing_display:{methods:["wise","wise"]}},{listing_display:{methods:["unknown"]}},
    {listing_display:{methods:["wise"],premiumBps:-10000}}])
    assert.equal(telegramOffer({...offer,...changes},[any],LAB_TIME),undefined);
});
