import {labOfferPolicy} from "../dev/offer-policy";
import {escrowCoverage} from "./terms";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync,readdirSync} from "node:fs";
import {SingleKey} from "@arkade-os/sdk";
import {sha256} from "@noble/hashes/sha2.js";
import {
  fiat,expiredOffer,quotedOfferRange,currencies,currencyMinor,minorText,satsForFiat,fiatForSats,
  parsePremium,premiumLabel,exchangeRateLabel,type ExchangeRate,paymentMethods,paymentMethodAsset,currencyAsset,
  inactiveDraft,validPaymentMethods,
} from "./catalog";
import {freshRate,rateBytes,takeRateUsable,verifyRate} from "./rates";
import {selectedPayment} from "./payment-timing";
import {matchesPaymentFilter,paymentPolicyID} from "./payment-id";
import {walletErrorMessage} from "../wallet/command-admission";
import {hex} from "../protocol";
import {makerPenalty,selectTradeAmount,details,checkpointTrade,validateTradePolicy,verifyTradeConsent,matchProofBytes,tradeCommandPayload} from "./model";
import {reportPaymentFixture,signDirectFixture,stampPaymentReady,tradeCryptoFixture} from "../../test/trade-fixture";

test("fiat remains exact above Number.MAX_SAFE_INTEGER", () =>
  assert.equal(fiat("900719925474099301"), "$9,007,199,254,740,993.01"));
const rate=(currency="USD",value="100000"):ExchangeRate=>({currency,rate:value,as_of:new Date().toISOString(),source:"market",signature:""});
test("funding review reports local reasons without echoing untrusted offer fields",async()=>{
 const f=await tradeCryptoFixture("seller");
 try{
  const {data,trade}=f;
  const check=(work:()=>unknown,reason:string)=>assert.throws(work,error=>walletErrorMessage(error)===reason);
  check(()=>verifyTradeConsent(trade,{...data,reserve:0}),"The signed escrow reserve differs.");
  check(()=>verifyTradeConsent(trade,{...data,acceptedRate:undefined}),"The accepted exchange rate is missing.");
  check(()=>verifyTradeConsent(trade,{...data,paymentMethod:"untrusted"}),"Invalid signed payment options.");
  check(()=>selectedPayment({...data,paymentMethod:"untrusted"}),"The selected payment option is missing.");
  check(()=>selectTradeAmount(trade,"0"),"Choose a currency amount within this offer’s range.");
  check(()=>selectTradeAmount(trade,trade.fiat_minor,rate("EUR")),"The exchange-rate currency changed.");
  check(()=>selectTradeAmount(trade,trade.fiat_minor,rate("USD","1000000")),"At this rate, choose an amount worth 22,000–5,000,000 sats.");
  check(()=>selectTradeAmount(trade,trade.fiat_minor,rate("USD","untrusted")),"Invalid currency amount or exchange rate.");
  check(()=>satsForFiat("1",rate("USD","0")),"Invalid exchange rate.");
  check(()=>satsForFiat("1",rate(),NaN),"Choose a premium between -99.99% and 999%, with up to two decimal places.");
  assert.equal(walletErrorMessage(new Error("Invalid signed payment options.")),undefined);
 }finally{f.close();}
});
test("the full 80-currency catalog round-trips exact minor units",()=>{
 assert.equal(currencies.length,80);assert.equal(new Set(currencies.map(c=>c.code)).size,80);
 for(const c of currencies)assert.equal(currencyMinor(minorText("123456",c.code),c.code),"123456");
 assert.equal(currencyMinor("123.456","TND"),"123456");assert.equal(currencyMinor("0.00001234","BTC"),"1234");
 for(const [amount,currency] of [["1.1","JPY"],["1.001","USD"],["1e3","EUR"],["0","USD"],["1","ZZZ"]])assert.throws(()=>currencyMinor(amount,currency));
 assert.equal(fiat("123456","JPY"),"¥123,456");assert.equal(fiat("123456","TND"),"123.456");
});
test("reference conversion uses integer ceilings at every currency precision",()=>{
 assert.equal(satsForFiat("12346",rate()),"123460");
 assert.equal(satsForFiat("10000",rate("USD","80000")),"125000");
 assert.equal(satsForFiat("12346",rate("JPY","12345678.91")),"100003");
 assert.equal(satsForFiat("100000",rate("BTC","1")),"100000");
 assert.equal(fiatForSats("100000",rate("USD","76481.97")),"76.49");
 assert.throws(()=>satsForFiat("100",rate("USD","0")));
});
test("premium conversion matches the shared trade-policy vectors",()=>{
 const cases: {currency:string;rate:string;fiat:string;premium:number;sats?:string}[] = JSON.parse(
  readFileSync(new URL("../../../api/trade-policy-vectors.json",import.meta.url),"utf8"));
 for(const vector of cases){
  const convert=()=>satsForFiat(vector.fiat,rate(vector.currency,vector.rate),vector.premium);
  if(vector.sats===undefined)assert.throws(convert,JSON.stringify(vector));
  else assert.equal(convert(),vector.sats,JSON.stringify(vector));
 }
});
test("premium displays and validates exact basis-point input",()=>{
 assert.equal(parsePremium("+2.50"),250);assert.equal(parsePremium("-0.01"),-1);
 assert.equal(parsePremium("-99.99"),-9999);assert.equal(parsePremium("999"),99900);
 for(const value of ["","-","1e2","2.501","-100","999.01","Infinity"])assert.throws(()=>parsePremium(value));
 for(const value of [1.5,NaN,Infinity])assert.throws(()=>satsForFiat("10000",rate(),value));
 assert.equal(fiatForSats("100000",rate(),500),"105.00");
 assert.equal(premiumLabel(-250),"2.5% below market");assert.equal(premiumLabel(0),"Market price");
});
test("BTC prices round once for display after the premium, never for the quote",()=>{
 const usd=rate("USD","45463.62333333");
 assert.equal(exchangeRateLabel(usd),"1 BTC ≈ 45,464 USD");
 assert.equal(satsForFiat("1700",usd),"37393");
 assert.equal(exchangeRateLabel(rate("EUR","1200"),250),"1 BTC = 1,230 EUR");
 assert.equal(exchangeRateLabel(rate("USD","123.5"),-1),"1 BTC ≈ 123 USD");
 assert.equal(exchangeRateLabel(rate("JPY","999999999999999999.5")),"1 BTC ≈ 1,000,000,000,000,000,000 JPY");
 assert.equal(exchangeRateLabel(rate("USD","1"),-9999),"1 BTC < 1 USD");
});
test("both parties bind the premium and checkpoint recovery keeps it without repricing the maker bond",async()=>{
 for(const role of ["buyer","seller"] as const)for(const premiumBps of [500,-500]){
  const f=await tradeCryptoFixture(role);try{
   const fiat=String(10000+premiumBps),d=f.data;
   d.premiumBps=premiumBps;d.minimumFiat=fiat;f.trade.fiat_minor=fiat;f.trade.maximum_fiat_minor=fiat;
   await signDirectFixture(f);
   await reportPaymentFixture(f);
   const restored=checkpointTrade(f.trade);verifyTradeConsent(restored);
   assert.equal(details(restored).premiumBps,premiumBps);
   const selected=selectTradeAmount(restored,fiat,rate("USD","125000"));
   assert.equal(selected.principal_sats,"80000");assert.equal(selected.maker_bond_sats,"5000");assert.equal(selected.taker_bond_sats,"4000");
   assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify({...details(restored),premiumBps:0})}));
   // A valid signature accepting another premium cannot be substituted, even
   // if the stored amounts and the quoted base rate still agree.
   d.premiumBps=0;
   await signDirectFixture(f);
   for(const field of ["makerConsent","takerConsent"] as const){
    const changed={...details(restored),[field]:d[field]};
    assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify(changed)}),/signed settlement policy/);
   }
  }finally{f.close();}
 }
});
test("a coordinator-signed rate binds currency, source and age, without expiring retained consent",async()=>{
 const key=SingleKey.fromRandomBytes(),quote=rate(),authority=hex(await key.xOnlyPublicKey());
 quote.signature=hex(await key.signMessage(sha256(rateBytes(quote))));verifyRate(quote,authority,true);
 for(const changed of [{currency:"EUR"},{rate:"80000"},{signature:"00".repeat(64)}])assert.throws(()=>verifyRate({...quote,...changed},authority));
 const other={...quote,source:"provider" as ExchangeRate["source"]};
 assert.throws(()=>verifyRate(other,authority));
 other.signature=hex(await key.signMessage(sha256(rateBytes(other))));
 assert.throws(()=>verifyRate(other,authority));
 const old={...quote,as_of:"2020-01-01T00:00:00Z"};old.signature=hex(await key.signMessage(sha256(rateBytes(old))));
 assert.throws(()=>verifyRate(old,authority,true));verifyRate(old,authority);
 const observed=Date.parse(old.as_of);
 assert.ok(takeRateUsable(old,observed+14*60_000-1));
 assert.equal(takeRateUsable(old,observed+14*60_000),false);
 verifyRate(old,authority,true,observed+14*60_000);
 for(const age of [-120_000,15*60_000]){
  assert.ok(freshRate(old,observed+age));
  verifyRate(old,authority,true,observed+age);
 }
 for(const age of [-120_001,15*60_000+1]){
  assert.equal(freshRate(old,observed+age),false);
  assert.throws(()=>verifyRate(old,authority,true,observed+age));
 }
 assert.equal(takeRateUsable(old,observed-120_001),false);
 assert.equal(freshRate({...old,as_of:"invalid"},observed),false);
});
test("acceptance fixes currency-priced sats at the reviewed rate while retaining the original maker bond",async()=>{
 const f=await tradeCryptoFixture();try{
  const fresh=rate("USD","125000"),selected=selectTradeAmount(f.trade,"10000",fresh);
  assert.equal(selected.principal_sats,"80000");assert.equal(selected.fiat_minor,"10000");
  assert.equal(selected.maker_bond_sats,"5000");assert.equal(selected.taker_bond_sats,"4000");
  assert.equal(details(checkpointTrade(selected)).acceptedRate?.rate,"125000");
  assert.equal(f.trade.principal_sats,"100000");
  assert.throws(()=>selectTradeAmount(f.trade,"10000",rate("EUR","80000")));
  assert.throws(()=>selectTradeAmount(f.trade,"9999",fresh));
 }finally{f.close();}
});

test("acceptance refuses a repriced seller payout below dust before funding",async()=>{
 const f=await tradeCryptoFixture();try{
  const d={...details(f.trade),minimumFiat:"2200",rate:rate("USD","100000"),acceptedRate:undefined};
  const trade={...f.trade,maker_role:"seller" as const,fiat_minor:"2200",maximum_fiat_minor:"2200",
   principal_sats:"22000",minimum_sats:"22000",maximum_sats:"22000",maker_bond_sats:"1100",
   taker_bond_sats:"1100",maker_fee_sats:"110",taker_fee_sats:"220",details:JSON.stringify(d)};
  assert.throws(()=>selectTradeAmount(trade,"2200",rate("USD","13750")),/below 330/);
  assert.equal(selectTradeAmount({...trade,maker_role:"buyer"},"2200",rate("USD","13750")).principal_sats,"160000");
 }finally{f.close();}
});

test("gift cards keep their own terms and only the broad Amazon filter groups regions",()=>{
 const amazon=["","ae","au","ca","cn","de","es","fr","in","it","jp","mx","nl","pl","sa","se","sg","tr","uk","us"]
   .map(region=>region?"amazon-giftcard-"+region:"amazon-giftcard");
 const cards=[...amazon,"doordash-giftcard-us","ebay-giftcard","google-play-gift-code","ozon-giftcard"];
 assert.deepEqual(paymentMethods.filter(m=>m.asset==="gift").map(m=>m.id).sort(),cards.sort());
 for(const id of cards){
  assert.ok(validPaymentMethods([id]));
  assert.equal(paymentPolicyID(id),id);
  assert.equal(matchesPaymentFilter(id,"amazon-giftcard"),amazon.includes(id));
  assert.equal(matchesPaymentFilter(id,"amazon-giftcard-uk"),id==="amazon-giftcard-uk");
 }
 assert.ok(!matchesPaymentFilter("custom:Amazon Gift Card","amazon-giftcard"));
});

test("the catalog packages only local vector artwork for every currency and payment method",()=>{
 assert.equal(paymentMethods.length,90);
 assert.equal(new Set(paymentMethods.map(method=>method.id)).size,paymentMethods.length);
 for(const method of paymentMethods){
  assert.ok(method.class.trim(),"payment method class is required for stable styling");
 }
 const paths=new Set([...currencies.map(c=>currencyAsset(c.code)),...paymentMethods.map(paymentMethodAsset)]);
 for(const path of paths){
  assert.ok(path);
  assert.match(path,/^\/assets\/(?:currencies|payment-methods)\/[a-z0-9-]+\.svg$/);
  const svg=readFileSync(new URL(`../../public${path}`,import.meta.url),"utf8");
  assert.match(svg,/<svg\b[^>]*\bviewBox="[^"]+"/,path);
  assert.doesNotMatch(svg,/<(?:image|feImage|foreignObject|script|style|text|animate\w*|set)\b|\bon\w+\s*=|(?:href|src)\s*=\s*["'][^#]|url\((?!#)|data:|<!DOCTYPE/i,path);
 }
 for(const dir of ["currencies","payment-methods"]){
  const prefix=`/assets/${dir}/`;
  const files=readdirSync(new URL(`../../public${prefix}`,import.meta.url)).filter(file=>file!=="sources.json");
  assert.deepEqual(files.map(file=>prefix+file).sort(),[...paths].filter(path=>path?.startsWith(prefix)).sort());
 }
});

test("domestic transfer artwork reuses the currency picker flags",()=>{
 const flags=paymentMethods.filter(m=>typeof m.asset!=="string");
 const matches=new Map([["ach","USD"],["zengin","JPY"],["neft","INR"],["imps","INR"]]);
 assert.equal(flags.length,matches.size);
 for(const method of flags)assert.equal(paymentMethodAsset(method),currencyAsset(matches.get(method.id)!),method.id);
 assert.equal(currencyAsset("BTC"),"/assets/currencies/btc.svg");
 assert.equal(currencyAsset("XAU"),"/assets/currencies/xau.svg");
});

test("each dedicated payment icon has one source and a matching checksum",()=>{
 const assets=new URL("../../public/assets/payment-methods/",import.meta.url);
 type Source={asset:string;sha256:string;id:string;source:string};
 const {sources}=JSON.parse(readFileSync(new URL("sources.json",assets),"utf8")) as {sources:Source[]};
 // Gift cards and SEPA each share an icon. Flags live in the currency directory.
 const dedicated=paymentMethods.flatMap(m=>typeof m.asset==="string"?[m.asset+".svg"]:[]);
 assert.deepEqual(sources.map(s=>s.asset).sort(),[...new Set(dedicated)].sort());
 for(const record of sources){
  assert.equal(paymentMethods.find(method=>method.id===record.id)?.asset+".svg",record.asset);
  assert.equal(new URL(record.source).protocol,"https:");
  const bytes=readFileSync(new URL(record.asset,assets));
  assert.equal(hex(sha256(bytes)),record.sha256,record.asset);
 }
});

test("review accepts at most four distinct payment options",async()=>{
 const f=await tradeCryptoFixture();try{
  const terms=(paymentMethods:string[])=>({...f.data,paymentMethod:paymentMethods[0],
   paymentOptions:paymentMethods.map(method=>({method,class:"regular" as const,seconds:86400}))});
  const four=["ach","wise","revolut","paypal"];
  validateTradePolicy(f.trade,terms(four));
  validateTradePolicy(f.trade,terms(["cash"]));
  assert.throws(()=>validateTradePolicy(f.trade,terms(["unknown"])));
  assert.throws(()=>validateTradePolicy(f.trade,terms([...four,"cash-deposit"])));
  assert.throws(()=>validateTradePolicy(f.trade,terms(["ach","ach"])));
 }finally{f.close();}
});

test("multiple offered rails and public duration survive exact consent and checkpoint restore",async()=>{
 const f=await tradeCryptoFixture();try{
  const d=f.data;d.paymentOptions=[{method:"ach",class:"regular",seconds:86400},{method:"wise",class:"instant",seconds:21600,chatSeconds:14400}];d.publicDuration=21600;d.paymentMethod="wise";
  d.matchProof!.signature=hex(await f.arbiter.signMessage(sha256(matchProofBytes(f.trade.id,d))));
  await stampPaymentReady(f.arbiter,f.trade.id,d,d.paymentReadyAt!);
  await signDirectFixture(f);
  await reportPaymentFixture(f);
  const restored=checkpointTrade(f.trade);verifyTradeConsent(restored);
  const saved=details(restored);
  assert.equal(saved.paymentOptions[1].chatSeconds,14400);
  assert.equal(restored.trade_window,86400);
  assert.equal(saved.deadline!-saved.paymentReadyAt!,21600);
  assert.ok(!("paymentMethods" in saved));
  for(const chatSeconds of [undefined,3600,0,-1,604801]){
   const changed=details(restored);
   changed.paymentOptions[1].chatSeconds=chatSeconds;
   assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify(changed)}),/payment options/i);
  }
  const [ach,wise]=saved.paymentOptions;
  for(const changed of [{paymentOptions:[]},{paymentOptions:[null]},{paymentOptions:[wise]},{paymentOptions:[wise,ach]},
    {paymentOptions:[ach,wise,{...ach,method:"cash-deposit"}]},{paymentMethod:"cash-deposit"},{publicDuration:43200}])
    assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify({...saved,...changed})}));
 }finally{f.close();}
});
test("draft expiration never hides reserved funding, locks or a non-draft trade",async()=>{
 const row={state:"draft",details:JSON.stringify({draftExpiresAt:1000,locks:[],funding:{}})};
 assert.equal(inactiveDraft(row,1000000),true);assert.equal(inactiveDraft(row,999999),false);
 for(const d of [{locks:[{value:5000}]},{funding:{maker:{operation:"unresolved"}}}])assert.equal(inactiveDraft({...row,details:JSON.stringify({draftExpiresAt:1000,...d})},1000001),false);
 assert.equal(inactiveDraft({...row,state:"matched"},1000001),false);
 assert.equal(expiredOffer({state:"listed",details:JSON.stringify({publicUntil:1000})},1000000),true);
 for(const v of [[],["bank"],["ach","ach"],["ach","wise","revolut","paypal","cash-deposit"]])assert.equal(validPaymentMethods(v),false);
 assert.equal(validPaymentMethods(["ach","wise","zengin"]),true);
});

test("public timer uses enough eligible sats and rounds down to supported minutes",()=>{
 const now=1800000000000, window=14400;
 const coin=(value:number,seconds:number)=>({value,expiresAt:new Date(now+(window+seconds)*1000)});
 assert.equal(escrowCoverage([coin(3000,14400),{value:10000},coin(2000,10859)],5000,window,now,0,labOfferPolicy.offerLimits).longestListing,10800);
 assert.equal(escrowCoverage([coin(5000,10799)],5000,window,now,0,labOfferPolicy.offerLimits).longestListing,0);
 assert.equal(escrowCoverage([coin(5000,10800)],5000,window,now,0,labOfferPolicy.offerLimits).longestListing,10800);
 assert.equal(escrowCoverage([coin(5000,90000)],5000,window,now,0,labOfferPolicy.offerLimits).longestListing,86400);
 const early={id:"early",...coin(5000,600)},lateSmall={id:"late-small",...coin(3000,86400)},lateLarge={id:"late-large",...coin(5000,86400)};
 assert.deepEqual(escrowCoverage([early,lateSmall,lateLarge],5000,window,now,0,labOfferPolicy.offerLimits).coins.map(c=>c.id),["late-large"]);
 assert.deepEqual(escrowCoverage([early,lateSmall],5000,window,now,0,labOfferPolicy.offerLimits).coins.map(c=>c.id),["late-small","early"]);
 assert.deepEqual(escrowCoverage([lateSmall],5000,window,now,0,labOfferPolicy.offerLimits).coins,[]);
 assert.equal(escrowCoverage([early,lateSmall],5000,window,now,600,labOfferPolicy.offerLimits).coversWindow,true);
 assert.equal(escrowCoverage([early,lateSmall],5000,window,now+1,600,labOfferPolicy.offerLimits).coversWindow,false);
 assert.equal(escrowCoverage([lateSmall,{value:10000}],5000,window,now,600,labOfferPolicy.offerLimits).coversWindow,false);
});

test("a fixed $50 trade reprices without resizing the posted collateral",async()=>{
 const f=await tradeCryptoFixture("buyer");
 try{
   const listingRate=rate("USD","47380"),accepted=rate("USD","46949.82");
   const principal=satsForFiat("5000",listingRate);
   const posted=(BigInt(principal)+19n)/20n;
   const trade={...f.trade,fiat_minor:"5000",maximum_fiat_minor:"5000",minimum_sats:principal,maximum_sats:principal,principal_sats:principal,
     maker_bond_sats:String(posted),taker_bond_sats:String(posted),maker_fee_sats:String((BigInt(principal)+199n)/200n),taker_fee_sats:String((BigInt(principal)+99n)/100n),
     details:JSON.stringify({...details(f.trade),minimumFiat:"5000",rate:listingRate,acceptedRate:undefined,premiumBps:0})};
   const selected=selectTradeAmount(trade,"5000",accepted);
   assert.equal(selected.principal_sats,"106497");
   assert.equal(makerPenalty(selected),posted);
   assert.equal(makerPenalty({...selected,fiat_minor:"4999"}),posted-330n);
 }finally{f.close();}
});
test("market shows only the executable fiat interval at the quoted rate",()=>{
 assert.deepEqual(quotedOfferRange("1000","2500",rate(),0,"1250",false),{minimum:"2200",maximum:"2500"});
 assert.equal(quotedOfferRange("2199","2199",rate(),0,"1100",false),undefined);
 assert.deepEqual(quotedOfferRange("500000","500001",rate(),0,"250000",true),{minimum:"500000",maximum:"500000"});
});

test("public summaries and full offers expire at the same instant",()=>{
 const summary={publicUntil:120};
 for(const at of [119999,120000,120001]){
   assert.equal(expiredOffer({state:"listed"},at,summary),at>=120000);
   assert.equal(expiredOffer({state:"listed",details:JSON.stringify(summary)},at),at>=120000);
 }
});

test("Unicode custom methods survive both consents and restore with exact spelling",async()=>{
 const f=await tradeCryptoFixture();try{
  const methods=["custom:Banco São Paulo","custom:銀行 💶 & Co."];
  const d=f.data;
  d.paymentOptions=methods.map(method=>({method,class:"regular" as const,seconds:86400}));
  d.paymentMethod=methods[1];
  d.matchProof!.signature=hex(await f.arbiter.signMessage(sha256(matchProofBytes(f.trade.id,d))));
  await stampPaymentReady(f.arbiter,f.trade.id,d,d.paymentReadyAt!);
  await signDirectFixture(f);
  await reportPaymentFixture(f);
  const restored=checkpointTrade(f.trade);
  verifyTradeConsent(restored);
  const saved=details(restored);
  for(const consent of [saved.makerConsent,saved.takerConsent!]){
   assert.match(consent.command.payload,/^[ -~]+$/);
   assert.deepEqual(JSON.parse(consent.command.payload).paymentOptions,d.paymentOptions);
  }
  assert.equal(saved.paymentMethod,methods[1]);
  saved.paymentOptions[1].method=saved.paymentMethod="custom:Another bank";
  assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify(saved)}));
  const original={method:"ach",name:"literal \\u00e9"};
  assert.equal(tradeCommandPayload(original),JSON.stringify(original));
 }finally{f.close();}
});
