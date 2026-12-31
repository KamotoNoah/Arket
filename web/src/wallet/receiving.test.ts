import "fake-indexeddb/auto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {
  createSwapClient,SwapRefusal,QuoteVerificationFailed,DiscoverySnapshotUnavailable,
} from "@arkade-os/swap";
import {ReceivingSession,lightningQuoteError} from "./lightning";
import {ArkAddress,SingleKey} from "@arkade-os/sdk";
import {claimPublicKeyOf} from "@arkade-os/lnurl-client/arkade";
import {createReceiverInvoice,quotedReceiveAmount,receiverLinks} from "./lnurl-receiver";
import mainnetSolver from "./mainnet-solver.json" with {type:"json"};
import {FinancialPending,type WalletState} from "./types";
import {fixtureSwap} from "../../test/swap-record";

test("only a whole net amount matching the Lightning invoice can show a receiving fee",()=>{
 const payment={unit:"msat",amount:"1000000"},receive={...payment,amount:"900000"};
 assert.equal(quotedReceiveAmount(1000,{payment,receive}),900);
 assert.equal(quotedReceiveAmount(1000,{receive:payment}),1000);
 assert.equal(quotedReceiveAmount(1000,{receive:{unit:"sat",amount:"900"}}),900);
 assert.equal(quotedReceiveAmount(1000),undefined);
 assert.equal(quotedReceiveAmount(1000,{payment:receive,receive}),undefined);
 assert.equal(quotedReceiveAmount(1000,{receive,expiresAt:"invalid"},100),undefined);
 assert.equal(quotedReceiveAmount(1000,{receive,expiresAt:new Date(99999).toISOString()},100),undefined);
 assert.equal(quotedReceiveAmount(1000,{receive,expiresAt:new Date(100000).toISOString()},100),900);
 assert.equal(quotedReceiveAmount(1000,{receive:{unit:"USD",amount:"900"}}),undefined);
 for(const amount of ["0","-1000","900001","1001000","9e5","900000.0"])
  assert.equal(quotedReceiveAmount(1000,{receive:{unit:"msat",amount}}),undefined);
});

test("a verified receiver is shared only for the same wallet, destinations and unlock",async t=>{
 const identity=SingleKey.fromRandomBytes(),claimPublicKey=await claimPublicKeyOf(identity);
 const operator=await SingleKey.fromRandomBytes().xOnlyPublicKey();
 const address=async()=>new ArkAddress(operator,await SingleKey.fromRandomBytes().xOnlyPublicKey(),"tark").encode();
 let ark=await address(),btc="btc-a",reads=0,now=Date.now();
 const wallet={identity,getAddress:async()=>ark,getBoardingAddress:async()=>btc};
 const lifetime=new AbortController(),links=receiverLinks(lifetime.signal);
 t.mock.method(Date,"now",()=>now);
 t.mock.method(globalThis,"fetch",async(input:string,init?:RequestInit)=>{
   const url=new URL(input);
   if(url.pathname!=="/lnurl/address")return new Response(null,{status:404});
   assert.equal(init?.method??"GET","GET");
   reads++;
   return Response.json([{domain:url.hostname,handle:"fixture",sessionLnurl:"fixture",status:"active",
     arkadeAddress:ark,boardingAddress:btc,claimPublicKey,nameless:true,lightningAddress:null}]);
 });
 const first=await links(wallet);
 const [warm,opened]=await Promise.all([first.warm(),first.get()]);
 assert.ok(warm);assert.equal(warm,opened);assert.equal(reads,1);
 now+=14*60_000;
 assert.equal(await (await links(wallet)).get(),opened);assert.equal(reads,1);
 now+=60_000;
 const next=await (await links(wallet)).get();assert.equal(reads,2);
 // A delayed failure for an older binding must not evict the current one.
 opened.invalidate();assert.equal(await (await links(wallet)).get(),next);
 await assert.rejects(createReceiverInvoice(next,1000,lifetime.signal));
 await (await links(wallet)).get();assert.equal(reads,3);
 ark=await address();await (await links(wallet)).get();assert.equal(reads,4);
 btc="btc-b";await (await links(wallet)).get();assert.equal(reads,5);
 await (await links({...wallet})).get();assert.equal(reads,6);
 lifetime.abort();await assert.rejects(links(wallet),{name:"AbortError"});
});

type Options=ConstructorParameters<typeof ReceivingSession>[0];
function fixture(record=fixtureSwap("lightning_receive","selected","settled")){
 let state:WalletState={status:"unlocked",connected:true};let publications=0,reads=0,opens=0;
 const connection={swaps:{getSwapRecordsPage:async()=>({items:[record]}),getSwapRecord:async()=>{reads++;return record;}}} as unknown as ReturnType<Options["connection"]>;
 const options:Options={keys:{} as Options["keys"],connection:()=>connection,connect:async()=>{opens++;},view:()=>state,publish:next=>{state=next;publications++;},busy:()=>false,
  refresh:async()=>assert.fail("inspection must not read balances"),activityChanged:()=>assert.fail("inspection must not invalidate history"),wakeOutbox:()=>assert.fail("inspection must not back up or start financial work")};
 const session=new ReceivingSession(options);
 return {session,options,connection,get state(){return state;},get publications(){return publications;},get reads(){return reads;},get opens(){return opens;}};
}
for(const kind of ["lightning_receive","lightning_send"] as const)
for(const recovery of [undefined,"backup","conflict"] as const)
test(`read-only ${kind} details preserve ${recovery??"local"} records and live selection`,async()=>{
 const record=fixtureSwap(kind,"selected",recovery?"pending":"settled",{recovery}),before=structuredClone(record),f=fixture(record);
 try{
  const view=await f.session.details("selected"),shown=kind==="lightning_receive"?view.lightning:view.lightningSend;
  assert.equal(shown?.id,"selected");assert.equal(shown.invoice,"saved-invoice");
  assert.equal(shown.phase,recovery?"paused":kind==="lightning_receive"?"ready":"paid");
  assert.equal(shown.recoveryIssue,recovery==="backup"?"attempt_missing":recovery==="conflict"?"record_changed":undefined);
  assert.equal(f.reads,1);assert.equal(f.publications,0);assert.equal(f.opens,0);
  assert.equal(f.state.lightning,undefined);assert.equal(f.state.lightningSend,undefined);assert.deepEqual(record,before);
 }finally{f.session.close();}
});
for(const replacement of [false,true])test(`held receipt ignores a ${replacement?"replacement":"closed"} session`,async()=>{
 const f=fixture();let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
 const read=f.connection!.swaps.getSwapRecord.bind(f.connection!.swaps);
 f.connection!.swaps.getSwapRecord=async id=>{await held;return read(id);};
 const pending=f.session.details("selected");
 if(replacement)f.options.connection=()=>undefined;else f.session.close();
 release();await assert.rejects(pending,/session changed/);assert.equal(f.publications,0);f.session.close();
});
test("closing the owner prevents connection or publication",async()=>{
 const f=fixture();f.session.close();await assert.rejects(f.session.receive({method:"receiveLightning",amount:"1000"},assert.fail),/session changed/);assert.equal(f.opens,0);assert.equal(f.publications,0);
});

test("an unfinished account restore gives Lightning a safe actionable prerequisite without starting the SDK client",async()=>{
 const f=fixture();f.options.publish({...f.state,marketRecoveryRequired:true});
 try{
  await assert.rejects(f.session.receive({method:"receiveLightning",amount:"2300"},assert.fail),error=>
   error instanceof FinancialPending&&/Retry account recovery/.test(error.message));
  assert.equal(f.opens,0);assert.equal(f.reads,0);assert.equal(f.session.pending,undefined);
 }finally{f.session.close();}
});
test("a held receipt read does not replace a newer live review",async()=>{
 const f=fixture(fixtureSwap("lightning_send","selected","settled"));let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
 f.connection!.swaps.getSwapRecord=async()=>{await held;return fixtureSwap("lightning_send","selected","settled");};
 const pending=f.session.details("selected");f.options.publish({...f.state,lightningSend:{id:"new",phase:"review",stage:"Review your Lightning payment"}});
 release();assert.equal((await pending).lightningSend?.id,"selected");assert.equal(f.state.lightningSend?.id,"new");f.session.close();
});
test("verified completion publishes before an independent held balance refresh",async()=>{
 const f=fixture();let entered!:()=>void,release!:()=>void;const waiting=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 f.options.activityChanged=()=>true;f.options.refresh=async()=>{entered();await held;};f.options.wakeOutbox=()=>{};
 try{
  await f.session["changed"]("selected");await waiting;
  assert.equal(f.state.lightning?.phase,"ready");assert.equal(f.state.lightning?.expectedAmount,900);
 }finally{release();f.session.close();}
});

for(const kind of ["lightning_receive","lightning_send"] as const)
for(const state of ["settled","refunded","failed"] as const)
test(`read-only ${kind} ${state} conflict remains visibly unresolved`,async()=>{
 const record=fixtureSwap(kind,"selected",state,{recovery:"conflict"}),f=fixture(record),before=structuredClone(record);
 try{
  const view=await f.session.details("selected"),shown=kind==="lightning_receive"?view.lightning:view.lightningSend;
  assert.equal(shown?.phase,"paused");assert.equal(shown?.recoveryIssue,"record_changed");
  assert.match(shown!.error!,/records (?:do not agree|conflict)/);assert.deepEqual(record,before);assert.equal(f.publications,0);
 }finally{f.session.close();}
});

test("SDK replay prefers an active send over an earlier completed receipt",async()=>{
 const f=fixture(fixtureSwap("lightning_send","active","pending"));
 f.options.activityChanged=()=>false;f.options.refresh=async()=>{};f.options.wakeOutbox=()=>{};f.session.backup=async()=>{};
 f.options.publish({...f.state,lightningSend:{id:"completed",phase:"paid",stage:"Complete"}});
 try{
  await f.session["changed"]("active");
  assert.equal(f.state.lightningSend?.id,"active");
 }finally{f.session.close();}
});

test("historical receipt callbacks cannot replace an explicitly selected receive invoice",async()=>{
 const f=fixture();f.options.activityChanged=()=>false;f.options.refresh=async()=>{};f.options.wakeOutbox=()=>{};f.session.backup=async()=>{};
 f.options.publish({...f.state,lightning:{phase:"creating",stage:"Creating your Lightning invoice"}});
 try{
  await f.session["changed"]("selected");
  assert.equal(f.state.lightning?.phase,"creating");
  f.options.publish({...f.state,lightning:{id:"new",phase:"ready",stage:"Complete"}});
  await f.session["changed"]("selected");
  assert.equal(f.state.lightning?.id,"new");
 }finally{f.session.close();}
});

test("the initial SDK acceptance row cannot return active funding to review; a real failure still pauses it",async()=>{
 const f=fixture(fixtureSwap("lightning_send","selected","pending"));
 f.options.activityChanged=()=>false;f.options.refresh=async()=>{};f.options.wakeOutbox=()=>{};f.session.backup=async()=>{};
 f.options.publish({...f.state,lightningSend:{id:"selected",phase:"funding",stage:"Sending your approved Lightning payment"}});
 try{
  await f.session["changed"]("selected");assert.equal(f.state.lightningSend?.phase,"funding");
  await f.session["changed"]("selected",undefined,"provider");assert.equal(f.state.lightningSend?.phase,"paused");
 }finally{f.session.close();}
});

test("creating a second receive invoice while registration is pending preserves the first request",async()=>{
 const f=fixture();
 f.options.publish({...f.state,lightningEnabled:true,lightning:{phase:"creating",stage:"Requesting invoice"}});
 try{
  await assert.rejects(f.session.receive({method:"receiveLightning",amount:"2000"},assert.fail),/already being created/);
  assert.equal(f.state.lightning?.stage,"Requesting invoice");
 }finally{f.session.close();}
});

test("failed quotation retains its invoice and a retry reviews fresh terms without acceptance",async()=>{
 const {fixtureInvoice}=await import("../../test/lightning-fixture");
 const bill=fixtureInvoice("31".repeat(32),30000),f=fixture();let quotes=0;
 const quote={id:"review",route:{take:{corridor:"lightning",instrument:{kind:"invoice",bolt11:bill}},give:{corridor:"arkade"}},give:{amount:30100n},take:{amount:30000n},expiresAt:Date.now()/1000+300,refundLocktime:Date.now()/1000+3600};
 f.options.publish({...f.state,lightningEnabled:true});
 f.session["client"]={quote:async({to}:{to:string})=>{assert.equal(to,bill);if(++quotes===1)throw new SwapRefusal("pricing_unavailable");return quote;},[Symbol.asyncDispose]:async()=>{}} as never;
 try{
  await f.session.send({method:"quoteLightning",invoice:bill});
  assert.equal(f.state.lightningSend?.phase,"paused");assert.equal(f.state.lightningSend?.invoice,bill);
  assert.match(f.state.lightningSend?.error??"",/cannot price/);assert.equal(f.state.lightningSend?.id,undefined);
  await f.session.send({method:"quoteLightning",invoice:bill});
  assert.equal(quotes,2);assert.equal(f.state.lightningSend?.phase,"review");assert.equal(f.state.lightningSend?.fundAmount,30100);
 }finally{f.session.close();}
});

test("expired and malformed invoices fail locally without contacting a solver",async()=>{
 const {fixtureInvoice}=await import("../../test/lightning-fixture"),f=fixture();
 f.options.publish({...f.state,lightningEnabled:true});
 f.session["client"]={quote:async()=>assert.fail("invalid invoice must not reach solver"),[Symbol.asyncDispose]:async()=>{}} as never;
 try{
  await f.session.send({method:"quoteLightning",invoice:fixtureInvoice("32".repeat(32),30000,Math.floor(Date.now()/1000)-700)});
  assert.match(f.state.lightningSend?.error??"",/expired/);
  await f.session.send({method:"quoteLightning",invoice:"invalid"});assert.match(f.state.lightningSend?.error??"",/network and whole-sat/);
 }finally{f.session.close();}
});

for(const attempts of [false,true])test(`an accepted ${attempts?"uncertain":"prepared"} payment cannot be replaced by quoting`,async()=>{
 const {fixtureInvoice}=await import("../../test/lightning-fixture"),bill=fixtureInvoice("33".repeat(32),30000),f=fixture(fixtureSwap("lightning_send","accepted","pending"));
 f.options.publish({...f.state,lightningEnabled:true,lightningSend:{id:"accepted",invoice:bill,phase:"paused",stage:"Saved payment",attemptStatus:attempts?"submitted":undefined}});
 if(attempts)f.connection!.swaps.getSwapRecord=async()=>undefined;
 f.session["client"]={quote:async()=>assert.fail("cannot replace accepted record"),[Symbol.asyncDispose]:async()=>{}} as never;
 try{await assert.rejects(f.session.send({method:"quoteLightning",invoice:bill}),/cannot replace an accepted/);assert.equal(f.state.lightningSend?.id,"accepted");}
 finally{f.session.close();}
});

for(const source of ["offline","signed","tampered"] as const)
test(`mainnet Lightning routes through the bundled solver within its limits (${source})`,async()=>{
 const {name,discovery_pubkey,transports}=mainnetSolver,network="bitcoin",now=Math.floor(Date.now()/1000);
 // A local pin is trusted configuration. A registry pointer requires the signed card to supply the market.
 const card=source==="tampered"?{...mainnetSolver,sig:"00".repeat(64)}:mainnetSolver;
 const client=createSwapClient({wallet:{getOperatorInfo:async()=>({network,signerPubkey:"02"+"12".repeat(32)})} as never,
  corridors:{onchain:{chain:null}},
  discovery:{network,localCards:source==="offline"?[{network,card}]:[],
   fetchImpl:async()=>source==="offline"?new Response(null,{status:503}):Response.json({
    version:0,network,generated_at:now,commit:"01".repeat(20),markets:[],solvers:[{name,discovery_pubkey,transports}]}),
   transportCards:source==="offline"?null:{fetch:async()=>[{pubkey:discovery_pubkey,createdAt:now,card}]}}});
 try{
  for(const amount of [334n,335n,100001n,400000n,400001n]){
   const choices=await client.candidates({take:"bolt11:bitcoin/slip44:0",amount,amountOn:"take"});
   const eligible=source!=="tampered"&&amount>=335n&&amount<=400000n;
   assert.deepEqual(choices.map(c=>[c.backend,c.card.discovery_pubkey]),eligible?[["rfq",discovery_pubkey]]:[],`${amount} sats`);
  }
  // The signature covers both markets. The wallet disables the on-chain swap route.
  await assert.rejects(client.quote({to:"bc1qzzdzp5c443vsetzatf2ra6hku322y7e5aq50rs",amount:20000n}),
   {name:"MissingCorridorDep",corridor:"onchain",dep:"chain source"});
 }finally{await client[Symbol.asyncDispose]();}
});

test("quote diagnostics preserve closed refusal facts without raw invoice/provider text",async()=>{
 const refused=lightningQuoteError(new SwapRefusal("unsupported_payload","sensitive",{errorCode:"invoice_cltv_too_large",actual:144,limit:100,unit:"blocks"}));
 assert.match(refused.error,/timelock/);assert.match(refused.detail!,/144.*100.*blocks/);assert.doesNotMatch(JSON.stringify(refused),/sensitive/);
 assert.doesNotMatch(JSON.stringify(lightningQuoteError(new SwapRefusal("secret invoice"))),/secret invoice/);
 assert.doesNotMatch(JSON.stringify(lightningQuoteError(new Error("secret invoice"))),/secret invoice/);
 assert.match(lightningQuoteError(new QuoteVerificationFailed("invoice","secret","secret")).error,/did not match/);
 assert.match(lightningQuoteError(new DiscoverySnapshotUnavailable("mutinynet","secret")).error,/discovery/);
});

test("the public SDK client carries a solver refusal through retry into exact 30000-sat review",async t=>{
 const {swapClientFixture}=await import("../../test/swap-client-fixture");
 const {fixtureInvoice}=await import("../../test/lightning-fixture");
 const sdk=await swapClientFixture(t),f=fixture(),bill=fixtureInvoice("56".repeat(32),30000);
 const original=sdk.solver.transport.requestQuote;let requests=0;
 t.mock.method(sdk.solver.transport,"requestQuote",async (payload:Parameters<typeof original>[0])=>{
  if(++requests===1)throw new SwapRefusal("unsupported_payload",undefined,{errorCode:"invoice_cltv_too_large",actual:288,limit:144,unit:"blocks"});
  return original(payload);
 });
 f.options.publish({...f.state,lightningEnabled:true});f.session["client"]=sdk.client;
 try{
  await f.session.send({method:"quoteLightning",invoice:bill});
  assert.match(f.state.lightningSend!.error!,/timelock/);assert.match(f.state.lightningSend!.diagnostic!,/288.*144/);
  await f.session.send({method:"quoteLightning",invoice:bill});
  assert.equal(f.state.lightningSend?.phase,"review");assert.equal(f.state.lightningSend?.invoice,bill);
  assert.equal(f.state.lightningSend?.amount,30000);assert.equal(f.state.lightningSend?.fundAmount,30100);
  assert.equal(requests,2);assert.equal(sdk.sdk.calls.submit.length,0);assert.equal(sdk.sdk.calls.finalize.length,0);
 }finally{f.session.close();}
});

test("the existing recovery outbox retries a lost first Lightning backup hint without a second SDK event",async()=>{
 const {deriveKeys,newPhrase}=await import("./keys"),{RecoveryOutbox}=await import("./recovery-outbox"),{localRecovery}=await import("./recovery-store");
 const keys=deriveKeys(newPhrase()),f=fixture();let reads=0,published=0;
 f.options.keys=keys;f.connection!.swaps.getSwapRecord=async()=>{if(++reads===1)throw new Error("transient local read");return fixtureSwap("lightning_receive","selected","settled");};
 const replicas={relays:["a","b"],replicate:async()=>{published++;return ["a","b"];}} as unknown as import("./recovery").RecoveryReplicas;
 const outbox=new RecoveryOutbox(keys.accountID,replicas,()=>{},()=>f.session.flushBackups());f.options.wakeOutbox=()=>outbox.wake();
 try{
  await f.session.backup("selected");assert.equal((await localRecovery(keys.accountID)).length,0);
  await outbox.flush();const [saved]=await localRecovery(keys.accountID);assert.ok(saved);assert.equal(saved.entity,"rfq:selected");assert.equal(saved.pending,0);
  assert.equal(reads,2);assert.equal(published,1);
 }finally{outbox.close();f.session.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});
test("failed local Lightning enqueue remains dirty and close prevents late backup writes",async()=>{
 const {deriveKeys,newPhrase}=await import("./keys"),{localRecovery}=await import("./recovery-store");
 const keys=deriveKeys(newPhrase()),f=fixture();f.options.keys=keys;f.options.wakeOutbox=()=>{};
 const open=indexedDB.open;let fail=true;
 indexedDB.open=function(...args:Parameters<IDBFactory["open"]>){if(fail&&String(args[0]).startsWith("arket.v3.mutinynet:arket-local-v1.recovery:"))throw new Error("storage unavailable");return open.apply(this,args);};
 try{
  await f.session.backup("selected");fail=false;await f.session.flushBackups();assert.equal((await localRecovery(keys.accountID)).length,1);
  let release!:()=>void,entered!:()=>void;const waiting=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
  f.connection!.swaps.getSwapRecord=async()=>{entered();await held;return fixtureSwap("lightning_receive","other","settled");};
  const backup=f.session.backup("other");await waiting;f.session.close();release();await backup;
  assert.equal((await localRecovery(keys.accountID)).length,1);
 }finally{indexedDB.open=open;f.session.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});

test("Lightning backup survives a connection replacement but never publishes the old read",async()=>{
 const {deriveKeys,newPhrase}=await import("./keys"),{localRecovery}=await import("./recovery-store"),{decodeRecovery}=await import("./recovery");
 const keys=deriveKeys(newPhrase()),f=fixture();f.options.keys=keys;f.options.wakeOutbox=()=>{};
 let release!:()=>void,entered!:()=>void;const waiting=new Promise<void>(resolve=>{entered=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 f.connection!.swaps.getSwapRecord=async()=>{entered();await held;return fixtureSwap("lightning_receive","selected","pending");};
 try{
  const work=f.session.backup("selected");await waiting;
  const replacement={swaps:{getSwapRecord:async()=>fixtureSwap("lightning_receive","selected","settled")}} as unknown as ReturnType<Options["connection"]>;
  f.options.connection=()=>replacement;release();await work;
  assert.equal((await localRecovery(keys.accountID)).length,0,"a stale connection cannot publish");
  await f.session.flushBackups();const [saved]=await localRecovery(keys.accountID);assert.ok(saved,"new connection retries the retained ID");
  assert.equal(decodeRecovery(keys.recovery,saved.event,saved.parts).payload.state,"settled");
 }finally{release();f.session.close();keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}
});
