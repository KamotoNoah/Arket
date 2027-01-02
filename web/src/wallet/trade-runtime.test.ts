import {serviceUnit} from "../../test/service-unit";
import {ServiceError,digest,savedServiceAttempt,type SavedServiceAttempt,type ServiceAccess,type ServiceResponse} from "../service";
import {test} from "node:test";
let serviceReply: typeof fetch = async()=>{throw new Error("Unexpected service call.");};
const fixtureChannel=serviceUnit((operation,options)=>serviceReply(operation,options));
const access=async()=>fixtureChannel;
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import {needsTradeDetails,pendingMakerPairing,pendingOfferChange,tradeCommands,tradeSession,type SavedCommand} from "./trade-runtime";
import {tradeFollowUp} from "./trade-follow-up";
import {pendingTakeFor} from "./pending-takes";
import {PairingObservationPending,RecoveryFailure,type TradeProgress} from "./types";
import {tradeProgressText} from "../trade/view";
import {deriveKeys,newPhrase,tradeIdentity,signTrade} from "./keys";
import {pendingCommands,all,read,writeCommand,writeMember} from "../trade/storage";
import {COORDINATOR,NETWORK,TradeValidationError,hex,type Trade} from "../protocol";
import {labOfferPolicy} from "../dev/offer-policy";
import {rateBytes} from "../trade/rates";
import {
  type SignedTradeCommand,
  type TradeCommand,
  type TradeMember,
  details,
  rulingDigest, rulingSelectionBytes,
  releaseApproval,
  tradeCommandBytes,
  tradeCommandSlot,
  payoutTemplate,
  bondPairingTrade,
  earlyReturnTrade,
  checkpointTrade,
} from "../trade/model";
import {currentEscrowRenewal,needsEscrowRenewal} from "../trade/lifecycle";
import {returnContributions} from "../trade/terms";
import {stampPaymentReady,paidTradeFixture,tradeCryptoFixture,disputeCryptoFixture,preparedPayoutFixture,withdrawalCryptoFixture,ruleFixture,approveFixtureRuling,renewalConsent,reportPaymentFixture,renewEscrowFixture,signDirectFixture} from "../../test/trade-fixture";
import {earlyCancelFixture} from "../../test/early-cancel-fixture";
import {arbiterCommand} from "./dispute";
import {walletNetwork} from "./ark";
import {localRecovery,recordedTimings} from "./recovery-store";
import {sellerPairingConsent,sellerPairingFixture} from "../../test/seller-pairing-fixture";
import {FinancialJournal,financialOperations,localFinancialReservations} from "./financial";
import {financialPSBT, psbtString, withholdCheckpoints} from "./psbt";
import {signDisputeRefresh,signPayout} from "./trade";
import {ed25519} from "@noble/curves/ed25519.js";
import {coordinatorRecovery,coordinatorRecoveryBytes,restoreCoordinatorHistory,type StoredCoordinatorRecovery} from "./coordinator-recovery";
import {decodeRecovery,recoveryBundle,recoveryDigest,recoveryHeads,type RecoveryBundle} from "./recovery";
import {sha256} from "@noble/hashes/sha2.js";
import {classifyCommandError,commandAdmission,walletErrorMessage} from "./command-admission";

function visibleValidation(message:string){
  return (error:unknown)=>{
    assert.ok(error instanceof TradeValidationError);
    const reply=classifyCommandError("trade",error,{status:"unlocked",connected:true});
    assert.equal(reply.error,message);
    assert.equal(reply.pending,undefined);
    return true;
  };
}

test("saved command and input guards explain why dispatch stopped",async()=>{
  const owner=tradeCommands(deriveKeys(newPhrase()),"01".repeat(32),{access});
  const trade={id:crypto.randomUUID(),revision:"1",maker_role:"seller"} as Trade;
  await assert.rejects(owner.saveCommand(trade,"pair_bond",{},"{}",trade.id),
    visibleValidation("The trade inputs are missing."));
  await assert.rejects(owner.saveCommand(trade,"publish",{},"{}",trade.id),
    visibleValidation("This trade's exact wallet terms must be saved before approval."));
  const refused={inputsRefused:true} as SavedCommand;
  await assert.rejects(owner.sendReceipt(refused),
    visibleValidation("These trade inputs were refused. Review the current trade before approving again."));
  await assert.rejects(owner.reconcileReservation(refused,trade),
    visibleValidation("The wallet cannot reconcile the trade inputs."));
});

test("offer review and lock validation reach the wallet without exposing coordinator data",async t=>{
  const f=await tradeCryptoFixture("seller");
  const prior={...walletNetwork};
  Object.assign(walletNetwork,{arbiter:f.data.arbiter,signer:"02"+f.data.operator,offerPolicy:undefined});
  const session=tradeSession({keys:f.buyer,connection:{wallet:{}},journal:{operations:new Map()},standing:{},
    progress(){},reservationsKnown:()=>true} as unknown as Parameters<typeof tradeSession>[0]);
  t.after(()=>{session.close();Object.assign(walletNetwork,prior);f.close();});
  const rate={...f.data.rate,as_of:new Date().toISOString()};
  rate.signature=hex(await f.arbiter.signMessage(sha256(rateBytes(rate))));
  const appearance="ab".repeat(32);
  const terms={role:"seller" as const,principal:"100000",minimum:"100000",fiat:"10000",minimumFiat:"10000",
    currency:"USD",paymentOptions:f.data.paymentOptions,publicDuration:86400,appearance,rate,reserve:f.data.reserve,fundingWindow:10800};
  await assert.rejects(session.start(terms),visibleValidation("Refresh the market settings before creating an offer."));
  walletNetwork.offerPolicy=labOfferPolicy;
  for(const [patch,message] of [
    [{fiat:"1000000001"},"The amount exceeds the current limit."],
    [{premiumBps:5500},"Enter a premium from −10% to 50%."],
    [{contractDescription:"x".repeat(1001)},"Enter a contract description of up to 1,000 characters."],
    [{fundingWindow:1},"Choose a supported maker funding window."],
    [{appearance:""},"Choose a valid fresh trade persona."],
  ] as const)await assert.rejects(session.start({...terms,...patch}),visibleValidation(message));

  const trade={...f.trade,state:"listed" as const,details:JSON.stringify({...f.data,
    contractDescription:"private instructions",makerConsent:{signature:"changed instructions"}})};
  const match={trade,action:"match" as const,appearance,rate};
  await assert.rejects(session.action(match),visibleValidation("Choose one of this offer’s payment methods."));
  await assert.rejects(session.action({...match,paymentMethod:"ach"}),
    visibleValidation("Read and accept the maker’s instructions before locking funds."));
  walletNetwork.signer="02"+"00".repeat(32);
  await assert.rejects(session.action(match),visibleValidation("Ark changed its signing key. Choose a new offer."));
});

test("only a confirmed revision refusal allows a sale approval on a newer listing revision",async t=>{
  const f=await withdrawalCryptoFixture(),{maker,trade}=f;
  t.after(()=>f.close());
  for(const [status,code] of [[409,"revision_changed"],[409,"sale_already_approved"],[503,"unavailable"]] as const){
    const slot=crypto.randomUUID();
    const channel=serviceUnit(async()=>Response.json({code},{status}));
    const owner=tradeCommands(maker,"01".repeat(32),{access:async()=>channel});
    const save=(revision:string)=>owner.saveCommand({...trade,revision},"activate_sale",{},"{}",slot);
    const saved=await save("7");
    await assert.rejects(owner.sendReceipt(saved,true),error=>error instanceof ServiceError&&error.code===code);
    assert.deepEqual((await save("7")).signed,saved.signed);
    const next=await save("8");
    if(code==="revision_changed"){
      assert.notEqual(next.signed.command.command_id,saved.signed.command.command_id);
      assert.equal(next.signed.command.expected_revision,"8");
    }else assert.deepEqual(next.signed,saved.signed);
  }
});

test("only an explicit conflict on a replacement allows a different input at the same revision",async t=>{
  const f=await withdrawalCryptoFixture(),{maker,trade}=f;
  t.after(()=>f.close());
  for(const [status,code,replacement] of [[409,"sale_input_reserved",true],[409,"sale_input_reserved",false],
    [409,"sale_already_approved",true],[409,"revision_changed",true],[503,"sale_input_reserved",true]] as const){
    const channel=serviceUnit(async()=>Response.json({code},{status}));
    const owner=tradeCommands(maker,"01".repeat(32),{access:async()=>channel});
    const slot=crypto.randomUUID();
    const save=(input:string)=>{
      const body={...(replacement&&{spentBy:"02".repeat(32)}),input};
      return owner.saveCommand(trade,"activate_sale",body,JSON.stringify(body),slot);
    };
    const saved=await save("a");
    await assert.rejects(owner.sendReceipt(saved,true),error=>error instanceof ServiceError&&error.code===code);
    assert.deepEqual((await save("a")).signed,saved.signed);
    const next=await save("b");
    assert.equal(next.signed.command.command_id!==saved.signed.command.command_id,
      replacement&&status===409&&code==="sale_input_reserved");
  }
});

test("draft expiry retires only a definitively refused funding reservation, never a publication",async()=>{
  const keys=deriveKeys(newPhrase());
  for(const [action,status] of [["funding",409],["funding",503],["publish",409]] as const){
    const id=crypto.randomUUID(),actor=tradeIdentity(keys,id).actor;
    const command:TradeCommand={trade_id:id,actor,action,expected_revision:"1",command_id:crypto.randomUUID(),
      network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({operation:"01".repeat(32)})};
    const signed={command,signature:signTrade(tradeCommandBytes(command),keys,id)};
    const saved:SavedCommand={id:tradeCommandSlot(command),signed,status:"pending"};
    const channel=serviceUnit(async()=>Response.json({code:"draft_expired",message:"private detail"},{status}));
    const owner=tradeCommands(keys,"01".repeat(32),{access:async()=>channel});
    await assert.rejects(owner.sendReceipt(saved,true),error=>{
      assert.match(walletErrorMessage(error)??"",status===503?/temporarily unavailable/:/draft has expired/);
      return true;
    });
    const row=await read<SavedCommand>("commands",saved.id);
    assert.ok(row);
    assert.deepEqual(row.signed,signed);
    assert.equal(row.status,action==="funding"&&status===409?"rejected":"pending");
    if(row.status==="pending")assert.ok(row.transport);
  }
});

for(const [action,status,code] of [
  ["publish",409,"publish_unobserved"],["publish",503,"unavailable"],["funding",503,"unavailable"],
] as const)test(`${action} checks for a receipt and retries the exact command after ${code}`,async t=>{
  const f=await withdrawalCryptoFixture(),{maker:keys,trade}=f;
  t.after(()=>f.close());
  const {locks,generation}=listedTerms(f),operation=locks[0].txid,actor=trade.maker;
  const journal=new FinancialJournal(keys.accountID,keys.recovery);
  const observation=t.mock.method(journal,"observe",async (id:string)=>id===operation);
  const payload={locks,generation,operation};
  const command:TradeCommand={trade_id:trade.id,actor,action,expected_revision:String(BigInt(trade.revision)-1n),command_id:crypto.randomUUID(),
    network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify(payload)};
  const signed={command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)};
  const saved:SavedCommand={id:tradeCommandSlot(command),signed,status:"pending"};
  if(action==="funding"){
    trade.state="draft";
    trade.details=JSON.stringify({...details(trade),locks:[],funding:{[actor]:{operation,locks}}});
  }
  const receipt={command_id:command.command_id,trade};
  const attempts:string[]=[];
  let lookups=0;
  const channel=serviceUnit(async(operation,options)=>{
    if(operation==="receipt"){
      lookups++;
      return lookups===1?Response.json({code:"unavailable"},{status:503}):Response.json({code:"not_found"},{status:404});
    }
    assert.equal(operation,"command");
    assert.deepEqual(JSON.parse(options.body as string),signed);
    return attempts.at(-1)===attempts[0]
      ?Response.json({code,message:"private observation error"},{status})
      :Response.json(receipt);
  });
  const send=channel.send.bind(channel);
  channel.send=async attempt=>{
    if(attempt.request.operation==="command")attempts.push(attempt.request.id);
    return send(attempt);
  };
  const owner=tradeCommands(keys,"01".repeat(32),{access:async()=>channel,journal});
  await assert.rejects(owner.sendReceipt(saved,true),error=>{
    assert.match(walletErrorMessage(error)??"",status===409?/verify your deposit on Ark/:/temporarily unavailable/);
    return true;
  });
  const retry=await read<SavedCommand>("commands",saved.id);
  assert.ok(retry);
  assert.deepEqual(retry.signed,signed);
  assert.equal(retry.status,"pending");
  assert.equal(retry.transport,undefined);
  await assert.rejects(owner.sendReceipt(retry),{status:503});
  assert.equal(attempts.length,1,"a failed receipt check must not trigger another command");
  assert.deepEqual(await owner.sendReceipt(retry),receipt);
  assert.equal(lookups,2);
  assert.equal(attempts.length,2);
  assert.notEqual(attempts[0],attempts[1]);
  assert.equal((await read<SavedCommand>("commands",saved.id))?.status,"done");
  assert.equal(observation.mock.callCount(),action==="publish"?1:0);
});

test("saved match renews transport only after an authenticated funding refusal",async t=>{
 const f=await earlyCancelFixture("buyer","buyer");
 t.after(()=>f.close());
 const keys=f.seller,{command,signature}=f.data.takerConsent!;
 const saved:SavedCommand={id:tradeCommandSlot(command),signed:{command,signature},status:"pending"};
 const receipt={command_id:command.command_id,trade:f.initial};
 const events:string[]=[],attempts:string[]=[];
 const persisted=async()=>(await all<SavedCommand>("commands")).find(row=>row.id===saved.id)!;
 const channel=serviceUnit(async(operation,options)=>{
  events.push(operation);
  if(operation==="receipt")return Response.json({}, {status:404});
  assert.equal(operation,"command");
  assert.deepEqual(JSON.parse(options.body as string),saved.signed);
  return attempts.length===1?Response.json({code:"take_unobserved",message:"Take not yet observed"},{status:409}):Response.json(receipt);
 });
 const send=channel.send.bind(channel);
 channel.send=async attempt=>{
  if(attempt.request.operation==="command"){
   const row=await persisted();
   assert.equal(row.status,"pending");
   assert.deepEqual(row.transport,savedServiceAttempt(attempt));
   attempts.push(attempt.request.id);
  }
  return send(attempt);
 };
 const owner=tradeCommands(keys,"01".repeat(32),{access:async()=>channel});
 await assert.rejects(owner.sendReceipt(saved,true),/Take not yet observed/);
 assert.deepEqual(events,["command"]);
 const pending=await persisted();
 assert.equal(pending.status,"pending");
 assert.equal(pending.transport,undefined);
 assert.deepEqual(await owner.sendReceipt(pending),receipt);
 assert.deepEqual(events,["command","receipt","command"]);
 assert.notEqual(attempts[0],attempts[1]);
});

test("foreground retry with the exact signed take rejects an invalid receipt and keeps the Take pending",async()=>{
 const keys=deriveKeys(newPhrase()),id=crypto.randomUUID(),actor=tradeIdentity(keys,id).actor;
 const command:TradeCommand={trade_id:id,actor,action:"match",expected_revision:"1",command_id:crypto.randomUUID(),
  network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({take:{},operation:"01".repeat(32)})};
 const signed={command,signature:"saved signature"};
 const saved:SavedCommand={id:command.command_id,signed,status:"pending"};
 const trade={id,revision:"3",taker:actor,details:JSON.stringify({directFunding:{fundingWindow:7200},takerConsent:signed})} as Trade;
 let decision:unknown={state:"prepared"};
 const calls:string[]=[];
 const channel=serviceUnit(async(operation,options)=>{
  calls.push(operation);
  assert.equal(operation,"take");
  assert.deepEqual(JSON.parse(options.body as string),{phase:"status",signed});
  return Response.json(decision);
 });
 channel.grant=async()=>{};
 const journal={operations:new Map(),saved:async()=>undefined};
 const session=tradeSession({keys,connection:{wallet:{}},journal,standing:{},progress:()=>{},access:async()=>channel} as unknown as Parameters<typeof tradeSession>[0]);
 try{
  await writeCommand(saved,()=>{});
  const status=async()=>(await all<SavedCommand>("commands")).find(row=>row.id===saved.id)?.status;
  assert.equal(await session.action({trade:trade,action:"match"}),trade);
  assert.equal(await status(),"pending");
  const differentConsent={...signed,signature:"another signature"};
  const differentTrade={...trade,details:JSON.stringify({...details(trade),takerConsent:differentConsent})};
  await assert.rejects(session.action({trade:differentTrade,action:"match"}),visibleValidation("Recover the exact take submission before continuing."));
  assert.equal(await status(),"pending");
  decision={state:"private coordinator detail"};
  await assert.rejects(session.action({trade,action:"match"}),
    visibleValidation("The coordinator returned an unknown decision for this offer. Check the trade before continuing."));
  decision={state:"matched"};
  await assert.rejects(session.action({trade,action:"match"}),
    visibleValidation("The coordinator hasn’t provided the receipt for this match. Check the trade before continuing."));
  decision={state:"matched",receipt:{command_id:"wrong",trade}};
  await assert.rejects(session.action({trade:trade,action:"match"}));
  assert.equal(await status(),"pending");
  assert.deepEqual(calls,["take","take","take","take","take"]);
 }finally{session.close();}
});

for(const payload of ["{","{}",...[{take:{}},{operation:"01".repeat(32)},{payout:{}},{locks:[]}]
 .map(fields=>JSON.stringify({directFunding:{fundingWindow:7200},...fields}))])
test(`an unreadable pending Match blocks both acceptance and sync for its own offer and actor: ${payload}`,async t=>{
 const keys=deriveKeys(newPhrase()),id=crypto.randomUUID(),{actor}=tradeIdentity(keys,id);
 const directFunding={fundingWindow:7200};
 const trade={id,revision:"2",state:"listed",details:JSON.stringify({directFunding,operator:walletNetwork.signer.slice(2)})} as Trade;
 const command:TradeCommand={trade_id:id,actor,action:"match",expected_revision:"1",command_id:crypto.randomUUID(),network:NETWORK,coordinator:COORDINATOR,payload};
 const pending:SavedCommand={id:tradeCommandSlot(command),signed:{command,signature:"original"},status:"pending"};
 await writeCommand(pending,()=>{});
 const operations=new Map(),calls:string[]=[];
 const session=tradeSession({keys,standing:{},progress(){},journal:{operations},
  connection:{wallet:{},fundTrade(){calls.push("fund");}},access:async()=>{calls.push("access");return fixtureChannel;},
 } as unknown as Parameters<typeof tradeSession>[0]);
 t.after(()=>{session.close();keys.lifecycles.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);});
 for(const action of ["match","sync"] as const)
  await assert.rejects(session.action({trade,action}),visibleValidation("Recover the exact take submission before continuing."));
 await assert.rejects(pendingTakeFor(id,actor,{operation:"01".repeat(32)}),visibleValidation("Recover the exact take submission before continuing."));
 assert.deepEqual(calls,[]);
 assert.equal(operations.size,0);
 assert.deepEqual((await all<SavedCommand>("commands")).filter(row=>row.signed.command.trade_id===id),[pending]);
});

test("funding rechecks pending Matches and only reuses its original operation",async()=>{
 const trade=crypto.randomUUID(),actor="11".repeat(32),operation="12".repeat(32);
 async function save(payload:string,revision:string){
  const command:TradeCommand={trade_id:trade,actor,action:"match",expected_revision:revision,command_id:crypto.randomUUID(),
   network:NETWORK,coordinator:COORDINATOR,payload};
  const row:SavedCommand={id:tradeCommandSlot(command),signed:{command,signature:"retained"},status:"pending"};
  await writeCommand(row,()=>{});
  return row;
 }
 await save(JSON.stringify({directFunding:{fundingWindow:7200}}),"1");
 assert.equal((await pendingTakeFor(trade,actor,"match")).take,undefined);
 const other=await save(JSON.stringify({take:{},operation:"13".repeat(32)}),"2");
 await assert.rejects(pendingTakeFor(trade,actor,{operation}),/Recover the exact take submission/);
 await save("{","3");
 const exact=await save(JSON.stringify({take:{},operation}),"4");
 assert.deepEqual((await pendingTakeFor(trade,actor,{operation})).take?.saved,exact);
 assert.deepEqual((await pendingTakeFor(trade,actor,"match")).take?.saved,other);
});

test("a saved review and unreadable Matches for other actors or offers leave a fresh review available",async t=>{
 const keys=deriveKeys(newPhrase()),id=crypto.randomUUID(),{actor}=tradeIdentity(keys,id);
 const directFunding={fundingWindow:7200};
 const trade={id,revision:"1",state:"listed",details:JSON.stringify({directFunding,operator:walletNetwork.signer.slice(2)})} as Trade;
 const command:TradeCommand={trade_id:id,actor,action:"match",expected_revision:"1",command_id:crypto.randomUUID(),
  network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({directFunding})};
 for(const row of [command,{...command,actor:"00".repeat(32),payload:"{"},{...command,trade_id:crypto.randomUUID(),payload:"{}"}])
  await writeCommand({id:tradeCommandSlot(row),signed:{command:row,signature:"original"},status:"pending"},()=>{});
 const session=tradeSession({keys,connection:{wallet:{}},journal:{operations:new Map()},standing:{},progress(){}} as unknown as Parameters<typeof tradeSession>[0]);
 t.after(()=>{session.close();keys.lifecycles.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);});
 await assert.rejects(session.action({trade,action:"match"}),visibleValidation("Choose a valid fresh trade persona."));
 await assert.rejects(session.action({trade,action:"match",appearance:"ab".repeat(32)}),
   visibleValidation("Review the current exchange rate before accepting."));
});

test("background and foreground resume the original Take through financial admission",async(t)=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const keys=deriveKeys(newPhrase());
 const admission=commandAdmission({withdrawal:()=>undefined,sdkBusy:()=>false,deferTrade:()=>{throw new Error("Unexpected sync.");}});
 let release!:()=>void,admitted!:()=>void,finished!:()=>void;
 let retried!:()=>void;const retry=new Promise<void>(resolve=>{retried=resolve;});
 const foreground=new Promise<void>(resolve=>{release=resolve;});
 const queued=new Promise<void>(resolve=>{admitted=resolve;});
 const checked=new Promise<void>(resolve=>{finished=resolve;});
 const earlier=admission.enqueue(()=>foreground);
 const channel=serviceUnit(async()=>Response.json({state:"prepared",otherWinner:false}));
 channel.grant=async()=>{};
 const reads:string[]=[];
 const session=tradeSession({
  keys,access:async()=>channel,connection:{wallet:{}},standing:{},progress:()=>{},
  journal:{operations:new Map(),async saved(operation:string){
   reads.push(operation);
   if(reads.length===4)retried();
   if(operation==="01".repeat(32))throw new Error("Unreadable submit phase.");
   finished();
  }},
  async enqueueTradeWork(work:()=>Promise<void>){
   const run=admission.enqueue(work);
   admitted();
   await run;
   return true;
  },
 } as unknown as Parameters<typeof tradeSession>[0]);
 try{
  for(const [index,payload] of ["{",JSON.stringify({take:{},operation:"01".repeat(32)}),JSON.stringify({take:{},operation:"02".repeat(32)})].entries()){
   const trade_id=`0000000${index}-0000-4000-8000-000000000001`;
   const {actor}=tradeIdentity(keys,trade_id);
   const command:TradeCommand={trade_id,actor,payload,action:"match",network:NETWORK,coordinator:COORDINATOR,expected_revision:"1",command_id:crypto.randomUUID()};
   await writeCommand({id:command.command_id,signed:{command,signature:""},status:"pending"},()=>{});
  }
  session.recoverTakes();
  await queued;
  assert.deepEqual(reads,[]);
  release();
  await checked;
  assert.deepEqual(reads,["01".repeat(32),"02".repeat(32)]);

  // A reloaded foreground retry has no fresh appearance or rate. It reaches
  // the same exact submit record and cannot construct a replacement Take.
  const trade={id:"00000002-0000-4000-8000-000000000001",revision:"1",
    details:JSON.stringify({directFunding:{fundingWindow:7200}})} as Trade;
  await assert.rejects(session.action({trade:trade,action:"match"}),/Recover the exact take submission/);
  assert.deepEqual(reads,["01".repeat(32),"02".repeat(32),"02".repeat(32)]);
  // A second discovery pass must respect the pending command's retry time.
  session.recoverTakes();
  t.mock.timers.tick(1999);assert.equal(reads.length,3);
  t.mock.timers.tick(1);await retry;assert.equal(reads[3],"01".repeat(32));
 }finally{release();await earlier;session.close();keys.lifecycles.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);}
});

test("a nested preparation recovers its original receipt after a definitive revision race and lost reply",async()=>{
 const f=await paidTradeFixture("seller"),prior=walletNetwork.arbiter;
 walletNetwork.arbiter=f.data.arbiter;await writeMember(f.sellerMember);
 const ids:string[]=[];
 const channel=serviceUnit(async(path,options)=>{
  assert.equal(path,"receipt","preparation cannot be dispatched independently");
  const signed=JSON.parse(options.body as string);
  ids.push(signed.command.command_id);
  if(ids.length===1)return Response.json({code:"revision_changed",message:"The independent peer return advanced the trade."},{status:409});
  if(ids.length===2)throw new Error("Accepted preparation reply lost");
  const signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))));
  const trade={...f.trade,revision:String(BigInt(signed.command.expected_revision)+1n)};
  return Response.json({command_id:signed.command.command_id,trade},{headers:{"Arket-Recovery-Receipt":signature}});
 });
 try{
  await signDirectFixture(f);
  const prepared=await preparedPayoutFixture(f,false),payload={generation:f.data.generation,operation:prepared.id,preparation:prepared.preparation};
  const owner=tradeCommands(f.seller,"01".repeat(32),{access:async()=>channel}),packed=JSON.stringify(payload);
  const save=(revision:string)=>owner.saveCommand({...f.trade,revision},"prepared",payload,packed,
   tradeCommandSlot({trade_id:f.trade.id,action:"prepared",expected_revision:revision,payload:packed}));
  channel.grant=async()=>{};
  const raced=await save(f.trade.revision);
  assert.equal(await owner.reconcilePending(raced,f.trade,"passive"),undefined);
  assert.equal((await read<SavedCommand>("commands",raced.id))?.status,"rejected");
  const accepted=await save(String(BigInt(f.trade.revision)+1n));
  await assert.rejects(owner.reconcilePending(accepted,f.trade,"sync"),/reply lost/);
  const pending=await read<SavedCommand>("commands",accepted.id);
  assert.equal(pending?.status,"pending");
  assert.equal(pending.transport,undefined);
  assert.notEqual(raced.signed.command.command_id,accepted.signed.command.command_id);
  assert.deepEqual(pending.signed,accepted.signed);
  assert.equal((await owner.reconcilePending(pending,f.trade,"passive"))?.revision,String(BigInt(f.trade.revision)+2n));
  assert.equal((await read<SavedCommand>("commands",accepted.id))?.receipt?.command_id,accepted.signed.command.command_id);
  assert.deepEqual(ids,[raced.signed.command.command_id,accepted.signed.command.command_id,accepted.signed.command.command_id]);
 }finally{walletNetwork.arbiter=prior;f.close();}
});

test("only a missing receipt at a newer revision of the same generation retires an unsent completion",async t=>{
 const f=await paidTradeFixture("seller");
 t.after(()=>f.close());
 await signDirectFixture(f);
 const {id:operation}=await preparedPayoutFixture(f);
 const trade={...f.trade,revision:"9"},latest={...trade,revision:"10"};
 const payload={generation:f.data.generation,operation},packed=JSON.stringify(payload);
 let response:Response,reads=0;
 const channel=serviceUnit(async path=>{assert.equal(path,"receipt");reads++;return response;});
 channel.grant=async()=>{};
 const owner=tradeCommands(f.seller,"01".repeat(32),{access:async()=>channel});
 const slot=tradeCommandSlot({trade_id:trade.id,action:"complete",expected_revision:trade.revision,payload:packed});
 const saved=await owner.saveCommand(trade,"complete",payload,packed,slot);
 const otherGeneration={...latest,details:JSON.stringify({...details(latest),generation:crypto.randomUUID()})};
 await owner.reconcilePending(saved,otherGeneration,"passive");
 assert.equal(reads,0);
 const receipt=(trade:Trade)=>Response.json({command_id:saved.signed.command.command_id,trade});
 response=receipt(otherGeneration);
 await assert.rejects(owner.reconcilePending(saved,latest,"sync"),/exact saved command/);
 const changed=financialPSBT(details(latest).released!.signedArkTx);
 changed.updateOutput(0,{amount:4999n},true);
 response=receipt({...latest,details:JSON.stringify({...details(latest),released:{signedArkTx:psbtString(changed)}})});
 await assert.rejects(owner.reconcilePending(saved,latest,"passive"),/exact authorized payout/);
 response=receipt(latest);
 await assert.rejects(owner.reconcilePending(saved,latest,"passive"),/Waiting to verify the saved payout outputs/);
 response=Response.json({code:"revision_changed"},{status:503});
 await assert.rejects(owner.reconcilePending(saved,latest,"sync"),{status:503});
 response=new Response(null,{status:404});
 await owner.reconcilePending(saved,trade,"passive");
 assert.deepEqual(await read("commands",slot),saved);
 response=new Response(null,{status:404});
 await owner.reconcilePending(saved,latest,"passive");
 assert.deepEqual(await read("commands",slot),{...saved,status:"rejected"});
});

test("a fallback completion still verifies the exact payout, signed terms and local outputs before acceptance",async t=>{
 const f=await paidTradeFixture("seller");
 t.after(()=>f.close());
 await signDirectFixture(f);
 const {id:operation}=await preparedPayoutFixture(f);
 const trade={...f.trade,state:"releasing" as const,revision:"11"},terminal={...f.trade,revision:"12"},latest={...terminal,revision:"13"};
 const payload={generation:f.data.generation,operation},packed=JSON.stringify(payload);
 const slot=tradeCommandSlot({trade_id:trade.id,action:"complete",expected_revision:trade.revision,payload:packed});
 const journal=new FinancialJournal(f.seller.accountID,f.seller.recovery);
 let observed=false;
 const observation=t.mock.method(journal,"observe",async(id:string)=>{assert.equal(id,operation);return observed;});
 const published:Trade[]=[];
 const terms=details(terminal);
 let localOnly=false;
 const channel=serviceUnit(async(path,options)=>{
  assert.ok(!localOnly,"A cached completion should not trigger another request.");
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  assert.deepEqual(signed,saved.signed);
  if(path==="receipt"&&!sent)return new Response(null,{status:404});
  assert.equal(path,sent?"receipt":"command");
  sent=true;
  return Response.json({command_id:signed.command.command_id,trade:reply});
 });
 channel.grant=async()=>{};
 const owner=tradeCommands(f.seller,"01".repeat(32),{access:async()=>channel,onReceipt:trade=>published.push(trade),journal});
 const saved=await owner.saveCommand(trade,"complete",payload,packed,slot);
 let sent=false,reply:Trade={...terminal,details:JSON.stringify({...terms,released:{...terms.released,signedArkTx:terms.released!.checkpointTxs[0]}})};
 await assert.rejects(owner.completeArk(trade,operation),/exact authorized payout/);
 assert.deepEqual(published,[]);
 const retry=await read<SavedCommand>("commands",slot);
 assert.ok(retry?.transport);
 assert.equal(retry.status,"pending");
 reply={...terminal,details:JSON.stringify({...terms,releaseConsent:{...terms.releaseConsent,signature:"00".repeat(64)}})};
 await assert.rejects(owner.reconcilePending(retry,latest,"passive"),/release authorization/);
 assert.equal(observation.mock.callCount(),0);
 reply=terminal;
 await assert.rejects(owner.reconcilePending(retry,latest,"sync"),/Waiting to verify the saved payout outputs/);
 assert.deepEqual(await read("commands",slot),retry);
 observed=true;
 assert.deepEqual(await owner.reconcilePending(retry,latest,"passive"),terminal);
 const retained=await read<SavedCommand>("commands",slot);
 assert.ok(retained?.status==="done"&&retained.receipt);
 // A foreground retry can now find the stored command without a lookup.
 // It needs the same local evidence, and must never announce another result.
 localOnly=true;
 observed=false;
 await assert.rejects(owner.completeArk(trade,operation),/Waiting to verify the saved payout outputs/);
 observed=true;
 assert.deepEqual(await owner.completeArk(trade,operation),terminal);
 assert.deepEqual(await read("commands",slot),retained);
 const changed={...retained,receipt:{...retained.receipt,command_id:crypto.randomUUID()}};
 await writeCommand(changed,()=>{});
 await assert.rejects(owner.completeArk(trade,operation),/exact saved command/);
 assert.deepEqual(await read("commands",slot),changed);
 assert.deepEqual(published,[]);
});

test("a peer's completed early return cannot strand an unsent local finalization",async t=>{
 const f=await earlyCancelFixture("buyer","buyer"),keys=f.buyer,network={...walletNetwork};
 t.after(()=>{Object.assign(walletNetwork,network);f.close();});
 Object.assign(walletNetwork,{arbiter:f.data.arbiter,signer:"02"+f.data.operator,feeAddress:f.data.feeAddress});
 const {DefaultContractHandler,identityDescriptor}=await import("@arkade-os/sdk");
 const operatorPubkey=await f.operator.xOnlyPublicKey();
 const member={...f.buyerMember,descriptor:await identityDescriptor(keys.bitcoin),params:DefaultContractHandler.serializeParams({
  pubKey:await keys.bitcoin.xOnlyPublicKey(),serverPubKey:operatorPubkey,csvTimelock:{type:"seconds",value:2048n}})};
 await writeMember(member);
 const wallet={...f.wallet,identity:keys.bitcoin,operatorPubkey,async signerForDescriptor(){return keys.bitcoin;},
  async advanceSigningDescriptorWatermark(){},async getContractManager(){return {async createContract(contract:unknown){return contract;}};}};
 const journal=new FinancialJournal(keys.accountID,keys.recovery),plan=earlyReturnTrade(f.cancelled,member.actor);
 const payout=await signPayout(f.wallet,keys,member,plan,details(plan).released!),operation=financialPSBT(payout.signedArkTx).id;
 await journal.preparePayment(withholdCheckpoints(payout),{destination:member.address,member,snapshot:checkpointTrade(plan),
  pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs});
 const checkpoints=await Promise.all(payout.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(financialPSBT(cp)))));
 const response={arkTxid:operation,finalArkTx:psbtString(await f.operator.sign(financialPSBT(payout.signedArkTx))),signedCheckpointTxs:checkpoints};
 await journal.prepare(operation,{protocol:"arket.market.v1",stage:"finalize",request:{arkTxid:operation,finalCheckpointTxs:checkpoints},response});

 // Completion was signed for the revision after our preparation. Neither
 // command reached the coordinator before the other wallet took its turn.
 const revision=String(BigInt(f.cancelled.revision)+1n),payload={generation:f.data.generation,operation},packed=JSON.stringify(payload);
 const slot=tradeCommandSlot({trade_id:f.trade.id,action:"complete",expected_revision:revision,payload:packed});
 const saved=await tradeCommands(keys,"01".repeat(32)).saveCommand({...f.cancelled,revision},"complete",payload,packed,slot);
 const peer=await f.approve(f.cancelled,"seller",f.proposal(f.cancelled,"seller"));
 const terms=details(peer),leg=terms.earlyCancellation!.returns[f.sellerMember.actor];
 leg.observed=financialPSBT(leg.payout.signedArkTx).id;
 const trade={...peer,revision:String(BigInt(peer.revision)+2n),details:JSON.stringify(terms)};
 const device=crypto.getRandomValues(new Uint8Array(32)),resumed:string[]=[];
 const observation=t.mock.method(journal,"observe",async()=>false);
 const channel=serviceUnit(async(op,options)=>{
  if(op==="receipt"){
   assert.deepEqual(JSON.parse(options.body as string),saved.signed);
   return Response.json({code:"not_found"},{status:404});
  }
  assert.equal(op,"writer");
  return Response.json({fence:"1",device:hex(ed25519.getPublicKey(device)),expires_at:new Date(Date.now()+120_000).toISOString(),active_operation:operation});
 });
 channel.grant=async()=>{};
 const session=tradeSession({keys,device,journal,access:async()=>channel,standing:{},capture(){},progress(){},reservationsKnown:()=>true,
  connection:{wallet,async resume(id:string){resumed.push(id);}}} as unknown as Parameters<typeof tradeSession>[0]);
 t.after(()=>session.close());
 await session.action({trade,action:"sync"});
 assert.equal((await read<SavedCommand>("commands",slot))?.status,"rejected");
 assert.equal(observation.mock.callCount(),0,"a missing receipt cannot require outputs from an unsent finalization");
 assert.deepEqual(resumed,[operation]);
});

for(const status of [409,503])test(`an interrupted offer renewal retains the original key until acceptance (${status})`,async()=>{
 const f=await tradeCryptoFixture("seller"),prior=walletNetwork.arbiter;
 try{
  walletNetwork.arbiter=f.data.arbiter;
  const member=f.sellerMember,generation=crypto.randomUUID();
  await writeMember(member);
  let sent=0;
  const service=serviceUnit(async(path,options)=>{
   if(path==="challenge")return Response.json({nonce:"02".repeat(32)});
   if(path==="authorize")return new Response(null,{status:204});
   assert.equal(path,"command");
   const {recovery}=JSON.parse(options.body as string);
   assert.equal(recovery.generation,generation);
   const bundle:RecoveryBundle=JSON.parse(recovery.payload);
   const saved=decodeRecovery(f.seller.recovery,bundle.event,bundle.parts);
   assert.deepEqual(saved.payload.member,{...member,generation});
   sent++;
   return Response.json({code:"trade_state",message:"Expired deposit changed"},{status});
  });
  const owner=tradeCommands(f.seller,"01".repeat(32),{access:async()=>service});
  const draft=(renewFrom:string)=>owner.post(f.trade,"draft",{generation,renewFrom});
  await assert.rejects(draft(crypto.randomUUID()),/offer changed/);
  await assert.rejects(draft(member.generation),/Expired deposit changed/);
  assert.equal(sent,1);
  assert.equal((await all<TradeMember>("members")).find(row=>row.id===member.id)?.generation,member.generation);
  const saved=(await all<SavedCommand>("commands")).filter(row=>row.signed.command.trade_id===member.id);
  assert.deepEqual(saved.map(row=>row.status),[status===409?"rejected":"pending"]);
 }finally{walletNetwork.arbiter=prior;f.close();}
});

for(const mode of ["free approval","buyer approval","changed amount","second conflict","lost reply","uncertain refusal"] as const)
test(`renewed release keeps the exact seller proposal across a concurrent approval: ${mode}`,async()=>{
 const f=await tradeCryptoFixture("seller"),prior=walletNetwork.arbiter;
 try{
  walletNetwork.arbiter=f.data.arbiter;await writeMember(f.sellerMember);
  const renewedRelease=await reportPaymentFixture(f);
  await renewEscrowFixture(f);
  const template=payoutTemplate(f.wallet,{...f.trade,details:JSON.stringify({...f.data,renewedRelease:true})});
  const payload={renewedRelease,payout:{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)}};
  const signer=mode==="buyer approval"?"buyer":"seller";
  const renewal=renewalConsent(f,signer,"renew_escrow",{generation:f.data.generation,locks:f.data.locks,
    refresh:await signDisputeRefresh(f[signer],f[`${signer}Member`],f.trade)});
  const next={...f.trade,revision:String(BigInt(f.trade.revision)+1n),event_seq:"82",
   details:JSON.stringify({...f.data,renewal,followUpAt:123})};
  if(mode==="changed amount")next.fiat_minor=String(BigInt(next.fiat_minor)+1n);
  const commands:TradeCommand[]=[];
  let reads=0;
  const service=serviceUnit(async(path,options)=>{
   if(path==="challenge")return Response.json({nonce:"02".repeat(32)});
   if(path==="authorize")return new Response(null,{status:204});
   if(path==="trade"){reads++;return Response.json(next);}
   assert.equal(path,"command");
   const signed=JSON.parse(options.body as string);commands.push(signed.command);
   if(mode==="lost reply")throw new TypeError("Unknown dispatch result");
   if(commands.length===1||mode==="second conflict")
    return Response.json({code:"revision_changed",message:"Concurrent renewal"},{status:mode==="uncertain refusal"?503:409});
   const signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))));
   return Response.json({command_id:signed.command.command_id,trade:{...next,state:"releasing"}},{headers:{"Arket-Recovery-Receipt":signature}});
  });
  const owner=tradeCommands(f.seller,"01".repeat(32),{access:async()=>service});
  const release=owner.post(f.trade,"release",payload);
  const accepted=mode==="free approval"||mode==="buyer approval";
  if(accepted)assert.equal((await release).state,"releasing");
  else await assert.rejects(release,/Concurrent renewal|Unknown dispatch result/);
  const uncertain=mode==="lost reply"||mode==="uncertain refusal";
  assert.equal(reads,uncertain?0:1);
  assert.equal(commands.length,accepted||mode==="second conflict"?2:1);
  if(commands.length===2){
   assert.equal(commands[0].payload,commands[1].payload);
   assert.notEqual(commands[0].command_id,commands[1].command_id);
   assert.equal(commands[1].expected_revision,next.revision);
  }
  const saved=(await all<SavedCommand>("commands")).find(s=>s.signed.command.command_id===commands[0].command_id)!;
  assert.equal(saved.status,uncertain?"pending":"rejected");
 }finally{walletNetwork.arbiter=prior;f.close();}
});

for(const saved of [false,true])
test(`funding deadline during the taker's command lookup ${saved?"preserves the signed cancellation":"stops a new penalty"}`,async t=>{
 const f=await earlyCancelFixture("seller","buyer"),prior=walletNetwork.arbiter;
 t.after(()=>{walletNetwork.arbiter=prior;f.close();});
 walletNetwork.arbiter=f.data.arbiter;
 await writeMember(f.buyerMember);
 const deadline=f.data.fundingDeadline!*1000;
 t.mock.timers.enable({apis:["Date"],now:deadline-1});
 const bodies:string[]=[];
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="receipt")return Response.json({code:"not_found"},{status:404});
  assert.equal(operation,"command");
  bodies.push(options.body as string);
  if(bodies.length===1)throw new TypeError("Cancellation reply lost");
  const signed=JSON.parse(bodies[1]),signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))));
  return Response.json({command_id:signed.command.command_id,trade:f.cancelled},{headers:{"Arket-Recovery-Receipt":signature}});
 });
 channel.grant=async()=>{};
 const payload={generation:f.data.generation,previousState:"matched",locks:f.data.locks,payout:f.unsigned};
 const submit=()=>tradeCommands(f.buyer,"01".repeat(32),{access:async()=>channel}).post(f.initial,"cancel_early",payload);
 if(saved)await assert.rejects(submit(),/Cancellation reply lost/);

 // Cross the deadline on the last asynchronous read before a new signature.
 const get=IDBObjectStore.prototype.get;
 t.mock.method(IDBObjectStore.prototype,"get",function(this:IDBObjectStore,...args:Parameters<typeof get>){
  const request=get.apply(this,args);
  if(this.name==="commands")request.addEventListener("success",()=>t.mock.timers.tick(1));
  return request;
 });
 if(saved){
  assert.deepEqual(await submit(),f.cancelled);
  assert.equal(bodies.length,2);
  assert.equal(bodies[1],bodies[0]);
 }else{
  await assert.rejects(submit(),/Review the updated return/);
  assert.deepEqual(bodies,[]);
 }
 assert.equal(Date.now(),deadline);
 const rows=(await all<SavedCommand>("commands")).filter(row=>row.signed.command.trade_id===f.initial.id);
 assert.deepEqual(rows.map(row=>row.status),saved?["done"]:[]);
});

for(const action of ["cancel_early","return_cancelled"] as const)
test(`early return retries a refusal with fresh transport, then reopens an accepted lost reply: ${action}`,async()=>{
 const f=await tradeCryptoFixture("seller"),member=f.buyerMember,prior=walletNetwork.arbiter;
 walletNetwork.arbiter=f.data.arbiter;await writeMember(member);
 let available=false,accepted=0,receipt:Response|undefined;
 const bodies:string[]=[],ids:string[]=[],refused=new Map<string,ServiceResponse>();
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="receipt")return receipt?.clone()??Response.json({code:"not_found"},{status:404});
  assert.equal(operation,"command");bodies.push(options.body as string);
  if(!available)return Response.json({code:"trade_state",message:"Input observation unavailable."},{status:409});
  const signed=JSON.parse(options.body as string),signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))));
  accepted++;receipt=Response.json({command_id:signed.command.command_id,trade:f.trade},{headers:{"Arket-Recovery-Receipt":signature}});
  throw new TypeError("Accepted early return reply lost");
 });
 const prepare=channel.prepare.bind(channel),send=channel.send.bind(channel);
 channel.prepare=(operation,payload)=>{const attempt=prepare(operation,payload);attempt.request.digest=digest(JSON.stringify(payload));return attempt;};
 channel.send=async attempt=>{
  if(attempt.request.operation!=="command")return send(attempt);
  const saved=(await all<{status:string;transport?:SavedServiceAttempt;signed:SignedTradeCommand}>("commands")).find(row=>row.signed.command.trade_id===f.trade.id)!;
  assert.equal(saved.status,"pending");assert.deepEqual(saved.transport,savedServiceAttempt(attempt));
  ids.push(attempt.request.id);if(refused.has(attempt.request.id))return refused.get(attempt.request.id)!;
  const response=await send(attempt);refused.set(attempt.request.id,response);return response;
 };
 const payload={generation:f.data.generation,previousState:"matched",locks:f.data.locks,payout:f.early};
 try{
  let commands=tradeCommands(f.buyer,"01".repeat(32),{access:async()=>channel});
  await assert.rejects(commands.post(f.trade,action,payload),/Input observation unavailable/);
  available=true;
  await assert.rejects(commands.post(f.trade,action,payload),/Accepted early return reply lost/);
  assert.notEqual(ids[0],ids[1]);assert.equal(new Set(bodies).size,1);assert.equal(accepted,1);
  commands=tradeCommands(f.buyer,"01".repeat(32),{access:async()=>channel});
  await commands.post(f.trade,action,payload);
  assert.equal(accepted,1);assert.equal(ids.length,2);
  const pending=[];for await(const row of pendingCommands({trade:f.trade.id,actor:member.actor}))pending.push(row);
  assert.equal(pending.length,0);
 }finally{walletNetwork.arbiter=prior;f.close();}
});

test("current escrow renewal matches ordered lock fields across serialization", async () => {
  const f = await disputeCryptoFixture();
  try {
    const d = details(f.trade);
    const locks = d.locks.map(({role, txid, vout, value, script}) => ({script, value, vout, txid, role}));
    const renewal = {
      ...d.dispute!,
      command: {...d.dispute!.command, action: "renew_escrow" as const, payload: JSON.stringify({locks})},
    };
    const quiet={...d,dispute:undefined,outcome:undefined,paymentReadyAt:1,readinessRenewal:d.dispute,readinessProof:{locks:d.locks,signature:"",refreshedAt:1,commitmentTxid:""}};
    const funded={...f.trade,state:"funded" as const};
    assert.equal(needsEscrowRenewal(funded,quiet),true);
    assert.equal(needsEscrowRenewal(funded,{...quiet,renewal}),false);
    assert.equal(needsEscrowRenewal(funded,{...quiet,readinessProof:undefined}),false);
    assert.equal(currentEscrowRenewal({...d, renewal}), true);
    assert.equal(currentEscrowRenewal({...d, renewal, locks: [...d.locks].reverse()}), false);
    const moved = d.locks.map((lock, index) => index === 0 ? {...lock, vout: lock.vout + 1} : lock);
    assert.equal(currentEscrowRenewal({...d, renewal, locks: moved}), false);
  } finally { f.close(); }
});

test("a delayed buyer approval reuses its signed renewal and the exact journal payout",async()=>{
 const f=await tradeCryptoFixture("buyer"),d=details(f.trade),prior=walletNetwork.arbiter;
 const trade={...f.trade,state:"matched" as const};
 walletNetwork.arbiter=d.arbiter;
 const sent:string[]=[];
 let receipt:Response|undefined,lookups=0;
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="receipt"){
   lookups++;
   return receipt?.clone()??Response.json({code:"receipt_pending"},{status:404});
  }
  assert.equal(operation,"command");
  sent.push(options.body as string);
  if(sent.length===1)throw new Error("Approval delayed.");
  const signed=JSON.parse(sent[1]) as SignedTradeCommand;
  const signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery!))));
  receipt=Response.json({command_id:signed.command.command_id,trade:{...trade,state:"funded",revision:String(BigInt(trade.revision)+1n)}},
    {headers:{"Arket-Recovery-Receipt":signature}});
  throw new Error("Reply lost.");
 });
 try{
  await writeMember(f.buyerMember);
  const open=()=>tradeCommands(f.buyer,"01".repeat(32),{access:async()=>channel});
  const payload={generation:d.generation,locks:d.locks,payout:f.early,refresh:await signDisputeRefresh(f.buyer,f.buyerMember,f.trade)};
  await assert.rejects(open().post(trade,"payout",payload),/Approval delayed/);
  for(const change of [{signedArkTx:"other"},{pendingProof:"other"},{checkpointTxs:[...f.early.checkpointTxs,"other"]}]){
   await assert.rejects(open().resumeBatchApproval(trade,"payout",{...f.early,...change}),/differs/);
  }
  assert.equal(sent.length,1);
  const retry=()=>open().resumeBatchApproval(trade,"payout",structuredClone(f.early));
  await assert.rejects(retry(),/Reply lost/);
  assert.equal(lookups,1);
  assert.equal(sent[1],sent[0]);
  assert.equal((await retry())?.state,"funded");
  assert.equal((await retry())?.state,"funded");
  assert.equal(lookups,2);
  assert.equal(sent.length,2);
 }finally{walletNetwork.arbiter=prior;f.close();}
});

for(const action of ["renew_escrow","withdraw","accept_ruling"] as const)
test(`${action} retries a refusal and recovers a lost approval receipt with the same command`,async()=>{
 const f=action==="withdraw"?await withdrawalCryptoFixture("buyer"):await disputeCryptoFixture();
 const [keys,member]="member" in f?[f.maker,f.member]:[f.buyer,f.buyerMember];
 const d=details(f.trade),prior=walletNetwork.arbiter;
 walletNetwork.arbiter=d.arbiter;
 await writeMember(member);
 const bodies:string[]=[],requests:string[]=[];
 let receipt:Response|undefined,lookups=0;
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="receipt"){
   lookups++;
   return receipt?.clone()??Response.json({code:"receipt_pending"},{status:404});
  }
  assert.equal(operation,"command");
  bodies.push(options.body as string);
  if(bodies.length===1)return Response.json({code:"trade_state",message:"Funding unavailable."},{status:409});
  const signed=JSON.parse(bodies.at(-1)!) as SignedTradeCommand;
  const headers=signed.recovery?{"Arket-Recovery-Receipt":hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))))}:undefined;
  receipt=Response.json({command_id:signed.command.command_id,trade:{...f.trade,revision:String(BigInt(f.trade.revision)+1n)}},{headers});
  throw new Error("Approval reply lost.");
 });
 const send=channel.send.bind(channel),cache=new Map<string,ServiceResponse>();
 channel.send=async attempt=>{
  if(attempt.request.operation!=="command")return send(attempt);
  const id=attempt.request.id;
  requests.push(id);
  const refused=cache.get(id);
  if(refused)return refused;
  const response=await send(attempt);
  cache.set(id,response);
  return response;
 };
 try{
  const payload=action==="accept_ruling"
   ?{generation:d.generation,ruling:d.ruling!.command.command_id,rulingDigest:rulingDigest(d.ruling!),executor:"buyer"}
   :{generation:d.generation,locks:d.locks,...(action==="renew_escrow"?{dispute:d.dispute!.command.command_id}:{}),refresh:await signDisputeRefresh(keys,member,f.trade)};
  const open=()=>tradeCommands(keys,"01".repeat(32),{access:async()=>channel});
  let owner=open();
  await assert.rejects(owner.post(f.trade,action,payload),/Funding unavailable/);
  const retry=()=>action==="accept_ruling"?owner.post(f.trade,action,payload):owner.resumeBatchApproval(f.trade,action);
  await assert.rejects(retry(),/Approval reply lost/);
  assert.equal(new Set(requests).size,2);
  assert.equal(new Set(bodies).size,1);
  owner=open();
  const before=lookups;
  assert.equal((await retry())?.revision,String(BigInt(f.trade.revision)+1n));
  assert.equal(lookups,before+1);
  assert.equal((await retry())?.revision,String(BigInt(f.trade.revision)+1n));
  assert.equal(lookups,before+1,"the retained receipt must cover a stale trade view");
  assert.equal(requests.length,2,"the reopened approval must recover its receipt without another dispatch");
 }finally{walletNetwork.arbiter=prior;f.close();}
});

test("an administrative authorization stops before signing when its captured session changes",async()=>{
 const keys=deriveKeys(newPhrase()),original=serviceReply,paths:string[]=[];
 let finish!:(response:Response)=>void,current=true;
 const guard=()=>{if(!current)throw new Error("Wallet session changed.");};
 serviceReply=async path=>{paths.push(String(path));return new Promise(resolve=>{finish=resolve;});};
 try{
  const commands=tradeCommands(keys,"01".repeat(32),{guard,access}),work=commands.grant(crypto.randomUUID());
  const rejected=assert.rejects(work,/Wallet session changed/);
  await new Promise(resolve=>setTimeout(resolve,0));current=false;finish(Response.json({nonce:"02".repeat(32)}));await rejected;
  assert.deepEqual(paths,["challenge"]);
 }finally{serviceReply=original;keys.lifecycles.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);}
});

test("offer controls follow the signed maker key even when recovery installed a different draft last",async()=>{
 const f=await tradeCryptoFixture("seller",undefined,undefined,undefined,false);
 try{
  await signDirectFixture(f);
  const {data:d,trade,sellerMember}=f;
  const restored={...sellerMember,generation:crypto.randomUUID()};
  await writeMember(restored);
  const offer={...trade,state:"listed" as const,taker:undefined};
  const original=JSON.parse(d.makerConsent.command.payload);
  const listing=(maker=d.maker)=>{
   const makerConsent=renewalConsent(f,"seller","draft",{...original,person:maker,renewFrom:restored.generation});
   return {...offer,details:JSON.stringify({...d,maker,makerConsent,taker:undefined,takerConsent:undefined,
     fundingDeadline:undefined,locks:d.locks.filter(lock=>lock.role==="maker_bond")})};
  };
  const current=listing();
  let calls=0;
  const service=serviceUnit(async(path,options)=>{
   calls++;
   if(path==="challenge")return Response.json({nonce:"02".repeat(32)});
   if(path==="authorize")return new Response(null,{status:204});
   assert.equal(path,"command");
   const {command}=JSON.parse(options.body as string);
   assert.deepEqual(JSON.parse(command.payload),{generation:d.generation});
   return Response.json({command_id:command.command_id,trade:{...current,state:"paused",revision:"6"}});
  });
  const commands=tradeCommands(f.seller,"01".repeat(32),{access:async()=>service});
  await assert.rejects(commands.availability(listing({...d.maker,key:d.taker!.key}),"pause"),/deposit key/);
  await assert.rejects(commands.availability(listing({...d.maker,address:d.taker!.address}),"pause"),/receiving key/);
  await assert.rejects(commands.availability(listing({...d.maker,address:d.taker!.address,payoutKey:d.taker!.payoutKey}),"pause"),/membership/);
  await assert.rejects(commands.availability({...current,details:JSON.stringify({...details(current),generation:crypto.randomUUID()})},"pause"),/signed participant/);
  assert.equal(calls,0);
  assert.equal((await commands.availability(current,"pause")).trade?.state,"paused");
 }finally{f.close();}
});

for(const mode of ["success","lost reply","conflict","session changed"] as const)
for(const maker of ["buyer","seller"] as const)
for(const action of ["pause","resume","discard"] as const)
test(`offer availability reuses its command without a wallet: ${maker}/${action}/${mode}`,async()=>{
 const f=await tradeCryptoFixture(maker),keys=f[maker],member=f[`${maker}Member`],original=serviceReply;
 const d={...f.data,taker:undefined,takerConsent:undefined,locks:action==="discard"?[]:f.data.locks.filter(lock=>lock.role==="maker_bond")};
 const trade={...f.trade,state:action==="discard"?"draft" as const:action==="pause"?"listed" as const:"paused" as const,taker:undefined,details:JSON.stringify(d)},bodies:string[]=[],paths:string[]=[];
 const changed={...trade,state:action==="discard"?"draft" as const:action==="pause"?"paused" as const:"listed" as const,details:JSON.stringify({...d,...(action==="discard"?{discardedAt:1}:{})}),revision:"6"};let current=true;
 await writeMember(member);
 serviceReply=async(path,options)=>{
  paths.push(String(path));
  if(path==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(path==="authorize")return new Response(null,{status:204});
  if(path==="trade")return Response.json({...trade,state:"matched",revision:"7",taker:"ab".repeat(32)});
  bodies.push(options!.body as string);
  if(mode==="lost reply"&&bodies.length===1)throw new TypeError("Lost result");
  if(mode==="session changed")current=false;
  if(mode==="conflict")return Response.json({code:"revision_changed",message:"Concurrent match"},{status:409});
  return Response.json({command_id:JSON.parse(bodies.at(-1)!).command.command_id,trade:changed});
 };
 const guard=()=>{if(!current)throw new Error("Wallet session changed.");};
 try{
  let commands=tradeCommands(keys,"01".repeat(32),{guard,access});
  if(mode==="lost reply"){
   await assert.rejects(commands.availability(trade,action));
   // A reopened owner must use its retained command even after a newer hint.
   commands=tradeCommands(keys,"01".repeat(32),{guard,access});
   const pending=await pendingOfferChange(trade.id,member.actor);
   assert.deepEqual(pending?.hint,{id:trade.id,action,revision:trade.revision});
   assert.equal(await pendingOfferChange(trade.id,"other actor"),undefined);
   assert.equal(await pendingOfferChange("other trade",member.actor),undefined);
   const blocked=await commands.availability(changed,action==="pause"?"resume":"pause");
   assert.deepEqual(blocked.pendingAvailability,[{id:trade.id,action,revision:trade.revision}]);
   assert.ok((await commands.availability(changed,action,changed.revision)).availabilityFailure);
   assert.equal(bodies.length,1);
   await commands.availability(changed,action,pending!.hint.revision);
   assert.equal(bodies[0],bodies[1]);
   assert.equal(await pendingOfferChange(trade.id,member.actor),undefined);
   // The result arrived while a second review was still open. No fresh command.
   assert.ok((await commands.availability(changed,action,pending!.hint.revision)).availabilityFailure);
   assert.equal(bodies.length,2);
  }else if(mode==="session changed")await assert.rejects(commands.availability(trade,action),/session changed/);
  else{
   const result=await commands.availability(trade,action);
   assert.equal(result.trade?.state,mode==="conflict"?"matched":changed.state);
   assert.equal(!!result.availabilityFailure,mode==="conflict");
   if(mode==="conflict"){
    const saved=(await all<SavedCommand>("commands")).find(value=>value.signed.command.command_id===JSON.parse(bodies[0]!).command.command_id);
    assert.equal(saved?.status,"rejected");
    assert.equal(saved?.transport,undefined);
    for await(const pending of pendingCommands({trade:trade.id,actor:member.actor}))assert.fail(`Refused command still pending: ${JSON.stringify(pending)}`);
   }
  }
  assert.ok(paths.every(path=>["challenge","authorize","command","receipt","trade"].includes(path)));
  assert.ok(bodies.every(body=>{const signed=JSON.parse(body);return !signed.recovery&&signed.command.action===action&&JSON.parse(signed.command.payload).generation===d.generation;}));
  assert.equal(paths.filter(path=>path==="trade").length,mode==="conflict"?1:0);
 }finally{serviceReply=original;f.close();}
});

for(const action of ["pause","resume","discard"] as const)
test(`a saved ${action} refusal recovered after reply loss stops blocking offer controls`,async t=>{
 const f=await tradeCryptoFixture("buyer");
 t.after(()=>f.close());
 await writeMember(f.buyerMember);
 const trade={...f.trade,taker:undefined,state:action==="resume"?"paused" as const:action==="discard"?"draft" as const:"listed" as const};
 const calls:string[]=[];
 const channel=serviceUnit(async(operation,options)=>{
  calls.push(operation);
  if(operation==="trade")return Response.json(trade);
  assert.equal(JSON.parse(options.body as string).command.action,action);
  if(operation==="command")throw new Error("Reply lost");
  assert.equal(operation,"receipt");
  return Response.json({code:"trade_state",message:"Offer changed."},{status:409});
 });
 channel.grant=async()=>{};
 const open=()=>tradeCommands(f.buyer,"01".repeat(32),{access:async()=>channel});
 await assert.rejects(open().availability(trade,action),/Reply lost/);
 const [pending]=(await all<SavedCommand>("commands")).filter(row=>row.signed.command.trade_id===trade.id);
 assert.ok(pending.transport);
 assert.ok((await open().availability(trade,action)).availabilityFailure);
 assert.deepEqual(calls,["command","receipt","trade"]);
 const saved=await read<SavedCommand>("commands",pending.id);
 assert.equal(saved?.status,"rejected");
 assert.equal(saved.transport,undefined);
 assert.deepEqual(saved.signed,pending.signed);
});

for(const winner of ["receipt","fresh attempt"] as const)
test(`a late refusal cannot overwrite a competing ${winner}`,async()=>{
 const keys=deriveKeys(newPhrase()),trade={id:crypto.randomUUID(),revision:"7"} as Trade;
 const payload={generation:crypto.randomUUID()};
 const slot=tradeCommandSlot({trade_id:trade.id,expected_revision:trade.revision,action:"pause",payload:JSON.stringify(payload)});
 let committed:SavedCommand|undefined;
 const channel=serviceUnit(async operation=>{
   if(operation==="command")throw new Error("Reply lost");
   assert.equal(operation,"receipt");
   const saved=await read<SavedCommand>("commands",slot);
   assert.ok(saved?.transport);
   committed=winner==="receipt"
     ?{...saved,status:"done",receipt:{command_id:saved.signed.command.command_id,trade}}
     :{...saved,transport:savedServiceAttempt(channel.prepare("command",saved.signed))};
   await writeCommand(committed,()=>{});
   return Response.json({code:"revision_changed",message:"Offer changed."},{status:409});
 });
 channel.grant=async()=>{};
 const pause=()=>tradeCommands(keys,"01".repeat(32),{access:async()=>channel}).post(trade,"pause",payload);
 await assert.rejects(pause(),/Reply lost/);
 await assert.rejects(pause(),/saved command changed/);
 assert.ok(committed);
 assert.deepEqual(await read("commands",slot),committed);
});

test("a session change before direct receipt transaction admission leaves its exact attempt pending",async()=>{
 const f=await tradeCryptoFixture("seller");
 const trade={...f.trade,state:"listed" as const,taker:undefined};
 const paused={...trade,state:"paused" as const,revision:"6"};
 const receipts: {command_id:string;trade:Trade}[]=[];
 let stopped=false,dispatches=0;
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="receipt")return Response.json(receipts[0]);
  assert.equal(operation,"command");
  dispatches++;
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  receipts.push({command_id:signed.command.command_id,trade:paused});
  return Response.json(receipts[0]);
 });
 try{
  await writeMember(f.sellerMember);
  const owner=tradeCommands(f.seller,"01".repeat(32),{guard:()=>{
   if(stopped)throw Error("Wallet session changed.");
  },access:async()=>channel,onReceipt:()=>queueMicrotask(()=>{stopped=true;})});
  await assert.rejects(owner.availability(trade,"pause"),/session changed/);
  const rows=await all<{status:string;signed:SignedTradeCommand;transport?:SavedServiceAttempt}>("commands");
  const saved=rows.find(row=>row.signed.command.command_id===receipts[0].command_id);
  assert.equal(saved?.status,"pending");
  assert.ok(saved.transport);
  const reopened=tradeCommands(f.seller,"01".repeat(32),{access:async()=>channel});
  assert.equal(digest(JSON.stringify((await reopened.availability(paused,"pause")).trade)),digest(JSON.stringify(paused)));
  assert.equal(dispatches,1);
 }finally{f.close();}
});

for(const mode of ["definitive refusal","lost result","unavailable","lost then receipt unavailable"] as const)
test(`resume retry preserves its command and scopes transport refresh: ${mode}`,async()=>{
 const f=await tradeCryptoFixture("seller"),member=f.sellerMember,keys=f.seller;
 const d={...f.data,taker:undefined,takerConsent:undefined,locks:f.data.locks.filter(lock=>lock.role==="maker_bond")};
 const trade={...f.trade,state:"paused" as const,taker:undefined,details:JSON.stringify(d)};
 await writeMember(member);
 let available=false,lookups=0;
 const bodies:string[]=[],ids:string[]=[],retained=new Map<string,Awaited<ReturnType<ReturnType<typeof serviceUnit>["send"]>>>();
 const channel=serviceUnit(async operation=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="trade")return Response.json(trade);
  if(operation==="receipt"){
   lookups++;
   if(!available&&mode==="lost then receipt unavailable")return Response.json({code:"unavailable"},{status:503});
   return Response.json({code:"not_found"},{status:404});
  }
  if(!available&&mode==="unavailable")return Response.json({code:"unavailable"},{status:503});
  if(!available&&mode.startsWith("lost"))throw new TypeError("Lost resume result");
  return available?Response.json({command_id:"fixture",trade:{...trade,state:"listed",revision:"6"}}):Response.json({code:"trade_state",message:"Exact funding is not currently available."},{status:409});
 });
 const send=channel.send.bind(channel);
 const prepare=channel.prepare.bind(channel);
 channel.prepare=(operation,payload)=>{const attempt=prepare(operation,payload);attempt.request.digest=digest(JSON.stringify(payload));return attempt;};
 channel.send=async attempt=>{
  if(attempt.request.operation==="command"){bodies.push(attempt.request.payload);ids.push(attempt.request.id);}
  let result=retained.get(attempt.request.id);
  if(!result){result=await send(attempt);retained.set(attempt.request.id,result);}
  return result;
 };
 try{
  const commands=tradeCommands(keys,"01".repeat(32),{access:async()=>channel});
  if(mode.startsWith("lost"))await assert.rejects(commands.availability(trade,"resume"),/Lost resume result/);
  else if(mode==="unavailable")await assert.rejects(commands.availability(trade,"resume"),{status:503});
  else{const refused=await commands.availability(trade,"resume");assert.equal(refused.trade?.state,"paused");assert.ok(refused.availabilityFailure);}
  if(mode==="lost then receipt unavailable")await assert.rejects(commands.availability(trade,"resume"),{status:503});
  const before=lookups;
  available=true;
  const resumed=await commands.availability(trade,"resume");assert.equal(resumed.trade?.state,"listed");
  assert.equal(bodies.length,2);assert.equal(bodies[0],bodies[1]);
  if(mode==="unavailable")assert.equal(lookups,before+1);
  if(mode.startsWith("lost"))assert.equal(ids[0],ids[1]);else assert.notEqual(ids[0],ids[1]);
 }finally{f.close();}
});

for(const maker of ["buyer","seller"] as const)
test(`refused resume survives committed retry interruption, reply loss and reopened owner: ${maker}`,async()=>{
 const f=await tradeCryptoFixture(maker),keys=f[maker],member=f[`${maker}Member`];
 const d={...f.data,taker:undefined,takerConsent:undefined,locks:f.data.locks.filter(lock=>lock.role==="maker_bond")};
 const trade={...f.trade,state:"paused" as const,taker:undefined,details:JSON.stringify(d)},listed={...trade,state:"listed" as const,revision:"6"};
 await writeMember(member);
 type Saved={id:string;status:string;signed:SignedTradeCommand;transport?:SavedServiceAttempt};
 const saved=async()=>(await all<Saved>("commands")).find(row=>row.signed.command.trade_id===trade.id)!;
 const pending=async()=>{const rows:Saved[]=[];for await(const row of pendingCommands<Saved>({trade:trade.id,actor:member.actor}))rows.push(row);return rows;};
 let available=false,interrupt=false,stopped=false,accepted=0;
 let receipt:{command_id:string;trade:Trade}|undefined;
 const bodies:string[]=[],attempts:string[]=[];
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="trade")return Response.json(receipt?listed:trade);
  if(operation==="receipt")return receipt?Response.json(receipt):Response.json({code:"not_found"},{status:404});
  assert.equal(operation,"command");
  const signed=JSON.parse(options.body as string);bodies.push(options.body as string);
  if(!available)return Response.json({code:"trade_state",message:"Bond observation unavailable."},{status:409});
  accepted++;receipt={command_id:signed.command.command_id,trade:listed};
  throw new TypeError("Accepted resume reply lost");
 });
 const prepare=channel.prepare.bind(channel),send=channel.send.bind(channel),sendSaved=channel.sendSaved.bind(channel);
 channel.prepare=(operation,payload)=>{
  const attempt=prepare(operation,payload);attempt.request.digest=digest(JSON.stringify(payload));
  return attempt;
 };
 channel.sendSaved=(operation,payload,saved,persist,guard)=>sendSaved(operation,payload,saved,async attempt=>{
  await persist(attempt);
  if(operation==="command"&&interrupt){interrupt=false;stopped=true;}
 },guard);
 channel.send=async attempt=>{
  if(attempt.request.operation==="command"){
   const rows=await pending();assert.equal(rows.length,1,"every disclosure is durably discoverable");
   assert.deepEqual(rows[0].transport,savedServiceAttempt(attempt));
   attempts.push(attempt.request.id);
  }
  return send(attempt);
 };
 try{
  let owner=tradeCommands(keys,"01".repeat(32),{guard:()=>{if(stopped)throw Error("Wallet session changed after commit.");},access:async()=>channel});
  assert.ok((await owner.availability(trade,"resume")).availabilityFailure);
  assert.equal((await saved()).status,"rejected");assert.equal((await pending()).length,0);
  available=true;interrupt=true;
  await assert.rejects(owner.availability(trade,"resume"),/session changed after commit/);
  const committed=await saved();assert.equal(committed.status,"pending");assert.equal((await pending()).length,1);
  assert.ok(committed.transport);assert.notEqual(committed.transport.request.id,attempts[0]);assert.equal(accepted,0);assert.equal(bodies.length,1);
  owner=tradeCommands(keys,"01".repeat(32),{access:async()=>channel});
  const savedResume={pendingAvailability:[{id:trade.id,action:"resume",revision:trade.revision}]};
  assert.deepEqual(await owner.availability(trade,"pause"),savedResume);
  await assert.rejects(owner.availability(trade,"resume"),/Accepted resume reply lost/);
  assert.equal(accepted,1);assert.equal((await saved()).status,"pending");assert.equal((await pending()).length,1);
  assert.equal(attempts[1],committed.transport.request.id);assert.deepEqual((await saved()).transport,committed.transport);assert.equal(bodies[0],bodies[1]);
  owner=tradeCommands(keys,"01".repeat(32),{access:async()=>channel});
  assert.deepEqual(await owner.availability(listed,"pause"),savedResume);
  const replay=await owner.availability(listed,"resume");assert.equal(digest(JSON.stringify(replay.trade)),digest(JSON.stringify(listed)));
  assert.equal(accepted,1);assert.equal(bodies.length,2);assert.equal((await pending()).length,0);assert.equal((await saved()).status,"done");
 }finally{f.close();}
});

for(const exit of [false,true])for(const mode of ["unchanged","late selection","selected","other executor","other route","changed ruling","changed generation","changed role","stale revision","second conflict","lost reply","uncertain refusal",...exit?["permission removed"]:[]])
test(`${exit?"Unilateral exit":"Ark"} ruling consent revision recovery retains exact authority: ${mode}`,async()=>{
 const f=await disputeCryptoFixture(),original=serviceReply,bodies:string[]=[],approvals:Trade[]=[];
 const previousAuthority=walletNetwork.arbiter;
 try{
  if(mode==="other executor")await ruleFixture(f,returnContributions("buyer"),"either","buyer");
  f.data.bitcoinRecoveryRuling=f.data.ruling!.command.command_id;
  delete f.data.rulingConsents;delete f.data.rulingSelection;delete f.data.executor;
  const trade={...f.trade,details:JSON.stringify(f.data)},first=details(trade);
  walletNetwork.arbiter=first.arbiter;await writeMember(f.buyerMember);
  const payload={generation:first.generation,ruling:first.ruling!.command.command_id,rulingDigest:rulingDigest(first.ruling!),executor:"buyer",...exit?{bitcoinSelection:true}:{}};
  const selected=["selected","other executor","other route"].includes(mode);
  const late=mode==="late selection";
  if(selected||late)await approveFixtureRuling(f,mode==="other executor"?"seller":"buyer",mode==="other route"||late?!exit:exit);
  if(mode==="changed ruling")f.data.ruling=await arbiterCommand(f.arbiter,trade,"ruling",JSON.parse(first.ruling!.command.payload));
  if(mode==="changed generation")f.data.generation=crypto.randomUUID();
  if(mode==="permission removed")delete f.data.bitcoinRecoveryRuling;
  const current={...trade,revision:mode==="stale revision"?trade.revision:String(BigInt(trade.revision)+1n),details:JSON.stringify(f.data)};
  if(mode==="changed role")current.maker_role="seller";
  let reads=0,reply=current;
  serviceReply=async(path,options)=>{
   if(path==="challenge")return Response.json({nonce:"02".repeat(32)});
   if(path==="authorize")return new Response(null,{status:204});
   if(path==="trade"){reads++;return Response.json(current);}
   assert.ok(path==="command"||path==="receipt");bodies.push(options!.body as string);
   if(mode==="lost reply"&&bodies.length===1)throw new TypeError("Fixture reply lost");
   if(!late&&mode!=="lost reply"&&(bodies.length===1||mode==="second conflict"))
    return Response.json({code:"revision_changed",message:"Fixture concurrent consent."},{status:mode==="uncertain refusal"?503:409});
   const signed=JSON.parse(bodies.at(-1)!);
   const signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))));
   if(!late){
    const consent={command:signed.command,signature:signed.signature};
    const selection={consentDigest:rulingDigest(consent),signature:""};
    const d={...first,executor:"buyer" as const,rulingConsents:{[f.buyerMember.actor]:consent},rulingSelection:selection};
    selection.signature=hex(await f.arbiter.signMessage(sha256(rulingSelectionBytes(current,d))));
    reply={...current,revision:String(BigInt(signed.command.expected_revision)+1n),details:JSON.stringify(d)};
   }
   return Response.json({command_id:signed.command.command_id,trade:reply},{headers:{"Arket-Recovery-Receipt":signature}});
  };
  const commands=tradeCommands(f.buyer,"01".repeat(32),{access,onReceipt:(trade,approval)=>{if(approval)approvals.push(trade);}});
  const approve=()=>commands.acceptRuling(trade,f.buyerMember.actor,exit?true:undefined);
  if(selected||late||mode==="unchanged")assert.deepEqual(await approve(),reply);
  else await assert.rejects(approve());
  const a=JSON.parse(bodies[0]);
  assert.equal(a.command.payload,JSON.stringify(payload));
  if(mode==="lost reply"){
   await approve();assert.equal(bodies.length,2);assert.equal(bodies[0],bodies[1]);
  }else if(mode==="unchanged"||mode==="second conflict"){
   assert.equal(bodies.length,2);const b=JSON.parse(bodies[1]);
   assert.equal(a.command.payload,b.command.payload);assert.notEqual(a.command.command_id,b.command.command_id);
   assert.equal(b.command.expected_revision,current.revision);
  }else assert.equal(bodies.length,1);
  assert.equal(reads,late||mode==="lost reply"||mode==="uncertain refusal"?0:1);
  assert.equal(approvals.length,mode==="unchanged"?1:0);
  const old=(await all<SavedCommand>("commands")).find(value=>value.signed.command.command_id===a.command.command_id)!;
  assert.equal(JSON.stringify(old.signed),bodies[0]);
  assert.equal(old.status,late||mode==="lost reply"?"done":mode==="uncertain refusal"?"pending":"rejected");
  if(selected)assert.equal(old.receipt,undefined);
 }finally{serviceReply=original;walletNetwork.arbiter=previousAuthority;f.close();}
});

for(const mode of ["current","revision","lost reply","changed trade","changed generation","changed outcome","missing transaction","altered bundle","second conflict","paired completion","queued pairing","unrelated pairing","changed paired completion","unobserved pairing"] as const)
test(`Ark completion uses exact command before refreshing: ${mode}`,async t=>{
 const original=serviceReply,bodies:string[]=[];
 const pairing=mode==="paired completion"||mode==="changed paired completion"||mode==="unobserved pairing"||mode==="queued pairing"||mode==="unrelated pairing";
 const paired=pairing?await sellerPairingFixture():undefined;
 const f=paired??await paidTradeFixture();
 if(!paired){await signDirectFixture(f);await preparedPayoutFixture(f,false);}
 const payout=paired?.released??details(f.trade).released!,operation=financialPSBT(payout.signedArkTx).id;
 const consent=paired?.pairingConsent;
 const trade={...f.trade,details:paired?JSON.stringify({...f.data,released:payout,outcome:"pairing",pairingConsent:consent}):f.trade.details};
 const keys=paired?f.buyer:f.seller,journal=new FinancialJournal(keys.accountID,keys.recovery);
 t.mock.method(journal,"observe",async(id:string)=>{assert.equal(id,operation);assert.ok(!paired);return true;});
 let current={...trade,revision:"6"},reads=0;
 if(mode==="changed trade")current={...current,id:crypto.randomUUID()};
 if(mode==="changed generation")current={...current,details:JSON.stringify({...details(current),generation:crypto.randomUUID()})};
 if(mode==="changed outcome")current={...current,details:JSON.stringify({...details(current),outcome:"refund"})};
 if(mode==="missing transaction")current={...current,details:JSON.stringify({...details(current),released:undefined})};
 if(mode==="altered bundle")current={...current,details:JSON.stringify({...details(current),released:{...payout,pendingProof:payout.pendingProof+"AA"}})};
 if(pairing){
  const output=financialPSBT(payout.signedArkTx).getOutput(0);
  const locks=f.data.locks.map(lock=>lock.role==="maker_bond"?{...lock,txid:operation,vout:0,value:Number(output.amount),script:hex(output.script!)}:lock);
  current={...current,details:JSON.stringify({...details(current),outcome:undefined,released:undefined,makerBondPaired:true,pairingConsent:mode==="changed paired completion"?{...consent,signature:"00".repeat(64)}:consent,locks})};
 }
 serviceReply=async(path,options)=>{
  if(path==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(path==="authorize")return new Response(null,{status:204});
  if(path==="trade"){reads++;return Response.json(current);}
  if(mode==="unobserved pairing"&&path==="receipt")return new Response(null,{status:404});
  bodies.push(options!.body as string);
  const {command}=JSON.parse(bodies.at(-1)!) as SignedTradeCommand;
  assert.equal(command.action,"complete");
  assert.deepEqual(JSON.parse(command.payload),{generation:f.data.generation,operation});
  if(mode==="lost reply"&&bodies.length===1)throw new TypeError("Fixture lost reply");
  if(mode==="unobserved pairing"&&bodies.length===1)
   return Response.json({code:"pairing_unobserved",message:"Fixture paired output is absent."},{status:409});
  if(mode!=="current"&&mode!=="lost reply"&&mode!=="unobserved pairing"&&(bodies.length===1||mode==="second conflict"))
   return Response.json({code:"revision_changed",message:"Fixture revision changed."},{status:409});
  return Response.json({command_id:command.command_id,trade:{...current,state:pairing?"matched":"completed",revision:String(BigInt(command.expected_revision)+1n)}});
 };
 try{
  if(mode==="lost reply")for(let i=0;i<101;i++)await writeCommand({id:`noise:${i}`,status:"pending",signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",trade_id:"another-trade",actor:"another-account",action:"chat"}}},()=>{});
  const commands=tradeCommands(keys,"01".repeat(32),{access,journal});
  if(mode==="queued pairing"||mode==="unrelated pairing"){
   current.revision=String(BigInt(trade.revision)+1n);
   const queued=mode==="queued pairing"?current:{...current,details:JSON.stringify({...details(current),generation:crypto.randomUUID()})};
   assert.deepEqual(await commands.completeArk(trade,operation,id=>{assert.equal(id,trade.id);return queued;}),current);
  }
  else if(mode==="current"||mode==="revision"||mode==="paired completion")await commands.completeArk(trade,operation);
  else if(mode==="unobserved pairing")await assert.rejects(commands.completeArk(trade,operation),PairingObservationPending);
  else await assert.rejects(commands.completeArk(trade,operation));
  if(mode==="lost reply"){
   await commands.completeArk({...trade,revision:"6"},operation);
   assert.equal(bodies[0],bodies[1]);
  }
  if(mode==="unobserved pairing"){
   const id=JSON.parse(bodies[0]).command.command_id;
   const saved=(await all<{status:string;signed:SignedTradeCommand;transport?:unknown}>("commands"))
    .find(value=>value.signed.command.command_id===id);
   assert.equal(saved?.status,"pending");
   assert.equal(saved?.transport,undefined);
   await commands.completeArk(trade,operation);
   assert.equal(bodies[0],bodies[1]);
  }
  assert.equal(reads,mode==="current"||mode==="lost reply"||mode==="unobserved pairing"||mode==="queued pairing"?0:1);
  assert.equal(bodies.length,["current","changed trade","changed generation","changed outcome","missing transaction","altered bundle","paired completion","queued pairing","unrelated pairing","changed paired completion"].includes(mode)?1:2);
  const pending=[];for await(const value of pendingCommands<{signed:SignedTradeCommand}>({trade:trade.id,actor:tradeIdentity(keys,trade.id).actor}))pending.push(value);
  assert.equal(pending.filter(x=>x.signed.command.trade_id===trade.id).length,0);
 }finally{serviceReply=original;f.close();}
});

test("a standalone taker retry can clear a conflicted seller pairing at the deadline without a payout",async t=>{
 const f=await sellerPairingFixture();
 t.after(()=>f.close());
 const trade={...f.trade,revision:"6",details:JSON.stringify({...f.data,outcome:"pairing",pairingConsent:f.pairingConsent,released:f.released})};
 const cleared={...f.trade,revision:"7"};
 const calls:string[]=[];
 let original:SignedTradeCommand|undefined;
 const channel=serviceUnit(async(path,options)=>{
  calls.push(path);
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  if(!original){
   original=signed;
   return Response.json({code:"pairing_unobserved"},{status:409});
  }
  assert.deepEqual(signed,original);
  if(path==="receipt")return new Response(null,{status:404});
  return Response.json({command_id:signed.command.command_id,trade:cleared});
 });
 channel.grant=async()=>{};
 const owner=tradeCommands(f.buyer,"01".repeat(32),{access:async()=>channel});
 await assert.rejects(owner.completeArk(trade,f.operation),PairingObservationPending);
 const slot=tradeCommandSlot(original!.command);
 const pending=await read<SavedCommand>("commands",slot);
 assert.equal(pending?.status,"pending");
 assert.equal(pending.transport,undefined);
 await owner.reconcilePending(pending,trade,"passive");
 assert.deepEqual(calls,["command","receipt"]);
 t.mock.timers.enable({apis:["Date"],now:f.data.fundingDeadline!*1000});
 assert.deepEqual(await owner.completeArk(trade,f.operation),cleared);
 assert.deepEqual(calls,["command","receipt","receipt","command"]);
 assert.equal((await read<SavedCommand>("commands",slot))?.status,"done");
});

test("an admitted chat saves locally before any network authorization",async()=>{
 const keys=deriveKeys(newPhrase()),trade={id:crypto.randomUUID(),revision:"4"} as Trade;
 try{
  const commands=tradeCommands(keys,"01".repeat(32),{access:async()=>{throw new Error("Offline");}});
  const saved=await commands.saveChat(trade,{cipher:"fixture",commitment:"fixture"});
  assert.equal(saved.status,"pending");
  assert.equal(saved.transport,undefined);
  assert.deepEqual(await read("commands",saved.id),saved);
 }finally{keys.lifecycles.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);}
});

for(const code of ["chat_full","chat_closed","lost reply"] as const)test(`chat admission retains exact lost replies but retires proven rejection: ${code}`,async()=>{
 const keys=deriveKeys(newPhrase()),original=serviceReply,trade={id:crypto.randomUUID(),revision:"4"} as Trade;
 serviceReply=async path=>{
  if(path==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(path==="authorize")return new Response(null,{status:204});
  if(code==="lost reply")throw new TypeError("Fixture lost reply");
  return Response.json({code,message:"Fixture rejection"},{status:409});
 };
 try{
  await assert.rejects(tradeCommands(keys,"01".repeat(32),{access}).post(trade,"chat",{cipher:"fixture",commitment:"fixture"}));
  const saved=(await all<{status:string;signed:SignedTradeCommand}>("commands")).find(row=>row.signed.command.trade_id===trade.id)!;
  assert.equal(saved.status,code==="lost reply"?"pending":"rejected");
 }finally{serviceReply=original;keys.lifecycles.fill(0);keys.recovery.fill(0);keys.coordination.fill(0);}
});

for(const mode of ["same attempt","new channel","new session","expired attempt","accepted receipt","unavailable receipt"] as const)
test(`receipt-first resumption preserves signed authority: ${mode}`,async t=>{
 const f=await tradeCryptoFixture("buyer"),member=f.buyerMember;
 await writeMember(member);
 let accepted=false,unavailable=false;
 const requests:{operation:string;body:string;id:string}[]=[];
 const handle=async(operation:string,options:RequestInit)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="receipt")return unavailable?Response.json({code:"unavailable",message:"Receipt storage unavailable"},{status:503}):accepted?Response.json({command_id:JSON.parse(options.body as string).command.command_id,trade:f.trade}):Response.json({code:"not_found"},{status:404});
  assert.equal(operation,"command");
  if(mode==="accepted receipt")accepted=true;
  throw Error("Original result lost");
 };
 const makeChannel=(key:string)=>{
  const channel=Object.assign(serviceUnit(handle),{publicKey:key,session:"original session"});
  const prepare=channel.prepare.bind(channel),send=channel.send.bind(channel);
  channel.prepare=(operation,payload)=>{
    const attempt=prepare(operation,payload);
    attempt.request.reply=key;attempt.request.session=channel.session;attempt.request.digest=digest(JSON.stringify(payload));
    return attempt;
  };
  channel.send=async attempt=>{requests.push({operation:attempt.request.operation,body:attempt.request.payload,id:attempt.request.id});return send(attempt);};
  return channel;
 };
 let channel=makeChannel("01".repeat(32));
 const access=async()=>channel;
 try{
  await assert.rejects(tradeCommands(f.buyer,"01".repeat(32),{access}).post(f.trade,"paid",{}),/Original result lost/);
  const row=(await all<{id:string;signed:SignedTradeCommand;status:"pending";transport:SavedServiceAttempt}>("commands")).find(row=>row.signed.command.trade_id===f.trade.id)!;
  const bytes=JSON.stringify(row.signed),previous=row.transport.request.id;
  if(mode==="new session")channel.session="replacement session";
  else if(mode!=="same attempt"&&mode!=="expired attempt")channel=makeChannel("ab".repeat(32));
  if(mode==="expired attempt")t.mock.timers.enable({apis:["Date"],now:Date.now()+121000});
  unavailable=mode==="unavailable receipt";
  const before=requests.length,owner=tradeCommands(f.buyer,"01".repeat(32),{access});
  if(mode==="accepted receipt")assert.equal((await owner.sendReceipt(row)).command_id,row.signed.command.command_id);
  else await assert.rejects(owner.sendReceipt(row),mode==="unavailable receipt"?/Receipt storage unavailable/:/Original result lost/);
  const resumed=requests.slice(before);assert.equal(resumed[0]!.operation,"receipt");
  if(mode==="accepted receipt"||mode==="unavailable receipt")assert.equal(resumed.filter(r=>r.operation==="command").length,0);
  else{
   const command=resumed.find(r=>r.operation==="command")!;assert.equal(command.body,bytes);
   if(mode==="same attempt")assert.equal(command.id,previous);else assert.notEqual(command.id,previous);
   const committed=(await all<typeof row>("commands")).find(r=>r.id===row.id)!;
   assert.equal(committed.transport.request.id,command.id);assert.equal(JSON.stringify(committed.signed),bytes);
   assert.ok(committed.transport.request.expires>Date.now()/1000);
  }
 }finally{t.mock.timers.reset();f.close();}
});

test("fresh standing closure sends directly and a reopened lost reply uses its exact receipt",async()=>{
 const f=await tradeCryptoFixture("buyer"),prior=walletNetwork.arbiter;
 const payload={count:0,blinded:"",standing:{sender:"61".repeat(32),box:"fixture"}};
 const operations:string[]=[];
 let receipt:Response|undefined;
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  operations.push(operation);
  if(operation==="receipt")return receipt?.clone()??Response.json({code:"not_found"},{status:404});
  assert.equal(operation,"command");
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  const signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery!))));
  receipt=Response.json({command_id:signed.command.command_id,trade:f.trade},{headers:{"Arket-Recovery-Receipt":signature}});
  throw Error("Closure reply lost");
 });
 const owner=()=>tradeCommands(f.buyer,"01".repeat(32),{access:async()=>channel,standingCheckpoint:async()=>({window:{secret:Array.from(new Uint8Array(32)),count:0,opened:true,closing:{trade:f.trade.id,payload}}})});
 try{
  walletNetwork.arbiter=f.data.arbiter;await writeMember(f.buyerMember);
  await assert.rejects(owner().command(f.trade,"standing",payload),/Closure reply lost/);
  await owner().command(f.trade,"standing",payload);
  assert.deepEqual(operations,["command","receipt"]);
 }finally{walletNetwork.arbiter=prior;f.close();}
});

for(const mode of ['success','lost reply','failed persistence','session replacement'] as const)test(`fresh command discloses its durably saved attempt without a reply search: ${mode}`,async t=>{
 const f=await tradeCryptoFixture('buyer');let owned=true,effects=0;
 const retries:(boolean|undefined)[]=[],channel=serviceUnit(async operation=>{
  if(operation==='challenge')return Response.json({nonce:'02'.repeat(32)});
  if(operation==='authorize')return new Response(null,{status:204});
  if(operation==='receipt')return Response.json({code:'not_found'},{status:404});
  effects++;if(mode==='lost reply')throw Error('reply lost');return Response.json({command_id:'fixture',trade:f.trade});
 });
 const send=channel.send.bind(channel);channel.send=async attempt=>{
  if(attempt.request.operation==='command'){
   const saved=(await all<{signed:SignedTradeCommand;transport:SavedServiceAttempt}>('commands')).find(row=>row.signed.command.trade_id===f.trade.id)!;
   assert.deepEqual(saved.transport,savedServiceAttempt(attempt));retries.push(attempt.retry);
  }
  return send(attempt);
 };
 const put=IDBObjectStore.prototype.put;
 t.mock.method(IDBObjectStore.prototype,'put',function(this:IDBObjectStore,...args:Parameters<typeof put>){
  const request=put.apply(this,args),value=args[0] as {transport?:unknown};
  if(this.name==='commands'&&value.transport){if(mode==='failed persistence')this.transaction.abort();if(mode==='session replacement')owned=false;}
  return request;
 });
 try{
  const guard=()=>{if(!owned)throw Error('session changed');},owner=tradeCommands(f.buyer,'01'.repeat(32),{guard,access:async()=>channel});
  if(mode==='success')await owner.post(f.trade,'paid',{});
  else if(mode==='failed persistence')await assert.rejects(owner.post(f.trade,'paid',{}));
  else await assert.rejects(owner.post(f.trade,'paid',{}),mode==='lost reply'?/reply lost/:/session changed/);
  assert.deepEqual(retries,mode==='failed persistence'||mode==='session replacement'?[]:[undefined]);
  assert.equal(effects,mode==='failed persistence'||mode==='session replacement'?0:1);
  if(mode==='lost reply'){
   t.mock.restoreAll();const saved=(await all<any>('commands')).find(row=>row.signed.command.trade_id===f.trade.id)!;
   await assert.rejects(tradeCommands(f.buyer,'01'.repeat(32),{guard,access:async()=>channel}).sendReceipt(saved),/reply lost/);
   assert.deepEqual(retries,[undefined,true]);
  }
 }finally{t.mock.restoreAll();f.close();}
});


test("review prepares the maker bond and selected taker identity without admitting either wallet",async()=>{
 const f=await tradeCryptoFixture("seller",undefined,undefined,undefined,false),prior=walletNetwork.arbiter;
 walletNetwork.arbiter=f.data.arbiter;
 const {taker,locks,...terms}=f.data,member=f.buyerMember;
 const draft={...f.trade,state:"draft" as const,taker:undefined,details:JSON.stringify({...terms,locks:[]})};
 const listing={...draft,state:"listed" as const,details:JSON.stringify({...terms,locks:[locks[0]]})};
 let allocations=0;
 function session(keys:typeof f.buyer){
  const wallet={identity:keys.bitcoin,async getNewAddresses(){
   allocations++;
   return [{address:member.address,signingDescriptor:member.descriptor,contract:{type:"default",params:{pubKey:taker!.payoutKey},metadata:{signingDescriptor:member.descriptor}}}];
  }};
  return tradeSession({keys,sessionActor:"01".repeat(32),connection:{wallet},journal:{operations:new Map()},standing:{},access:async()=>{throw Error("unexpected network access");}} as unknown as Parameters<typeof tradeSession>[0]);
 }
 const maker=session(f.seller),buyer=session(f.buyer);
 try{
  await maker.review(draft);assert.equal(allocations,0);
  await assert.rejects(maker.review({...draft,details:JSON.stringify({...terms,locks:[],latestMatchAt:0})}),/deadline/);
  const warmed:string[]=[],discarded:string[]=[];
  const channel={prepareGrant(actor:string){warmed.push(actor);return ()=>{discarded.push(actor);};}};
  await Promise.all([buyer.review(listing,channel),buyer.review(listing,channel)]);await buyer.review(listing,channel);
  assert.equal(allocations,1);
  assert.deepEqual(warmed,[member.actor]);
  assert.deepEqual(discarded,[]);
  assert.equal((await recordedTimings(f.buyer.accountID,listing.id)).filter(row=>row.step==="trade persona").length,1);
  assert.equal(await read("members",listing.id),undefined);
  assert.equal((await all<SavedCommand>("commands")).some(row=>row.signed.command.trade_id===listing.id),false);
  buyer.close();
  assert.deepEqual(discarded,[member.actor]);
 }finally{maker.close();buyer.close();walletNetwork.arbiter=prior;f.close();}
});

for(const mode of ['coalesced review','failed allocation','closed session','newer selection'] as const)test(`selected review prepares one SDK descriptor without admitting a participant: ${mode}`,async()=>{
 const f=await tradeCryptoFixture('buyer'),prior=walletNetwork.arbiter;walletNetwork.arbiter=f.data.arbiter;
 let allocations=0,release!:()=>void;const gate=new Promise<void>(r=>release=r),member=f.buyerMember;
 const wallet={async getNewAddresses(){allocations++;await gate;if(mode==='failed allocation'&&allocations===1)throw Error('allocation failed');return [{address:member.address,signingDescriptor:member.descriptor,contract:{type:"default",params:member.params,metadata:{signingDescriptor:member.descriptor}}}];}};
 const owner=tradeSession({keys:f.buyer,sessionActor:'01'.repeat(32),connection:{wallet},journal:{operations:new Map()},standing:{},access:async()=>fixtureChannel} as unknown as Parameters<typeof tradeSession>[0]);
 try{
  const first=owner.review(f.trade),second=owner.review(f.trade);void first.catch(()=>{});void second.catch(()=>{});
  if(mode==='newer selection'){
   const changed={...f.trade,details:JSON.stringify({...details(f.trade),generation:crypto.randomUUID()})};
   const latest=owner.review(changed);release();await assert.rejects(first,/selection changed/);await assert.rejects(second,/selection changed/);await latest;assert.equal(allocations,1);
  }
  if(mode==='closed session')owner.close();release();
  if(mode==='coalesced review'){await Promise.all([first,second]);await owner.review(f.trade);assert.equal(allocations,1);}
  else if(mode==='failed allocation'){await assert.rejects(first,/allocation failed/);await assert.rejects(second,/allocation failed/);await owner.review(f.trade);assert.equal(allocations,2);}
  else if(mode==='closed session'){await assert.rejects(first,/session changed/);await assert.rejects(second,/session changed/);}
  assert.equal((await all<{id:string}>('members')).filter(row=>row.id===f.trade.id).length,0);
  assert.equal((await all<{signed:SignedTradeCommand}>('commands')).filter(row=>row.signed.command.trade_id===f.trade.id).length,0);
 }finally{release();owner.close();walletNetwork.arbiter=prior;f.close();}
});

for(const changed of [false,true])
test(`buyer taker signs during seller pairing, withholds approval until observation and ${changed?"discards a superseded spend":"reuses the exact spend"}`,async t=>{
 const f=await sellerPairingFixture(),{trade,data:d,buyer,buyerMember}=f;
 const prior={arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,feeAddress:walletNetwork.feeAddress};
 t.after(()=>{Object.assign(walletNetwork,prior);f.close();});
 Object.assign(walletNetwork,{arbiter:d.arbiter,signer:"02"+d.operator,feeAddress:d.feeAddress});
 const {DefaultContractHandler,identityDescriptor}=await import("@arkade-os/sdk");
 const operatorPubkey=await f.operator.xOnlyPublicKey();
 await writeMember({...buyerMember,descriptor:await identityDescriptor(buyer.bitcoin),
  params:DefaultContractHandler.serializeParams({pubKey:await buyer.bitcoin.xOnlyPublicKey(),serverPubKey:operatorPubkey,csvTimelock:{type:"seconds",value:BigInt(d.delay)}})});
 const consent=changed?sellerPairingConsent(trade,f.seller,"ab".repeat(32)):f.pairingConsent;
 const pairing=(proof:SignedTradeCommand)=>({...trade,revision:"6",details:JSON.stringify({...d,outcome:"pairing",pairingConsent:proof})});
 const output=financialPSBT(f.released.signedArkTx).getOutput(0);
 const locks=[{role:"maker_bond",txid:f.operation,vout:0,value:Number(output.amount),script:hex(output.script!)},d.locks[1]];
 const secured={...trade,revision:"7",details:JSON.stringify({...d,locks,makerBondPaired:true,pairingConsent:f.pairingConsent})};
 let templates=0,observations=0,reads=0;
 const channel=serviceUnit(async operation=>{
  assert.equal(operation,"trade");reads++;
  return Response.json(trade);
 });
 channel.grant=async()=>{};
 const journal=new FinancialJournal(buyer.accountID,buyer.recovery);
 const wallet={...f.wallet,identity:buyer.bitcoin,operatorPubkey,
  get serverUnrollScript(){templates++;return f.wallet.serverUnrollScript;},
  async signerForDescriptor(){return buyer.bitcoin;},
  async advanceSigningDescriptorWatermark(){},
  async getContractManager(){return {async createContract(contract:unknown){return contract;}};},
  contractRepository:{async getContractsPage(){return {items:[],page:{current:1,total:1}};}},
  indexerProvider:{async getVtxos(){observations++;return {vtxos:[locks[1]]};}},
 };
 const session=tradeSession({keys:buyer,journal,connection:{wallet},standing:{},access:async()=>channel,
  sessionActor:"01".repeat(32),capture(){},progress(){},reservationsKnown:()=>true} as unknown as Parameters<typeof tradeSession>[0]);
 t.after(()=>session.close());
 await session.checkRenewal(trade.id,d.generation);
 assert.throws(()=>session.observeRead(pairing({...consent,signature:"ff".repeat(64)})),/maker authorization/);
 assert.equal(templates,0);
 session.observeRead(pairing(consent));
 session.observeRead(pairing(consent));
 assert.equal(templates,1);
 assert.equal(observations,0);
 assert.equal(journal.operations.size,0);
 await assert.rejects(session.action({trade:secured,action:"sync"}),/exact funding is not currently eligible/);
 assert.equal(templates,changed?2:1);
 assert.equal(reads,1);
 assert.equal(observations,1);
 assert.equal(journal.operations.size,0);
});

for(const mode of [
 "tampered pairing reply",
 "tampered paired lock",
 "missing paired input",
 "disconnect during payout",
 "buyer closed after submit",
 "seller closed after submit",
 "seller closed before pairing reply",
 "seller interrupted journal write",
 "seller fresh",
 "seller authorized reserve",
 "seller stale revision",
 "seller tampered approval",
 "seller lost reservation reply",
] as const)
test(`coordinator-owned pairing requires exact Ark evidence without a competing wallet dispatch: ${mode}`,async()=>{
 const seller=mode.startsWith("seller ");
 const missed=mode==="seller closed before pairing reply"||mode==="seller interrupted journal write";
 const closedAfterSubmit=mode==="buyer closed after submit"||mode==="seller closed after submit";
 const mixed=seller?await sellerPairingFixture():undefined;
 if(mixed&&mode==="seller authorized reserve"){
  mixed.data.directFunding!.autoPairSellerMaxSats=mixed.trade.principal_sats;
  await signDirectFixture(mixed);
 }
 const f=mixed??await earlyCancelFixture("buyer","buyer",false);
 f.trade.revision="4";
 const maker=seller?f.seller:f.buyer;
 const prior={arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,fee:walletNetwork.feeAddress};
 walletNetwork.arbiter=f.data.arbiter;
 walletNetwork.signer="02"+f.data.operator;
 walletNetwork.feeAddress=f.data.feeAddress;
 const {DefaultContractHandler,identityDescriptor}=await import("@arkade-os/sdk");
 const member={
  ...(seller?f.sellerMember:f.buyerMember),
  descriptor:await identityDescriptor(maker.bitcoin),
  params:DefaultContractHandler.serializeParams({pubKey:await maker.bitcoin.xOnlyPublicKey(),serverPubKey:await f.operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:2048n}}),
 };
 await writeMember(member);
 if(seller)f.data.maker=Object.fromEntries(Object.entries(f.data.maker).reverse()) as typeof f.data.maker;
 f.trade.details=JSON.stringify(f.data);
 const plan=bondPairingTrade(f.trade);
 const pairingTx=mixed?financialPSBT(mixed.payout.signedArkTx):payoutTemplate(f.wallet,plan).arkTx;
 const pairOperationID=pairingTx.id;
 const pairedOut=pairingTx.getOutput(0);
 const pairedLocks=f.data.locks.map(l=>l.role==="maker_bond"?{role:"maker_bond" as const,txid:pairOperationID,vout:0,value:Number(pairedOut.amount),script:hex(pairedOut.script!)}:l);

 let currentTrade=structuredClone(f.trade);
 let pairBondCalls=0,payoutCalls=0,records=0;
 let pairingReply:Response|undefined;
 let preparations=0,claims=0,expiresAt=new Date(Date.now()+(seller?5000:120_000)).toISOString();
 let failedOnce=false;
 const device=crypto.getRandomValues(new Uint8Array(32)),devicePub=hex(ed25519.getPublicKey(device));
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize")return new Response(null,{status:204});
  if(operation==="receipt")return pairingReply?.clone()??Response.json({code:"not_found"},{status:404});
  if(operation==="trade"){
   return Response.json(currentTrade);
  }
  if(operation==="writer"){
   const req=JSON.parse(options.body as string);
   assert.notEqual(req.command.action,"dispatch","only the coordinator dispatches the pairing");
   if(req.command.action==="claim"){claims++;expiresAt=new Date(Date.now()+120_000).toISOString();}
   return Response.json({fence:"1",device:devicePub,expires_at:expiresAt,active_operation:""});
  }
  assert.equal(operation,"command");
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  const action=signed.command.action;
  const receiptSig=signed.recovery?hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery)))):undefined;
  const headers:Record<string,string>=receiptSig?{"Arket-Recovery-Receipt":receiptSig}:{};
  if(action==="pair_bond"){
   pairBondCalls++;
   const {securePrincipal,payout,pairingConsent}=JSON.parse(signed.command.payload);
   if(mixed){
    assert.equal(securePrincipal,currentTrade.principal_sats);
    assert.deepEqual(payout,mixed.payout);
    assert.equal(JSON.parse(pairingConsent.command.payload).operation,pairOperationID);
    if(mode==="seller lost reservation reply")throw new TypeError("Uncertain reservation");
    if(mode==="seller stale revision")return Response.json({code:"revision_changed",message:"Concurrent update"},{status:409});
   }
   const sign=async(psbt:string)=>psbtString(await f.arbiter.sign(financialPSBT(psbt)));
   let released=mixed?.released??{signedArkTx:await sign(payout.signedArkTx),checkpointTxs:await Promise.all(payout.checkpointTxs.map(sign)),pendingProof:await sign(payout.pendingProof)};
   if(mode==="tampered pairing reply"||mode==="seller tampered approval"){
    const mutated=financialPSBT(released.signedArkTx);
    mutated.updateOutput(0,{amount:4999n},true);
    released={...released,signedArkTx:psbtString(mutated)};
   }
   const d={...details(currentTrade),outcome:"pairing" as const,pairingConsent:pairingConsent??signed,released};
   currentTrade={...currentTrade,revision:"5",details:JSON.stringify(d)};
   const reply=Response.json({command_id:signed.command.command_id,trade:currentTrade},{headers});
   if(missed)pairingReply=reply.clone();
   if(mode==="seller closed before pairing reply")throw new TypeError("Lost committed pairing reply");
   return reply;
  }
  if(action==="payout"){
   payoutCalls++;
   assert.equal(journal.operations.get(pairOperationID)?.status,"observed");
   assert.ok(escrowReads>0,"the buyer must independently check both current locks");
   if(mode==="disconnect during payout"&&!failedOnce){
    failedOnce=true;
    throw new TypeError("Simulated network disconnect during payout");
   }
   const p=JSON.parse(signed.command.payload);
   assert.ok(signed.recovery);
   const bundle=JSON.parse(signed.recovery.payload) as RecoveryBundle;
   const archived=decodeRecovery(f.buyer.recovery,bundle.event,bundle.parts);
   const payoutID=financialPSBT(p.payout.signedArkTx).id;
   const phases=archived.payload.phases as RecoveryBundle[];
   assert.ok(phases.some(phase=>decodeRecovery(f.buyer.recovery,phase.event,phase.parts).entity===`financial:${payoutID}:submit`));
   const d={...details(currentTrade),payout:p.payout};
   await stampPaymentReady(f.arbiter,f.trade.id,d,Math.floor(Date.now()/1000));
   currentTrade={...currentTrade,state:"funded",revision:"7",details:JSON.stringify(d)};
   return Response.json({command_id:signed.command.command_id,trade:currentTrade},{headers});
  }
  throw new Error(`Unexpected command action: ${action}`);
 });
 const prepare=channel.prepare.bind(channel);
 channel.prepare=(op,payload)=>{const attempt=prepare(op,payload);attempt.request.digest=digest(JSON.stringify(payload));return attempt;};

 let journal=new FinancialJournal(maker.accountID,maker.recovery);
 const stages:TradeProgress[]=[];
 let virtual:string[]=[],virtualReads=0,wrongChange=false,escrowReads=0;
 const wallet={
  ...f.wallet,
  identity:maker.bitcoin,
  operatorPubkey:await f.operator.xOnlyPublicKey(),
  async signerForDescriptor(){return maker.bitcoin;},
  indexerProvider:{
   async getVirtualTxs(ids:string[]){
    virtualReads++;
    assert.deepEqual(ids,virtual.map(value=>financialPSBT(value).id));
    return {txs:[...virtual].reverse()};
   },
   async getVtxos({outpoints}:{outpoints:{txid:string;vout:number}[]}){
    const locks=details(currentTrade).locks;
    if(outpoints.some(o=>o.txid===pairOperationID)&&outpoints.some(o=>o.txid===pairedLocks[1].txid)){
     escrowReads++;
     if(mode==="missing paired input")return {vtxos:[locks[1]]};
    }
    return {vtxos:outpoints.map(o=>{
     if(o.txid===pairOperationID&&o.vout===1){
      const change=pairingTx.getOutput(1);
      return {...o,script:hex(change.script!),value:Number(change.amount)+Number(wrongChange)};
     }
     const lock=locks.find(l=>l.txid===o.txid&&l.vout===o.vout)!;
     return {txid:o.txid,vout:o.vout,script:lock.script,value:lock.value,isSpent:false,isUnrolled:false};
    })};
   },
  },
  async advanceSigningDescriptorWatermark(){},
  async getContractManager(){return {async createContract(contract:unknown){return contract;}};},
  contractRepository:{async getContractsPage(){return {items:[], page:{current:1,total:1}};}},
 } as unknown as import("@arkade-os/sdk").Wallet;

 const openSession=()=>tradeSession({
  keys:maker,
  device,
  sessionActor:"01".repeat(32),
  access:async()=>channel,
  connection:{
   wallet,
   async pairSale(_member:unknown,_plan:unknown,_maker:unknown,execution:{automaticSale?:boolean;authorize:()=>Promise<void>}){
    await execution.authorize();
    preparations++;
    assert.equal(execution.automaticSale,mode==="seller authorized reserve");
    assert.ok(Date.parse(expiresAt)>Date.now()+60_000,"renew the near-expiry writer lease before preparing wallet inputs");
    return {payout:mixed!.payout,operation:pairOperationID};
   },
   async fundTrade(){assert.fail("pairing and the sale must share one transaction");},
   async tradePayout(){assert.fail("the wallet must not submit the coordinator’s pairing");},
   async resume(){assert.fail("the wallet must not resume a coordinator-owned pairing");},
   async recordPairing(owner:TradeMember,plan:import("../trade/model").SettlementPlan,payout:import("../trade/model").Payout){
    if(mode==="seller interrupted journal write"&&!failedOnce){failedOnce=true;throw new Error("Interrupted journal write");}
    records++;
    assert.equal(owner.actor,member.actor);
    assert.equal(plan.outcome,"pairing");
    assert.deepEqual(payout,mixed?.released??details(currentTrade).released);
    const {PinnedArkProvider}=await import("./ark");
    const provider=new PinnedArkProvider(walletNetwork,()=>journal,maker.accountID);
    provider.wallet=wallet;
    await provider.recordPairing(owner,plan,payout);
   },
  } as unknown as Parameters<typeof tradeSession>[0]["connection"],
  journal,
  standing:{async admit(){return undefined;}} as unknown as import("./standing-store").StandingOwner,
  outbox:{wake(){}} as unknown as import("./recovery-outbox").RecoveryOutbox,
  progress(value:TradeProgress){if(value.pending)stages.push(value);},
  chatResult(){},
  capture(){},
  beforeFunding(){},
  reservationsKnown:()=>true,
  refresh:async()=>{},
 } as unknown as Parameters<typeof tradeSession>[0]);

 let session=openSession();
 try{
  if(mode==="seller fresh"){
   await session.action({trade:currentTrade,action:"sync"});
   assert.equal(preparations,0,"a manual sale needs a fresh approval");
   assert.equal(pairBondCalls,0);
  }
  const start=()=>session.action({trade:currentTrade,action:seller&&mode!=="seller authorized reserve"?"lock":"sync"});
  if(mode==="tampered pairing reply"){
   await assert.rejects(start(),/template|differ/);
   assert.equal(records,0,"a corrupted pairing must not be recorded");
   assert.equal(payoutCalls,0);
   return;
  }
  if(mode==="seller lost reservation reply"||mode==="seller stale revision"||mode==="seller tampered approval"){
   await assert.rejects(start(),mode==="seller lost reservation reply"?/Uncertain reservation/:mode==="seller stale revision"?/Concurrent update/:/authorized output/);
   assert.deepEqual(stages.map(row=>row.trade?.revision),[f.trade.revision]);
   assert.equal(stages[0].intent,"secure");
   assert.equal(preparations,1);
   assert.equal(claims,1);
   assert.equal(pairBondCalls,1);
   assert.equal(records,0);
   assert.equal(payoutCalls,0);
   assert.deepEqual(journal.reservations.inputs,mode==="seller stale revision"?[]:mixed!.coins.map(({txid,vout})=>({txid,vout})));
   if(mode==="seller lost reservation reply"){
    const pending=[];
    for await(const saved of pendingCommands<SavedCommand>({trade:f.trade.id,actor:member.actor,action:"pair_bond"}))pending.push(saved.signed.command.payload);
    assert.deepEqual(JSON.parse(pending[0]).payout,mixed!.payout);
   }
   return;
  }
  if(missed){
   await assert.rejects(start(),/Lost committed pairing reply|Interrupted journal write/);
   assert.equal(await journal.saved(pairOperationID,"submit"),undefined);
   const pending=[];
   for await(const row of pendingCommands<SavedCommand>({trade:f.trade.id,actor:member.actor,action:"pair_bond"}))pending.push(row);
   assert.equal(pending.length,1,"the pairing receipt must remain recoverable");
  }
  const pairing=missed?currentTrade:await start(),approved=details(pairing);
  assert.equal(approved.outcome,"pairing");
  assert.ok(approved.released&&approved.pairingConsent);
  assert.equal(approved.makerBondPaired,undefined);
  assert.equal(preparations,seller?1:0);
  assert.equal(pairBondCalls,1);
  assert.equal(records,missed?0:1);
  assert.equal(payoutCalls,0);
  assert.equal(virtualReads,0);
  assert.equal(stages[0].trade?.revision,f.trade.revision);
  assert.ok(stages.every(row=>row.funding&&row.intent==="secure"&&row.stage===tradeProgressText.secure));
  if(seller&&!missed){
   assert.equal(claims,1);
   await assert.rejects(session.action({trade:pairing,action:"lock"}),visibleValidation("This trade does not need seller funding."));
  }
  if(closedAfterSubmit||missed){
   session.close();
   journal=new FinancialJournal(maker.accountID,maker.recovery,await localFinancialReservations(maker.accountID,maker.recovery));
   session=openSession();
  }
  if(!missed){
   const saved=await journal.saved(pairOperationID,"submit");
   assert.ok(saved?.stage==="submit"&&saved.payment);
   assert.equal((await journal.phase(pairOperationID,"submit")).record?.dispatch,undefined);
   assert.deepEqual(saved.request,withholdCheckpoints(approved.released));
   assert.deepEqual(details(saved.payment.snapshot).pairingConsent,approved.pairingConsent);
   assert.equal(journal.operations.get(pairOperationID)?.status,"uncertain");
  }
  assert.equal(await journal.saved(pairOperationID,"finalize"),undefined);
  const sign=async(raw:string)=>psbtString(await f.operator.sign(financialPSBT(raw)));
  virtual=await Promise.all([approved.released.signedArkTx,...approved.released.checkpointTxs].map(sign));
  const locks=mode==="tampered paired lock"?pairedLocks.map(l=>l.role==="maker_bond"?{...l,value:4999}:l):pairedLocks;
  currentTrade={...currentTrade,revision:"6",details:JSON.stringify({...approved,outcome:undefined,released:undefined,makerBondPaired:true,locks})};
  const follow=()=>session.followTrade(currentTrade);
  if(mode==="tampered paired lock"){
   await assert.rejects(follow(),/Financial paired deposit/);
   assert.equal(virtualReads,0);
   assert.equal(payoutCalls,0);
   return;
  }
  if(mode==="missing paired input"){
   await assert.rejects(follow(),/exact funding is not currently eligible/);
   assert.equal(escrowReads,1);
   assert.equal(payoutCalls,0,"an unobserved lock must never receive buyer authorization");
   return;
  }
  if(mode==="seller closed after submit"){
   const signed=virtual[1];
   virtual[1]=approved.released.checkpointTxs[0];
   await assert.rejects(follow(),/missing the Ark signature/);
   virtual[1]=signed;
   wrongChange=true;
   await assert.rejects(follow(),/observation differs/);
   wrongChange=false;
   assert.equal(journal.operations.get(pairOperationID)?.status,"uncertain");
   assert.equal(await journal.saved(pairOperationID,"finalize"),undefined);
  }
  if(mode==="seller closed after submit"||missed){
   // The buyer may already have opened the payment window before the maker returns.
   const d=details(currentTrade);
   d.payout=await signPayout(f.wallet,f.buyer,f.buyerMember,currentTrade);
   await stampPaymentReady(f.arbiter,currentTrade.id,d,Math.floor(Date.now()/1000));
   currentTrade={...currentTrade,state:"funded",revision:"7",details:JSON.stringify(d)};
   const completed:Trade[]=[],failures:unknown[]=[];
   const worker=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:work=>{void work();},
    pendingPairing:(trade,actor)=>!!pendingMakerPairing(journal,trade,actor),sync:session.followTrade,
    failed:(_,error)=>failures.push(error),completed:value=>completed.push(value)});
   try{
    await Promise.all([worker.observe(currentTrade),worker.observe(currentTrade)]);
    await worker.observe(currentTrade);
    assert.deepEqual(failures,[]);
    assert.deepEqual(completed,[currentTrade]);
   }finally{worker.close();}
  }else if(seller){
   assert.deepEqual(await follow(),currentTrade);
  }else{
   if(mode==="disconnect during payout"){
    await assert.rejects(follow(),/Simulated network disconnect/);
    assert.equal(failedOnce,true);
    const previous=[...journal.operations.values()];
    const approval=previous.find(op=>{
     const submit=op.stages.get("submit");return submit?.stage==="submit"&&submit.payment?.purpose==="recipient-approval";
    })!;
    const submit=approval.stages.get("submit");
    assert.ok(submit?.stage==="submit"&&submit.payment);
    const id="af".repeat(32);
    journal.operations.clear();
    // Simulate an unrelated historical losing-take return appearing first in
    // journal enumeration. It is never the buyer's authorization for this match.
    journal.operations.set(id,{...approval,id,status:"observed",stages:new Map([["submit",{
     ...submit,payment:{...submit.payment,purpose:undefined,takeFunding:"ad".repeat(32)},
    }]])});
    for(const op of previous)journal.operations.set(op.id,op);
   }
   const funded=await follow();
   assert.equal(funded.state,"funded");
   assert.ok(details(funded).payout,"a recovered trade must have a verified buyer payout");
  }
  assert.equal(journal.operations.get(pairOperationID)?.status,"observed");
  const final=await journal.phase(pairOperationID,"finalize");
  assert.equal(final.value?.stage,"finalize");
  assert.equal(final.record?.dispatch,undefined,"observed evidence is never a prepared dispatch");
  assert.equal(virtualReads,mode==="seller closed after submit"?3:1);
  assert.equal(pairBondCalls,1);
  assert.equal(records,1);
  assert.equal(payoutCalls,seller?0:mode==="disconnect during payout"?2:1);
 }finally{
  session.close();
  walletNetwork.arbiter=prior.arbiter;
  walletNetwork.signer=prior.signer;
  walletNetwork.feeAddress=prior.fee;
  f.close();
 }
});

for(const mode of ["restored","fresh","lost reply","missing receipt","missing lock after chat","failed shared chat check",
 "missing completion","completion by receipt","no local observation","invalid recovery","wrong completion",
 "cold terminal receipts","active sync receipts"] as const)test(`release sync uses exact authority: ${mode}`,async t=>{
 const fresh=mode==="fresh";
 const reopen=mode==="cold terminal receipts"||mode==="active sync receipts";
 const f=await sellerPairingFixture();
 const prior={arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,fee:walletNetwork.feeAddress};
 walletNetwork.arbiter=f.data.arbiter;
 walletNetwork.signer="02"+f.data.operator;
 walletNetwork.feeAddress=f.data.feeAddress;
 const {DefaultContractHandler,identityDescriptor}=await import("@arkade-os/sdk");
 const member={
  ...f.sellerMember,
  descriptor:await identityDescriptor(f.seller.bitcoin),
  params:DefaultContractHandler.serializeParams({pubKey:await f.seller.bitcoin.xOnlyPublicKey(),serverPubKey:await f.operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:2048n}}),
 };
 await writeMember(member);
 f.data.pairingConsent=f.pairingConsent;
 f.data.makerBondPaired=true;
 const pairedOut=financialPSBT(f.payout.signedArkTx).getOutput(0);
 f.data.locks=f.data.locks.map(l=>l.role==="maker_bond"?{role:"maker_bond" as const,txid:f.operation,vout:0,value:Number(pairedOut.amount),script:hex(pairedOut.script!)}:l);
 await stampPaymentReady(f.arbiter,f.trade.id,f.data,Math.floor(Date.now()/1000));
 f.trade.state="payment_sent";f.trade.details=JSON.stringify(f.data);
 f.early=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade);
 f.data.payout=f.early;
 await reportPaymentFixture(f);
 const releaseCmd:TradeCommand={command_id:crypto.randomUUID(),action:"release",actor:f.sellerMember.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify(releaseApproval(f.early))};
 f.data.releaseConsent={command:releaseCmd,signature:signTrade(tradeCommandBytes(releaseCmd),f.seller,f.trade.id)};
 f.trade.details=JSON.stringify(f.data);
 const prepared=await preparedPayoutFixture(f,false);
 let currentTrade:Trade={
  ...f.trade,
  state:"releasing",
  revision:"15",
  details:JSON.stringify({...details(f.trade),preparation:undefined}),
 };
 let tradeReads=0,finalizations=0,completeCommands=0,releaseCommands=0,releaseReceiptReads=0,completionReads=0;
 let completion:SignedTradeCommand|undefined;
 const bundled=new Map<string,Response>();
 let releaseReceipt:Response|undefined;
 const device=crypto.getRandomValues(new Uint8Array(32)),devicePub=hex(ed25519.getPublicKey(device));
 let chatReads=0,unblock:(()=>void)|undefined,hold:Promise<void>|undefined;
 let grants=0,lookups=0,unlockProbe!:()=>void;
 const started=new Promise<void>(done=>{unlockProbe=done;});
 const notify=()=>{if(grants&&lookups&&lockReads)unlockProbe();};
 const channel=serviceUnit(async(operation,options)=>{
  if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
  if(operation==="authorize"){grants++;notify();return new Response(null,{status:204});}
  if(operation==="writer"&&JSON.parse(options.body as string).command.action==="status"){lookups++;notify();}
  if(operation==="receipt"){
   const signed=JSON.parse(options.body as string) as SignedTradeCommand;
   if(reopen){
    const response=bundled.get(JSON.stringify(signed));
    assert.ok(response,"receipt lookup must keep the original signed bytes");
    return response.clone();
   }
   if(signed.command.action==="release"){releaseReceiptReads++;if(releaseReceipt)return releaseReceipt.clone();}
   if(signed.command.action==="complete"){
    completionReads++;
    assert.deepEqual(signed,completion);
    if(mode==="completion by receipt")return Response.json({command_id:signed.command.command_id,trade:currentTrade});
   }
   return Response.json({code:"not_found"},{status:404});
  }
  if(operation==="chat"){
   if(++chatReads===2)unblock?.();
   assert.ok(JSON.parse(options.body as string).actor);
   return Response.json({messages:[],pending:[],read:[],seen:[]});
  }
  if(operation==="trade"){tradeReads++;return Response.json(currentTrade);}
  if(operation==="writer")return Response.json({fence:"1",device:devicePub,expires_at:new Date(Date.now()+120_000).toISOString(),active_operation:""});
  assert.equal(operation,"command");
  const signed=JSON.parse(options.body as string) as SignedTradeCommand;
  const receiptSig=signed.recovery?hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery)))):undefined;
  const headers:Record<string,string>=receiptSig?{"Arket-Recovery-Receipt":receiptSig}:{};
  if(signed.command.action==="release"&&mode!=="restored"){
   assert.equal(lockReads,1,"release must freshly verify escrow in one provider read");
   releaseCommands++;
   if(mode==="missing receipt")throw new TypeError("Fixture lost release reply");
   const {recovery:_,...releaseConsent}=signed;
   currentTrade={...currentTrade,details:JSON.stringify({...details(currentTrade),releaseConsent})};
   releaseReceipt=Response.json({command_id:signed.command.command_id,trade:currentTrade},{headers});
   if(mode==="lost reply")throw new TypeError("Fixture lost release reply");
   return releaseReceipt.clone();
  }
  if(signed.command.action==="complete"){
   completeCommands++;
   assert.equal(mode,"missing completion");
   assert.deepEqual(signed,completion,"the fallback must use the exact saved authorization");
   currentTrade={...currentTrade,state:"completed",revision:"17"};
   return Response.json({command_id:signed.command.command_id,trade:currentTrade},{headers});
  }
  throw new Error(`Unexpected command action: ${signed.command.action}`);
 });
 const prepare=channel.prepare.bind(channel);
 channel.prepare=(op,payload)=>{const attempt=prepare(op,payload);attempt.request.digest=digest(JSON.stringify(payload));return attempt;};

 const journal=new FinancialJournal(f.seller.accountID,f.seller.recovery);
 let lockReads=0,missingLock=false;
 const stages:TradeProgress[]=[];
 const wallet={
  ...f.wallet,
  indexerProvider:{async getVtxos(){lockReads++;notify();if(hold)await hold;return {vtxos:f.data.locks.slice(missingLock?1:0).map(lock=>({...lock,createdAt:new Date(),expiresAt:new Date(Date.now()+3600000),status:{confirmed:true}}))};}},
  identity:f.seller.bitcoin,
  operatorPubkey:await f.operator.xOnlyPublicKey(),
  async signerForDescriptor(){return f.seller.bitcoin;},
  contractRepository:{async getContractsPage(){return {items:[],page:{current:1,total:1}};}},
  async getContractManager(){return {async createContract(contract:unknown){return contract;}};},
  async advanceSigningDescriptorWatermark(){},
 } as unknown as import("@arkade-os/sdk").Wallet;

 const openSession=(journal:FinancialJournal)=>tradeSession({
  keys:f.seller,
  device,
  sessionActor:"01".repeat(32),
  access:async()=>channel,
  connection:{
   wallet,
   async getLockedVtxoOutpoints(){return [];},
   async tradePayout(_m:TradeMember,snapshot:Trade,payout:import("../trade/model").Payout,_take:undefined,execution:import("./ark").TradeExecution){
    const id=financialPSBT(payout.signedArkTx).id;
    assert.equal(!!execution.releaseInputs,fresh,"only a new, verified release can overlap the second input check");
    if(fresh)assert.equal(lockReads,2,"pre-consent and dispatch must use separate observations");
    const submitted=await journal.preparePayment(
     withholdCheckpoints(payout),
     {destination:f.data.maker.address,member,snapshot:checkpointTrade(snapshot),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs},
    );
    const final=await journal.prepare(id,{
     stage:"finalize",
     protocol:"arket.market.v1",
     request:{arkTxid:id,finalCheckpointTxs:prepared.preparation.checkpoints},
     response:prepared.preparation.response,
    });
    const authorization=await execution.payout!(id,checkpointTrade(snapshot),fresh?submitted.event.id:undefined);
    const prep=authorization.commands.preparation;
    completion=authorization.commands.completion;
    assert.ok(prep?.recovery&&completion);
    assert.equal(prep.command.action,"prepared");
    assert.equal(prep.command.expected_revision,"15");
    assert.deepEqual(JSON.parse(prep.command.payload),{generation:f.data.generation,operation:id,preparation:prepared.preparation});
    assert.equal(completion.command.action,"complete");
    assert.equal(completion.command.expected_revision,"16");
    assert.deepEqual(JSON.parse(completion.command.payload),{generation:f.data.generation,operation:id});
    for(const signed of [prep,completion]){
     const saved=await read<SavedCommand>("commands",tradeCommandSlot(signed.command));
     assert.equal(saved?.status,"pending");
     assert.deepEqual(saved.signed,signed);
    }
    finalizations++;
    const recovery=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(prep.recovery))));
    const envelope=JSON.parse(prep.recovery.payload) as RecoveryBundle;
    const preparedHead=decodeRecovery(f.seller.recovery,envelope.event,envelope.parts);
    const {payload}=preparedHead;
    assert.equal(payload.submitEvent,fresh?submitted.event.id:undefined);
    assert.deepEqual((payload.phases as RecoveryBundle[]).map(b=>b.event.id),
      fresh?[final.event.id]:[submitted.event.id,final.event.id]);
    if(fresh){
     const key=f.seller.recovery,authority=f.data.arbiter;
     const phases=[submitted,final];
     const [fromRelay]=financialOperations(recoveryHeads(key,phases.flatMap(p=>[p.event,...p.parts??[]])));
     assert.equal(fromRelay.id,id);
     assert.equal(fromRelay.stages.size,2);
     // Crash after preparation. No standalone finalize receipt exists yet.
     const decoded=decodeRecovery(key,submitted.event,submitted.parts);
     const archive=async(bundle:RecoveryBundle)=>{
      const recovery=coordinatorRecovery(f.seller,authority,{trade_id:member.id,generation:member.generation,
       operation_id:id,phase:"submit",request_digest:recoveryDigest(decoded.payload.request as Record<string,unknown>)},bundle);
      return {recovery,signature:hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(recovery))))};
     };
     const first=await archive(submitted),second={recovery:prep.recovery,signature:recovery};
     const cursor=(n:number)=>n?n.toString(16).padStart(64,"0"):"";
     for(const scenario of ["same page","resume","missing","substituted","different checkpoints"] as const)await t.test(scenario,async()=>{
      const keys={...f.seller,accountID:crypto.randomUUID()};
      const records:StoredCoordinatorRecovery[]=scenario==="missing"?[second]:
       [scenario==="substituted"?await archive(recoveryBundle(key,decoded)):first,second];
      if(scenario==="different checkpoints"){
       const changed=decodeRecovery(key,final.event,final.parts);
       (changed.payload.request as {finalCheckpointTxs:string[]}).finalCheckpointTxs.reverse();
       const bundle=recoveryBundle(key,{...preparedHead,payload:{...payload,phases:[recoveryBundle(key,changed)]}});
       const {trade_id,generation,operation_id,phase,request_digest}=second.recovery;
       const recovery=coordinatorRecovery(keys,authority,{trade_id,generation,operation_id,phase,request_digest},bundle);
       records[1]={recovery,signature:hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(recovery))))};
      }
      let admitted=0,interrupt=scenario==="resume";
      const restore=()=>restoreCoordinatorHistory(keys,authority,async after=>{
       const offset=after?parseInt(after,16):0;
       if(interrupt&&offset){interrupt=false;throw new Error("Connection lost");}
       const end=interrupt?1:records.length,complete=end===records.length;
       return {account:keys.coordinationPublicKey,network:NETWORK,coordinator:COORDINATOR,authority,
        records:records.slice(offset,end),head:cursor(records.length),cursor:cursor(end),complete,...(complete?{}:{next:cursor(end)})};
      },()=>{},async()=>{},async operation=>{
       assert.equal(operation.id,id);
       assert.deepEqual(operation.stages,fromRelay.stages);
       admitted++;
      });
      const fails=async(kind:string)=>{
       await assert.rejects(restore(),e=>e instanceof RecoveryFailure&&e.issue.kind===kind);
       assert.equal(admitted,0);
       assert.deepEqual(await localRecovery(keys.accountID,"financial:"),[]);
      };
      if(scenario==="missing")return fails("incomplete");
      if(scenario==="substituted"||scenario==="different checkpoints")return fails("invalid");
      if(interrupt)await fails("unavailable");
      await restore();
      assert.equal(admitted,1);
     });
    }
    const admitted={...currentTrade,revision:"16",details:JSON.stringify({...details(currentTrade),preparation:prepared.preparation})};
    currentTrade=mode==="missing completion"?admitted:{...admitted,state:"completed",revision:"17"};
    if(reopen){
     bundled.set(JSON.stringify(prep),Response.json({command_id:prep.command.command_id,trade:admitted},{headers:{"Arket-Recovery-Receipt":recovery}}));
     bundled.set(JSON.stringify(completion),Response.json({command_id:completion.command.command_id,trade:currentTrade}));
     throw new Error("Lost bundled finalization reply");
    }
    await authorization.receive({
     preparation:{command_id:prep.command.command_id,trade:admitted},
     recovery:mode==="invalid recovery"?"00".repeat(64):recovery,
     completion:mode==="missing completion"||mode==="completion by receipt"?undefined:{
      command_id:mode==="wrong completion"?crypto.randomUUID():completion.command.command_id,trade:currentTrade,
     },
    });
    const saved=await read<SavedCommand>("commands",tradeCommandSlot(completion.command));
    assert.equal(saved?.status,"pending","a coordinator receipt cannot substitute for local output observation");
    if(mode!=="no local observation")await journal.prepare(id,{stage:"observed",arkTxid:id});
    return id;
   },
   async resume(){throw new Error("Unexpected resume");},
  } as unknown as Parameters<typeof tradeSession>[0]["connection"],
  journal,
  standing:{async admit(){return undefined;}} as unknown as import("./standing-store").StandingOwner,
  outbox:{wake(){}} as unknown as import("./recovery-outbox").RecoveryOutbox,
  progress(value:TradeProgress){if(value.pending)stages.push(value);},
  chatResult(){},
  capture(){},
  beforeFunding(){},
  reservationsKnown:()=>true,
  refresh:async()=>{},
 } as unknown as Parameters<typeof tradeSession>[0]);

 let session=openSession(journal);
 try{
  let trade=currentTrade;
  if(reopen){
   await assert.rejects(session.action({trade,action:"sync"}),/Lost bundled finalization reply/);
   const commands:SavedCommand[]=[];
   for await(const row of pendingCommands<SavedCommand>({trade:trade.id,actor:member.actor}))commands.push(row);
   assert.equal(commands.length,2);
   assert.ok(commands.every(needsTradeDetails));
   const complete=commands.find(row=>row.signed.command.action==="complete")!;
   session.close();
   const reopened=new FinancialJournal(f.seller.accountID,f.seller.recovery);
   session=openSession(reopened);
   const observation=t.mock.method(reopened,"observe",async(id:string)=>{assert.equal(id,prepared.id);return false;});
   const latest={...currentTrade,revision:"18"};
   const failures:unknown[]=[],completed:Trade[]=[];
   let work:Promise<void>|undefined;
   const worker=tradeFollowUp({role:()=>"seller",busy:()=>false,enqueue:run=>{work=run();},sync:session.followTrade,
    failed:(_,error)=>failures.push(error),completed:result=>completed.push(result)});
   t.after(()=>worker.close());
   if(mode==="cold terminal receipts"){
    t.mock.timers.enable({apis:["Date","setTimeout"],now:Date.now()});
    // A one-shot trade show can be the only observation after reopening.
    await worker.observe(latest);
    assert.match(String(failures[0]),/Waiting to verify the saved payout outputs/);
    assert.deepEqual(completed,[]);
   }else{
    await assert.rejects(session.action({trade,action:"sync"}),/Waiting to verify the saved payout outputs/);
   }
   assert.deepEqual(await read("commands",complete.id),complete);
   // An independent observation may arrive before this wallet reopens.
   // The fresh journal must find it even without a startup reservation.
   observation.mock.restore();
   await journal.prepare(prepared.id,{stage:"observed",arkTxid:prepared.id});
   if(mode==="cold terminal receipts"){
    t.mock.timers.tick(500);
    await work;
    assert.deepEqual(completed,[latest],"a recovered receipt cannot replace newer details");
    await worker.observe(latest);
    assert.deepEqual(completed,[latest],"saved receipts require no further checks");
   }else assert.deepEqual(await session.action({trade,action:"sync"}),currentTrade);
   for(const saved of commands){
    const done=await read<SavedCommand>("commands",saved.id);
    assert.equal(done?.status,"done");
    assert.equal(done.receipt?.command_id,saved.signed.command.command_id);
   }
   assert.equal(reopened.operations.get(prepared.id)?.status,"observed");
   assert.equal(finalizations,1);
   assert.equal(completeCommands+releaseCommands,0);
   return;
  }
  if(mode==="missing lock after chat"||mode==="failed shared chat check"){
   trade={...f.trade,state:"payment_sent"};
   // Both transcript requests must start before the indexer can answer either.
   hold=new Promise<void>(resolve=>{unblock=resolve;});
   missingLock=mode==="failed shared chat check";
   const reads=[session.chat(trade),session.chat({...trade},false,"after-first")];
   if(missingLock){
    await Promise.all(reads.map(read=>assert.rejects(read,/exact funding is not currently eligible/)));
    assert.equal(lockReads,1);
    missingLock=false;
    assert.ok((await session.chat(trade)).escrowCheck?.at);
    assert.equal(lockReads,2,"a failed shared observation must be retried");
    return;
   }
   const [first,second]=await Promise.all(reads);
   assert.ok(first.escrowCheck?.at);
   assert.equal(second.escrowCheck?.at,first.escrowCheck?.at);
   assert.equal((await session.chat(trade)).escrowCheck?.at,first.escrowCheck?.at);
   assert.equal(lockReads,1);
   missingLock=true;
   await assert.rejects(session.action({trade,action:"release"}),/exact funding is not currently eligible/);
   assert.equal(lockReads,2);
   assert.equal(releaseCommands+finalizations+completeCommands,0);
   return;
  }
  if(mode==="lost reply"||mode==="missing receipt"){
   trade={...f.trade,state:"payment_sent"};
   await assert.rejects(session.action({trade:trade,action:"release"}),/Fixture lost release reply/);
  }else if(fresh){
   hold=new Promise<void>(done=>{unblock=done;});
   const attempt=session.action({trade:{...f.trade,state:"payment_sent"},action:"release"});
   // Test ordering without setting a speed target. The gated indexer read
   // cannot answer until both independent lookups have entered the service.
   const deadline=setTimeout(()=>unblock!(),10000);
   try{await Promise.race([started,attempt]);}finally{clearTimeout(deadline);unblock!();}
   const during={grants,lookups,lockReads,releaseCommands,finalizations};
   trade=await attempt;
   assert.deepEqual(during,{grants:1,lookups:1,lockReads:1,releaseCommands:0,finalizations:0});
   assert.equal(grants,1,"the command reused the signed membership grant");
   assert.equal(lockReads,1,"the next observation needs a verified receipt and an empty journal");
  }
  if(mode==="invalid recovery"||mode==="wrong completion"){
   await assert.rejects(session.action({trade,action:"sync"}),mode==="invalid recovery"?/recovery|receipt/i:/exact saved command/);
   assert.ok(completion);
   assert.equal((await read<SavedCommand>("commands",tradeCommandSlot(completion.command)))?.status,"pending");
   assert.equal(completeCommands,0);
   return;
  }
  const result=await session.action({trade,action:"sync"});
  if(mode==="missing receipt"){
   assert.equal(result.state,"payment_sent");
   assert.equal(releaseCommands,1);
   assert.equal(releaseReceiptReads,1);
   assert.equal(finalizations+completeCommands,0);
   return;
  }
  assert.equal(finalizations,1);
  assert.ok(completion);
  const saved=await read<SavedCommand>("commands",tradeCommandSlot(completion.command));
  assert.equal(completeCommands,mode==="missing completion"?1:0);
  assert.equal(completionReads,mode==="missing completion"||mode==="completion by receipt"?1:0);
  if(mode==="no local observation"){
   assert.equal(saved?.status,"pending");
   assert.equal(result.state,"releasing");
   assert.equal(result.revision,"16");
   return;
  }
  assert.equal(saved?.status,"done");
  assert.equal(result.state,"completed");
  assert.equal(result.revision,"17");
  assert.deepEqual(stages.map(row=>row.trade?.revision),["15","16"]);
  assert.ok(stages.every(row=>row.intent==="release"&&row.stage===tradeProgressText.release));
  assert.equal(releaseCommands,fresh||mode==="lost reply"?1:0);
  assert.equal(releaseReceiptReads,mode==="lost reply"?1:0);
  assert.equal(tradeReads,fresh?0:1,"only restored ready() reads trade; completeArk must not need a 409 recovery read");

 }finally{
  session.close();
  walletNetwork.arbiter=prior.arbiter;
  walletNetwork.signer=prior.signer;
  walletNetwork.feeAddress=prior.fee;
  f.close();
 }
});

for(const competing of [false,true])test(`an attempted take claims the idle writer once with its observed fence: competing device ${competing}`,async()=>{
 const keys=deriveKeys(newPhrase()),id=crypto.randomUUID(),{actor}=tradeIdentity(keys,id);
 const generation=crypto.randomUUID(),device=crypto.getRandomValues(new Uint8Array(32));
 const trade={id,revision:"1",state:"listed",details:JSON.stringify({generation,directFunding:{fundingWindow:7200}})} as Trade;
 const {Transaction}=await import("@arkade-os/sdk");
 const tx=new Transaction();
 tx.addInput({txid:"01".repeat(32),index:0});
 tx.addOutput({script:Uint8Array.of(0x6a),amount:0n});
 const operation=tx.id;
 const command:TradeCommand={command_id:crypto.randomUUID(),expected_revision:"1",actor,trade_id:id,action:"match",network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({take:{},operation})};
 const saved:SavedCommand={id:command.command_id,status:"pending",signed:{command,signature:""}};
 await writeCommand(saved,()=>{});
 const submit={stage:"submit",protocol:"arket.market.v1",request:{signedArkTx:psbtString(tx)},funding:{member:{id,actor,generation},snapshot:trade}};
 const actions:string[]=[];
 const channel=serviceUnit(async(op,options)=>{
  if(op==="take")return Response.json({state:"prepared",otherWinner:false});
  if(op==="receipt")return Response.json({}, {status:404});
  assert.equal(op,"writer");
  const {command:writer}=JSON.parse(options.body as string);
  actions.push(writer.action);
  if(writer.action==="status")return Response.json({device:"",fence:"1",active_operation:"",expires_at:""});
  assert.equal(writer.action,"claim");
  assert.equal(writer.expected_fence,"1");
  if(competing)return Response.json({code:"writer_stale",message:"Another device claimed this fence."},{status:409});
  return Response.json({device:hex(ed25519.getPublicKey(device)),fence:"2",active_operation:"",expires_at:new Date(Date.now()+120000).toISOString()});
 });
 channel.grant=async()=>{};
 const resumed:string[]=[],stages:TradeProgress[]=[];
 const session=tradeSession({keys,device,standing:{},connection:{wallet:{},resume:async(id:string)=>{resumed.push(id);}},
  journal:{invalidateFinalize(){},operations:new Map(),saved:async()=>submit,phase:async()=>({record:{dispatch:{state:"attempted"}}}),observe:async()=>false},
  reservationsKnown:()=>true,progress(value:TradeProgress){stages.push(value);},access:async()=>channel} as unknown as Parameters<typeof tradeSession>[0]);
 try{
  await assert.rejects(session.action({trade,action:"match"}),competing?{code:"writer_stale"}:/Checking your saved contribution/);
  assert.deepEqual(stages.map(row=>!!row.funding),[false,true]);
  assert.ok(stages.every(row=>row.intent==="match"&&row.stage===tradeProgressText.match));
  assert.deepEqual(actions,["status","claim"]);
  assert.deepEqual(resumed,competing?[]:[operation]);
  assert.deepEqual(await read<SavedCommand>("commands",saved.id),saved);
 }finally{session.close();}
});

function listedTerms(f:Awaited<ReturnType<typeof withdrawalCryptoFixture>>){
  const {trade}=f,d=details(trade);
  delete d.outcome;
  d.makerConsent=renewalConsent(f,"buyer","draft",{policy:trade.policy_id,currency:trade.fiat_currency,
    paymentOptions:d.paymentOptions,reserve:d.reserve,publicDuration:d.publicDuration,latestMatchAt:d.latestMatchAt,
    directFunding:d.directFunding,generation:d.generation,person:d.maker,makerRole:trade.maker_role,principal:trade.maximum_sats,
    minimum:trade.minimum_sats,fiat:trade.maximum_fiat_minor,minimumFiat:d.minimumFiat,rate:d.rate});
  trade.details=JSON.stringify(d);
  return d;
}

async function syncListedOffer(f:Awaited<ReturnType<typeof withdrawalCryptoFixture>>,access:()=>Promise<ServiceAccess>,
  journal=new FinancialJournal(f.maker.accountID,f.maker.recovery)){
  const {maker,member,trade}=f;
  listedTerms(f);
  const {DefaultContractHandler,identityDescriptor}=await import("@arkade-os/sdk");
  const operatorPubkey=await f.operator.xOnlyPublicKey();
  await writeMember({...member,descriptor:await identityDescriptor(maker.bitcoin),params:DefaultContractHandler.serializeParams({
    pubKey:await maker.bitcoin.xOnlyPublicKey(),serverPubKey:operatorPubkey,csvTimelock:{type:"seconds",value:2048n}})});
  const wallet={...f.wallet,identity:maker.bitcoin,operatorPubkey,async signerForDescriptor(){return maker.bitcoin;},
    async advanceSigningDescriptorWatermark(){},async getContractManager(){return {async createContract(contract:unknown){return contract;}};}};
  const session=tradeSession({keys:maker,access,journal,standing:{},connection:{wallet},capture:()=>{}} as unknown as Parameters<typeof tradeSession>[0]);
  try{return await session.action({trade,action:"sync"});}
  finally{session.close();}
}

for(const code of ["revision_changed","trade_state","new revision","altered terms","wrong revision","wrong lock","unobserved"] as const)
test(`listed offer sync reconciles a lost publish reply (${code})`,async t=>{
  const f=await withdrawalCryptoFixture(),{maker,member,trade}=f,d=details(trade);
  const network={...walletNetwork};
  t.after(()=>{Object.assign(walletNetwork,network);f.close();});
  Object.assign(walletNetwork,{arbiter:d.arbiter,signer:"02"+d.operator,feeAddress:d.feeAddress});
  await writeMember(member);
  const calls:string[]=[];
  const channel=serviceUnit(async (operation,options)=>{
    calls.push(operation);
    if(operation==="command")throw new Error("Reply lost");
    if(code!=="revision_changed"&&code!=="trade_state"){
      const signed=JSON.parse(options.body as string),next={...trade,revision:String(BigInt(trade.revision)+(code==="wrong revision"?2n:1n))};
      if(code==="altered terms")next.details=JSON.stringify({...details(trade),reserve:d.reserve+3600});
      if(code==="wrong lock")next.details=JSON.stringify({...details(trade),locks:[{...d.locks[0],txid:"ef".repeat(32)}]});
      const signature=hex(await f.arbiter.signMessage(sha256(coordinatorRecoveryBytes(signed.recovery))));
      return Response.json({command_id:signed.command.command_id,trade:next},{headers:{"Arket-Recovery-Receipt":signature}});
    }
    return Response.json({code,message:"Offer already listed."},{status:409});
  });
  channel.grant=async()=>{};
  const access=async()=>channel;
  // A command receipt records the one revision committed by this command.
  const draft={...trade,state:"draft" as const};
  await assert.rejects(tradeCommands(maker,"01".repeat(32),{access}).post(draft,"publish",{locks:d.locks}),/Reply lost/);
  const slot=tradeCommandSlot({trade_id:draft.id,action:"publish",expected_revision:draft.revision,payload:JSON.stringify({locks:d.locks})});
  const pending=await read<SavedCommand>("commands",slot);
  assert.ok(pending?.transport);
  const journal=new FinancialJournal(maker.accountID,maker.recovery);
  let visible=code!=="unobserved";
  const observed=t.mock.method(journal,"observe",async (id:string)=>visible&&id===d.locks[0].txid);
  const sync=()=>syncListedOffer(f,access,journal);
  if(code==="altered terms")await assert.rejects(sync(),/signed escrow reserve differs/);
  else if(code==="unobserved")await assert.rejects(sync(),/Waiting to verify the saved deposit/);
  else if(code==="wrong revision"||code==="wrong lock")await assert.rejects(sync(),/offer receipt differs/);
  else{
    const updated=await sync();
    assert.equal(updated.state,"listed");
    assert.equal(BigInt(updated.revision),BigInt(trade.revision)+(code==="new revision"?1n:0n));
  }
  assert.deepEqual(calls,["command","receipt"]);
  const retained=await read<SavedCommand>("commands",slot);
  assert.equal(observed.mock.callCount(),code==="new revision"||code==="unobserved"?1:0);
  if(code==="new revision")assert.equal(retained?.status,"done");
  else assert.deepEqual(retained,code==="revision_changed"?{...pending,status:"rejected"}:pending);
  if(code==="unobserved"){
    visible=true;
    assert.equal((await sync()).state,"listed");
    const completed=await read<SavedCommand>("commands",slot);
    assert.equal(completed?.status,"done");
    assert.deepEqual(completed?.signed,pending.signed);
    assert.deepEqual(calls,["command","receipt","receipt"]);
  }
  if(code==="wrong lock"){
    // Even a previously retained result must match the original approval.
    const other={...trade,revision:String(BigInt(draft.revision)+1n),details:JSON.stringify({...d,locks:[]})};
    await writeCommand({...pending,status:"done",receipt:{command_id:pending.signed.command.command_id,trade:other}},()=>{});
    const owner=tradeCommands(maker,"01".repeat(32),{access,journal});
    await assert.rejects(owner.post(draft,"publish",{locks:d.locks}),/offer receipt differs/);
    assert.equal(observed.mock.callCount(),0);
    assert.deepEqual(calls,["command","receipt"]);
  }
});

for(const path of ["dispatch","receipt","newer trade","sync"] as const)
test(`a retryable withdrawal refusal clears only the attempt during ${path}`,async t=>{
  const f=await withdrawalCryptoFixture(),{maker,member,trade}=f;
  const network={...walletNetwork},d=details(trade);
  t.after(()=>{Object.assign(walletNetwork,network);f.close();});
  Object.assign(walletNetwork,{arbiter:d.arbiter,signer:"02"+d.operator,feeAddress:d.feeAddress});
  await writeMember(member);
  const payload={generation:d.generation,locks:d.locks,refresh:await signDisputeRefresh(maker,member,trade)};
  const calls:string[]=[];
  const channel=serviceUnit(async operation=>{
    calls.push(operation);
    if(operation==="command"&&path!=="dispatch")throw new Error("Reply lost");
    return Response.json({code:"trade_state",message:"Funding unavailable."},{status:409});
  });
  channel.grant=async()=>{};
  const access=async()=>channel;
  const open=()=>tradeCommands(maker,"01".repeat(32),{access});
  await assert.rejects(open().post(trade,"withdraw",payload),path==="dispatch"?/Funding unavailable/:/Reply lost/);
  const slot=tradeCommandSlot({trade_id:trade.id,action:"withdraw",expected_revision:trade.revision,payload:JSON.stringify(payload)});
  const original=await read<SavedCommand>("commands",slot);
  assert.ok(original);
  if(path!=="dispatch")assert.ok(original.transport);
  if(path==="newer trade"){
    const current={...trade,revision:String(BigInt(trade.revision)+1n)};
    assert.equal(await open().resumeBatchApproval(current,"withdraw"),undefined);
  }else if(path==="receipt"){
    await assert.rejects(open().resumeBatchApproval(trade,"withdraw"),/Funding unavailable/);
  }else if(path==="sync"){
    await syncListedOffer(f,access);
  }
  const retained=await read<SavedCommand>("commands",slot);
  assert.equal(retained?.status,"pending");
  assert.equal(retained.transport,undefined);
  assert.deepEqual(retained.signed,original.signed);
  assert.deepEqual(calls,path==="dispatch"?["command"]:["command","receipt"]);
});

for(const path of ["dispatch","receipt"] as const)
test(`an uncertain revision conflict during ${path} keeps the exact completion attempt`,async()=>{
  const keys=deriveKeys(newPhrase()),trade={id:crypto.randomUUID(),revision:"4",details:JSON.stringify({generation:crypto.randomUUID()})} as Trade;
  const calls:string[]=[];
  const channel=serviceUnit(async operation=>{
    calls.push(operation);
    if(operation==="command"&&path==="receipt")throw new Error("Reply lost");
    return Response.json({code:"revision_changed",message:"Unavailable."},{status:503});
  });
  channel.grant=async()=>{};
  const complete=()=>tradeCommands(keys,"01".repeat(32),{access:async()=>channel}).completeArk(trade,"ab".repeat(32));
  if(path==="receipt")await assert.rejects(complete(),/Reply lost/);
  await assert.rejects(complete(),{status:503,code:"revision_changed"});
  assert.deepEqual(calls,path==="dispatch"?["command"]:["command","receipt"]);
  const [saved]=(await all<SavedCommand>("commands")).filter(row=>row.signed.command.trade_id===trade.id);
  assert.equal(saved.status,"pending");
  assert.ok(saved.transport);
});

for(const stale of ["direct","receipt","newer trade"])
test(`a definitive ${stale} refusal retires the expired free renewal after an outage`,async t=>{
  const f=await disputeCryptoFixture();
  const {buyer,buyerMember,trade}=f,d=details(trade),prior=walletNetwork.arbiter;
  t.after(()=>{walletNetwork.arbiter=prior;f.close();});
  walletNetwork.arbiter=d.arbiter;
  await writeMember(buyerMember);
  const payload={generation:d.generation,locks:d.locks,dispute:d.dispute!.command.command_id,
    refresh:await signDisputeRefresh(buyer,buyerMember,trade)};
  let attempts=0;
  const channel=serviceUnit(async operation=>{
    if(operation==="challenge")return Response.json({nonce:"02".repeat(32)});
    if(operation==="authorize")return new Response(null,{status:204});
    if(operation==="command"){
      attempts++;
      if(stale!=="direct")throw new Error("Approval reply lost.");
    }else assert.equal(operation,"receipt");
    return Response.json({code:"renewal_expired",message:"Expired approval."},{status:409});
  });
  const open=()=>tradeCommands(buyer,"01".repeat(32),{access:async()=>channel});
  await assert.rejects(open().post(trade,"renew_escrow",payload),stale==="direct"?/Expired approval/:/Approval reply lost/);
  const current=stale==="newer trade"?{...trade,revision:String(BigInt(trade.revision)+1n)}:trade;
  const resume=()=>open().resumeBatchApproval(current,"renew_escrow");
  if(stale==="receipt")await assert.rejects(resume(),/Expired approval/);
  assert.equal(await resume(),undefined);
  assert.equal(await resume(),undefined);
  assert.equal(attempts,1);
});
