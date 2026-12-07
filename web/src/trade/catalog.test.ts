import {escrowCoverage} from "./terms";
import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {SingleKey} from "@arkade-os/sdk";
import {sha256} from "@noble/hashes/sha2.js";
import {quotedOfferRange,currencies,currencyMinor,minorText,satsForFiat,fiatForSats,parsePremium,premiumLabel,adjustedRate,type ExchangeRate} from "./catalog";
import {rateBytes,takeRateUsable,verifyRate} from "./rates";
import {hex,fiat} from "../protocol";
import {makerPenalty,selectTradeAmount,details,checkpointTrade,verifyTradeConsent,tradeCommandBytes,matchProofBytes,timingProofBytes,type TradeCommand} from "./model";
import {NETWORK,COORDINATOR,POLICY} from "../protocol";
import {signTrade} from "../wallet/keys";
import {tradeCryptoFixture} from "../../test/trade-fixture";

const rate=(currency="USD",value="100000"):ExchangeRate=>({currency,rate:value,as_of:new Date().toISOString(),source:"Yadio",signature:""});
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
 assert.equal(adjustedRate(rate("USD","123.456789"),-1),"123.4444433211");
 assert.equal(premiumLabel(-250),"2.5% below market");assert.equal(premiumLabel(0),"Market price");
});
test("both parties bind the premium and checkpoint recovery keeps it without repricing the maker bond",async()=>{
 for(const role of ["buyer","seller"] as const)for(const premiumBps of [500,-500]){
  const f=await tradeCryptoFixture(role);try{
   const fiat=String(10000+premiumBps),d=f.data;
   d.premiumBps=premiumBps;d.minimumFiat=fiat;f.trade.fiat_minor=fiat;f.trade.maximum_fiat_minor=fiat;
   for(const [person,action,keys] of [[d.maker,"draft",role==="buyer"?f.buyer:f.seller],[d.taker!,"match",role==="buyer"?f.seller:f.buyer]] as const){
    const command:TradeCommand={command_id:crypto.randomUUID(),actor:person.actor,trade_id:f.trade.id,expected_revision:"0",network:NETWORK,coordinator:COORDINATOR,action,
     payload:JSON.stringify({person,policy:POLICY,currency:"USD",paymentMethods:["ach"],paymentOptions:[{method:"ach",class:"regular",seconds:86400}],publicDuration:86400,paymentMethod:"ach",premiumBps,window:86400,principal:"100000",fiat,rate:d.rate,...(action==="draft"?{minimum:"100000",minimumFiat:fiat,generation:d.generation,makerRole:role}:{})})};
    const proof={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};
    if(action==="draft")d.makerConsent=proof;else d.takerConsent=proof;
   }
   f.trade.details=JSON.stringify(d);
   const restored=checkpointTrade(f.trade);verifyTradeConsent(restored);
   assert.equal(details(restored).premiumBps,premiumBps);
   const selected=selectTradeAmount(restored,fiat,rate("USD","125000"));
   assert.equal(selected.principal_sats,"80000");assert.equal(selected.maker_bond_sats,"5000");assert.equal(selected.taker_bond_sats,"4000");
   assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify({...details(restored),premiumBps:0})}));
   // A valid signature accepting another premium cannot be substituted, even
   // if the stored amounts and the quoted base rate still agree.
   for(const field of ["makerConsent","takerConsent"] as const){
    const c=d[field]!.command,command={...c,payload:JSON.stringify({...JSON.parse(c.payload),premiumBps:0})};
    const keys=c.actor===d.maker.actor?(role==="buyer"?f.buyer:f.seller):(role==="buyer"?f.seller:f.buyer);
    const changed={...d,[field]:{command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)}};
    assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify(changed)}));
   }
  }finally{f.close();}
 }
});
test("a coordinator-signed rate binds currency, source and age, without expiring retained consent",async()=>{
 const key=SingleKey.fromRandomBytes(),quote=rate(),authority=hex(await key.xOnlyPublicKey());
 quote.signature=hex(await key.signMessage(sha256(rateBytes(quote))));verifyRate(quote,authority,true);
 for(const changed of [{currency:"EUR"},{rate:"80000"},{source:"Other"},{signature:"00".repeat(64)}])assert.throws(()=>verifyRate({...quote,...changed},authority));
 const old={...quote,as_of:"2020-01-01T00:00:00Z"};old.signature=hex(await key.signMessage(sha256(rateBytes(old))));
 assert.throws(()=>verifyRate(old,authority,true));verifyRate(old,authority);
 const observed=Date.parse(old.as_of);
 assert.ok(takeRateUsable(old,observed+14*60_000-1));
 assert.equal(takeRateUsable(old,observed+14*60_000),false);
 verifyRate(old,authority,true,observed+14*60_000);
 assert.throws(()=>verifyRate(old,authority,true,Date.parse(old.as_of)+15*60_000+1));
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

test("signed trade consent cannot change currency, method or either retained rate",async()=>{
 const f=await tradeCryptoFixture();try{
  for(const [person,action,keys] of [[f.data.maker,"draft",f.buyer],[f.data.taker!,"match",f.seller]] as const){
   const command:TradeCommand={command_id:crypto.randomUUID(),actor:person.actor,trade_id:f.trade.id,expected_revision:"0",network:NETWORK,coordinator:COORDINATOR,action,
    payload:JSON.stringify({person,policy:POLICY,currency:"USD",paymentMethods:["ach"],paymentOptions:[{method:"ach",class:"regular",seconds:86400}],publicDuration:86400,paymentMethod:"ach",window:86400,principal:"100000",fiat:"10000",rate:f.data.rate,...(action==="draft"?{minimum:"100000",minimumFiat:"10000",generation:f.data.generation,makerRole:"buyer"}:{})})};
   const signed={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};
   if(action==="draft")f.data.makerConsent=signed;else f.data.takerConsent=signed;
  }
  f.trade.details=JSON.stringify(f.data);verifyTradeConsent(f.trade);
  const match=f.data.matchProof!;
  for(const [coordinator,network] of [[COORDINATOR,"mainnet"],["another-market",NETWORK]]){
    const bytes=new TextEncoder().encode(`arket.match.v4|${coordinator}|${network}|${POLICY}|${f.trade.id}|${f.data.generation}|${match.window}|${match.matchedAt}|ach|86400|367200||`);
    const signature=hex(await f.arbiter.signMessage(sha256(bytes)));
    assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchProof:{...match,signature}})}));
  }
  assert.ok(details(checkpointTrade(f.trade)).matchProof); // The authenticated stamp survives essential recovery.
  assert.throws(()=>verifyTradeConsent({...f.trade,fiat_currency:"EUR"}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,paymentMethods:["wise"],publicDuration:86400,paymentMethod:"wise"})}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,acceptedRate:{...f.data.acceptedRate,as_of:new Date().toISOString()}})}));
  // Arithmetic is not authentication: moving the readiness clock together
  // keeps deadline == readyAt + window, yet only the coordinator's signature
  // separates the true clock from the forged one.
  const moved={...f.data,paymentReadyAt:f.data.paymentReadyAt!+3600,deadline:f.data.deadline!+3600};
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify(moved)}));
  assert.throws(()=>verifyTradeConsent({...f.trade,details:JSON.stringify({...f.data,matchProof:undefined})}));
  assert.throws(()=>verifyTradeConsent({...f.trade,trade_window:undefined,details:JSON.stringify(f.data)}));
  assert.throws(()=>verifyTradeConsent({...f.trade,trade_window:43200,details:JSON.stringify(f.data)}));
  // Re-stamping by the very authority gates the check: the identical moved
  // fields verify once the coordinator signs them, proving the signature—
  // not the arithmetic—decides.
  const restamped={...f.data,paymentReadyAt:f.data.paymentReadyAt!+3600,deadline:f.data.deadline!+3600};
  const clock={method:f.data.paymentMethod,window:restamped.window!,readyAt:restamped.paymentReadyAt!,deadline:restamped.deadline!};
  restamped.timingProof={...clock,
    signature:hex(await f.arbiter.signMessage(sha256(timingProofBytes(f.trade.id,f.data.generation,clock))))};
  verifyTradeConsent({...f.trade,details:JSON.stringify(restamped)});
 }finally{f.close();}
});
test("every catalog payment method has a class and a real packaged asset",async()=>{
 const {paymentMethods,paymentMethodAsset}=await import("./catalog");
 const {existsSync}=await import("node:fs");
 const {fileURLToPath}=await import("node:url");
 assert.equal(paymentMethods.length,63);
 assert.equal(new Set(paymentMethods.map(method=>method.id)).size,63);
 for(const method of paymentMethods){
  assert.ok(method.class.trim(),"payment method class is required for stable styling");
  const file=fileURLToPath(new URL(`../../../web/public${paymentMethodAsset(method)}`,import.meta.url));
  assert.ok(existsSync(file),`${method.id} asset ${paymentMethodAsset(method)} is missing`);
 }
});

test("replacement payment artwork matches its recorded original source",async()=>{
 const {readFile}=await import("node:fs/promises"),{createHash}=await import("node:crypto");
 const {paymentMethods}=await import("./catalog");
 const assets=new URL("../../../web/public/assets/payment-methods/",import.meta.url);
 const {sources}=JSON.parse(await readFile(new URL("sources.json",assets),"utf8")) as {sources:{id:string;asset:string;source:string;sha256:string}[]};
 assert.equal(sources.length,13);
 for(const original of sources){
  assert.equal(paymentMethods.find(method=>method.id===original.id)?.asset,original.asset);
  assert.equal(new URL(original.source).protocol,"https:");
  const bytes=await readFile(new URL(original.asset,assets));
  assert.equal(createHash("sha256").update(bytes).digest("hex"),original.sha256);
  if(original.asset.endsWith(".svg"))assert.doesNotMatch(bytes.toString(),/<script|<foreignObject|\bon\w+\s*=|(?:href|src)\s*=\s*["']https?:/i);
 }
});

test("multiple offered rails and public duration survive exact consent and checkpoint restore",async()=>{
 const f=await tradeCryptoFixture();try{
  const d=f.data;d.paymentMethods=["ach","wise"];d.paymentOptions=[{method:"ach",class:"regular",seconds:86400},{method:"wise",class:"regular",seconds:86400}];d.publicDuration=21600;d.paymentMethod="wise";
  d.matchProof!.signature=hex(await f.arbiter.signMessage(sha256(matchProofBytes(f.trade.id,d))));
  const timing={...d.timingProof!,method:d.paymentMethod};
  timing.signature=hex(await f.arbiter.signMessage(sha256(timingProofBytes(f.trade.id,d.generation,timing))));
  d.timingProof=timing;
  for(const [person,action,keys] of [[d.maker,"draft",f.buyer],[d.taker!,"match",f.seller]] as const){
   const command:TradeCommand={command_id:crypto.randomUUID(),action,actor:person.actor,trade_id:f.trade.id,expected_revision:"0",network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({person,policy:POLICY,currency:"USD",paymentMethods:d.paymentMethods,paymentOptions:d.paymentOptions,publicDuration:d.publicDuration,paymentMethod:action==="draft"?"ach":"wise",window:86400,principal:"100000",fiat:"10000",rate:d.rate,...(action==="draft"?{minimum:"100000",minimumFiat:"10000",generation:d.generation,makerRole:"buyer"}:{})})};
   const proof={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};if(action==="draft")d.makerConsent=proof;else d.takerConsent=proof;
  }
  const restored=checkpointTrade({...f.trade,details:JSON.stringify(d)});verifyTradeConsent(restored);
  for(const changed of [{paymentMethods:["wise"]},{paymentMethods:["ach","wise","cash"]},{paymentMethod:"cash"},{publicDuration:43200}])assert.throws(()=>verifyTradeConsent({...restored,details:JSON.stringify({...details(restored),...changed})}));
 }finally{f.close();}
});
test("draft expiration never hides reserved funding, locks or a non-draft trade",async()=>{
 const {inactiveDraft,expiredOffer,validPaymentMethods}=await import("./catalog");
 const row={state:"draft",details:JSON.stringify({draftExpiresAt:1000,locks:[],funding:{}})};
 assert.equal(inactiveDraft(row,1000000),true);assert.equal(inactiveDraft(row,999999),false);
 for(const d of [{locks:[{value:5000}]},{funding:{maker:{operation:"unresolved"}}}])assert.equal(inactiveDraft({...row,details:JSON.stringify({draftExpiresAt:1000,...d})},1000001),false);
 assert.equal(inactiveDraft({...row,state:"matched"},1000001),false);
 assert.equal(expiredOffer({state:"listed",details:JSON.stringify({publicUntil:1000})},1000000),true);
 for(const v of [[],["bank"],["ach","ach"],["ach","wise","revolut","paypal","cash"]])assert.equal(validPaymentMethods(v),false);
 assert.equal(validPaymentMethods(["ach","wise","zengin"]),true);
});

test("public timer uses enough eligible sats and rounds down to supported minutes",()=>{
 const now=1800000000000, window=14400;
 const coin=(value:number,seconds:number)=>({value,expiresAt:new Date(now+(window+seconds)*1000)});
 assert.equal(escrowCoverage([coin(3000,14400),{value:10000},coin(2000,10859)],5000,window,now).longestListing,10800);
 assert.equal(escrowCoverage([coin(5000,10799)],5000,window,now).longestListing,0);
 assert.equal(escrowCoverage([coin(5000,10800)],5000,window,now).longestListing,10800);
 assert.equal(escrowCoverage([coin(5000,90000)],5000,window,now).longestListing,86400);
 const early={id:"early",...coin(5000,600)},lateSmall={id:"late-small",...coin(3000,86400)},lateLarge={id:"late-large",...coin(5000,86400)};
 assert.deepEqual(escrowCoverage([early,lateSmall,lateLarge],5000,window,now).coins.map(c=>c.id),["late-large"]);
 assert.deepEqual(escrowCoverage([early,lateSmall],5000,window,now).coins.map(c=>c.id),["late-small","early"]);
 assert.deepEqual(escrowCoverage([lateSmall],5000,window,now).coins,[]);
 assert.equal(escrowCoverage([early,lateSmall],5000,window,now,600).coversWindow,true);
 assert.equal(escrowCoverage([early,lateSmall],5000,window,now+1,600).coversWindow,false);
 assert.equal(escrowCoverage([lateSmall,{value:10000}],5000,window,now,600).coversWindow,false);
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
