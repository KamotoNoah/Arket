import {test,expect} from "@playwright/test";
import {ArkAddress} from "@arkade-os/sdk";
import {loginFixtureAdmin} from "./amber-fixture";
import {runTradeJourney,tradeOptions,waitForTradeAccess} from "../../scripts/live-trade";
import {observeWallet,serviceRead,walletState} from "../../scripts/live-lightning";
import {confirmTradeAction,openSavedTrade,navigate} from "../../scripts/live-browser";
import {details} from "../src/trade/model";
import type {Trade} from "../src/protocol";
import type {components} from "../src/api.gen";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {receiveArkAddress,unlockWallet,createConnectedWallet,setupParticipants} from "./helpers";

test("dispute preparation requires dedicated runtime and profiles",()=>{
 const base=["--mutinynet-owner-authorized","--outcome=dispute-buyer","--stop-after-ruling"];
 expect(()=>tradeOptions(base)).toThrow(/dedicated/);
 expect(()=>tradeOptions([...base,"--profiles=/isolated/profiles","--url=http://127.0.0.1:8195"])).toThrow(/development default/);
 expect(()=>tradeOptions([...base,"--outcome=release","--profiles=/isolated/profiles","--url=http://127.0.0.1:8295"].filter(arg=>arg!=="--outcome=dispute-buyer"))).toThrow(/dispute outcome/);
 expect(tradeOptions([...base,"--profiles=/isolated/profiles","--url=http://127.0.0.1:8295"])).toMatchObject({stopAfterRuling:true,resume:false});
});

for(const makerRole of ["buyer","seller"] as const)for(const outcome of ["release","cancel","dispute-buyer","dispute-seller"] as const)
for(const stopAfterRuling of outcome===`dispute-${makerRole}`?[false,true]:[false])
for(const interruption of makerRole==="seller"&&outcome==="release"?["funding","pairing","observed"]:["none"])
test(`current live runner: ${makerRole} offer ${outcome}${stopAfterRuling?" prepare then resume":""}${interruption==="pairing"?" with a pending seller pairing":interruption==="observed"?" with observed contribution awaiting notification":""} without global setup`,async({browser})=>{
 test.setTimeout(outcome.startsWith("dispute")?150000:90000);
 const a=await relayFixture(),b=await relayFixture();a.rejectWrites=b.rejectWrites=true;a.disconnectOnRead=b.disconnectOnRead=true;
 const f=await boardingFixture({clockOffset:outcome.startsWith("dispute")?45-3*3600:undefined,recoveryRelays:[a.url,b.url]});
 const contexts=await Promise.all([browser.newContext(),browser.newContext()]),pages=await Promise.all(contexts.map(async context=>{await observeWallet(context);await context.route("https://**",route=>route.abort());return context.newPage();}));
 const administrative:string[]=[],results:Record<string,unknown>[]=[];
 const reopenWithoutDisplayHistory=async()=>{
   for(const context of contexts)await context.addInitScript(()=>{
    const held:(()=>void)[]=[];let released=false;const NativeWorker=Worker;
    (window as any).heldTradeHistory=()=>held.length;
    (window as any).releaseTradeHistory=()=>{released=true;for(const send of held.splice(0))send();};
    window.Worker=class extends NativeWorker{
     override postMessage(message:any,...transfer:any[]){
      if(!released&&message?.command?.method==="activity"){
       if(held.length>=4)throw Error("Fixture history hold exceeded its bound.");
       held.push(()=>super.postMessage(message,...transfer as [any]));return;
      }
      super.postMessage(message,...transfer as [any]);
     }
    };
   });
   for(const page of pages){
     await page.reload();await unlockWallet(page);await expect.poll(async()=>!!(await walletState(page)).connected).toBe(true);
     await navigate(page,"Home");await expect.poll(()=>page.evaluate(()=>(window as any).heldTradeHistory())).toBeGreaterThan(0);
     await navigate(page,"Market");
   }
 };
 try{
  await setupParticipants(pages,async page=>{
   await page.goto(f.url);await createConnectedWallet(page);
   await page.getByRole("button",{name:"Receive",exact:true}).click();
   const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await f.fundVirtual(ArkAddress.decode(address).pkScript,250000);
   await expect(page.locator("[data-wallet-balance]")).toContainText("250,000");await navigate(page,"Market");
  });
  const settlements:components["schemas"]["WriterExecution"][]=[];
  f.serviceHook(async(request,phase)=>{
   if(phase!=="request")return;
   if(request.operation==="writer"&&!JSON.parse(request.payload).command?.scope?.trade_id)administrative.push("writer");
   if(request.operation==="execute"){
    const execution=JSON.parse(request.payload);
    if(execution.preparation)settlements.push(execution);
   }
  });
  const config=await f.configuration();
  const options={adminURL:f.adminURL,arkURL:config.arkURL,makerRole,outcome,adminLogin:(page:typeof pages[number])=>loginFixtureAdmin(page,f.arbiterKey),stopAfterRuling};
  // Reopen an actually published offer: the runner must continue that trade,
  // rather than replaying its deposit or requiring the retired account lease.
  if(makerRole==="buyer"&&outcome==="release"){
   await expect(runTradeJourney(pages[0],pages[1],options,value=>{if(value.step==="publish"&&value.outcome==="observed")throw new Error("fixture stop after publication");})).rejects.toThrow("fixture stop after publication");
   expect(f.calls.submitArk).toBe(1);
   for(const page of pages){await page.reload();await unlockWallet(page);await navigate(page,"Market");}
   await runTradeJourney(pages[0],pages[1],{...options,resume:true},value=>results.push(value));
  }else if(interruption==="pairing"){
   // Interrupt the signed finalization after submission, before it reaches Ark.
   const original=f.serviceRelay.beforeMessage!,service=(await(await fetch(f.url+"/service.json")).json()).service,held=new Map<string,import("nostr-tools/pure").Event>();let hold=false,pairing=false,blocked="";
   const stop=f.serviceHook(async(request,phase)=>{
    if(phase==="request"&&pairing&&request.operation==="execute"){
     const {authorization,completion}=JSON.parse(request.payload);
     if(authorization.command.phase==="finalize"){
      blocked=JSON.parse(completion.command.payload).operation;
      return false;
     }
    }
    if(request.operation!=="command")return;
    const command=JSON.parse(request.payload).command;
    if(phase==="request"&&command.action==="pair_bond"){pairing=true;hold=true;}
   });
   f.serviceRelay.beforeMessage=async message=>{
    const allowed=await original(message);
    if(hold&&message[0]==="EVENT"&&(message[1] as import("nostr-tools/pure").Event).tags.find(tag=>tag[0]==="p")?.[1]!==service){
     const event=message[1] as import("nostr-tools/pure").Event;held.set(event.id,event);
     if(held.size>96||[...held.values()].reduce((sum,event)=>sum+JSON.stringify(event).length,0)>2*1024*1024)throw Error("Fixture reply hold exceeded its bound");return false;
    }return allowed;
   };
   await expect(runTradeJourney(pages[0],pages[1],options,value=>{if(value.step==="match and contribution"&&value.outcome==="observed")throw Error("fixture stop after match");})).rejects.toThrow("fixture stop after match");
   await confirmTradeAction(pages[1],/^Lock [0-9,]+ sats$/);
   await expect.poll(()=>pairing).toBe(true);
   hold=false;for(const event of held.values())f.serviceRelay.publish(event);held.clear();f.serviceRelay.beforeMessage=original;
   await expect.poll(async()=>!!(await walletState(pages[1])).financialRecovery?.pending?.id).toBe(true);
   const pairingOperation=(await walletState(pages[1])).financialRecovery!.pending!.id;
   await expect.poll(()=>f.calls.submitArk,{timeout:30000}).toBe(3);
   await expect.poll(()=>blocked,{timeout:15000}).toBe(pairingOperation);
   expect(f.calls.finalizeArk).toBe(2);
   const before=await serviceRead<{trades:Trade[]}>(pages[1],"snapshot",{listed:false}),trade=before.trades.find(trade=>trade.state==="matched")!;
   expect(details(trade).outcome).toBe("pairing");expect(details(trade).locks).toHaveLength(2);
   await reopenWithoutDisplayHistory();
   const additionalAdmissions:string[]=[];
   const stopAdmission=f.serviceHook(async(request,phase)=>{
    if(phase!=="request"||request.operation!=="command")return;
    const {command}=JSON.parse(request.payload);
    if(command.trade_id===trade.id&&["funding","pair_bond"].includes(command.action))additionalAdmissions.push(command.action);
   });
   stop();
   await openSavedTrade(pages[1],trade.id);
   await expect.poll(async()=>details(await f.trade(trade.id)).makerBondPaired,{timeout:30000}).toBe(true);
   await expect.poll(async()=>(await walletState(pages[1])).availableSats,{timeout:30000}).toBe(String(250000-Number(trade.maker_bond_sats)-Number(trade.principal_sats)));
   for(const page of pages)await page.evaluate(()=>(window as any).releaseTradeHistory());
   await runTradeJourney(pages[0],pages[1],{...options,resume:true},value=>results.push(value));
   stopAdmission();
   const locks=details(await f.trade(trade.id)).locks;
   expect(locks.find(lock=>lock.role==="maker_bond")?.txid).toBe(pairingOperation);
   expect(locks[0].value).toBe(Number(trade.maker_bond_sats)+Number(trade.principal_sats));
   expect(additionalAdmissions).toEqual([]);
  }else if(interruption==="observed"){
   await expect(runTradeJourney(pages[0],pages[1],options,value=>{if(value.phase==="sale principal"&&value.status==="starting")throw Error("fixture stop before principal");})).rejects.toThrow("fixture stop before principal");
   // Ark indexes the payment but loses its acknowledgement. Only the wallet's
   // exact output observation can now retry the signed completion.
   f.loseArkFinalizeReply();
   let conditional="",fallback="";
   const stop=f.serviceHook(async(request,phase)=>{
    if(phase!=="request")return;
    if(request.operation==="execute"){
     const execution=JSON.parse(request.payload);
     if(execution.authorization.command.phase==="finalize")conditional=JSON.stringify(execution.completion);
    }
    if(request.operation!=="command")return;
    const signed=JSON.parse(request.payload);
    if(signed.command.action==="complete"){
     fallback=JSON.stringify(signed);
     await f.fulfillService(request,503,{code:"fixture_unavailable",message:"Fixture observed contribution notification unavailable."});return false;
    }
   });
   await confirmTradeAction(pages[1],/^Lock [0-9,]+ sats$/);
   await expect(pages[1].getByRole("alert")).toContainText("The trade service is temporarily unavailable. Check progress before trying again.");
   await expect(pages[1].getByRole("alert")).not.toContainText("Fixture observed contribution notification unavailable");
   expect(conditional).toBeTruthy();expect(fallback).toBe(conditional);
   const saved=await serviceRead<{trades:Trade[]}>(pages[1],"snapshot",{listed:false}),trade=saved.trades.find(trade=>trade.state==="matched")!;
   const operation=JSON.parse(details(trade).pairingConsent!.command.payload).operation;expect(operation).toBeTruthy();
   expect(details(trade).locks).toHaveLength(2);expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(3);
   // Keep notification refused until both old workers are gone. The durable
   // observed receipt is deliberately absent from reservation-only startup.
   await reopenWithoutDisplayHistory();
   stop();
   await openSavedTrade(pages[1],trade.id);
   await expect.poll(async()=>details(await f.trade(trade.id)).makerBondPaired,{timeout:30000}).toBe(true);
   expect(details(await f.trade(trade.id)).locks.find(lock=>lock.role==="maker_bond")?.txid).toBe(operation);
   expect(f.calls.submitArk).toBe(3);expect(f.calls.finalizeArk).toBe(3);
   for(const page of pages)await page.evaluate(()=>(window as any).releaseTradeHistory());
   await runTradeJourney(pages[0],pages[1],{...options,resume:true},value=>results.push(value));
  }else if(interruption==="funding"){
   await expect(runTradeJourney(pages[0],pages[1],options,value=>{if(value.phase==="sale principal"&&value.status==="starting")throw Error("fixture stop before principal");})).rejects.toThrow("fixture stop before principal");
   // A pairing command persists the exact spend before provider dispatch.
   let operation:string|undefined;
   const stop=f.serviceHook(async(request,phase)=>{
    if(phase==="request"&&request.operation==="command"){
     const signed=JSON.parse(request.payload);
     if(signed.command.action==="pair_bond"){
      operation=JSON.parse(JSON.parse(signed.command.payload).pairingConsent.command.payload).operation;
      await f.fulfillService(request,503,{code:"fixture_unavailable",message:"Fixture contribution reservation unavailable."});return false;
     }
    }
   });
   await confirmTradeAction(pages[1],/^Lock [0-9,]+ sats$/);
   await expect(pages[1].getByRole("alert")).toContainText("The trade service is temporarily unavailable. Check progress before trying again.");
   await expect(pages[1].getByRole("alert")).not.toContainText("Fixture contribution reservation unavailable");
   expect(operation).toBeTruthy();
   expect(f.calls.submitArk).toBe(2);stop();
   for(const page of pages){await page.reload();await unlockWallet(page);await navigate(page,"Market");}
   await waitForTradeAccess(pages[1]);
   await expect.poll(async()=>!!(await walletState(pages[1])).ordinaryCheckNeeded).toBe(false);
   const saved=await serviceRead<{trades:Trade[]}>(pages[1],"snapshot",{listed:false}),trade=saved.trades.find(trade=>!["completed","resolved","refunded","withdrawn"].includes(trade.state))!;
   expect(trade).toBeTruthy();
   await openSavedTrade(pages[1],trade.id);
   const retry=pages[1].getByRole("button",{name:"Continue saved action",exact:true});if(await retry.isVisible())await retry.click();
   await expect.poll(async()=>details(await f.trade(trade.id)).makerBondPaired,{timeout:30000}).toBe(true);
   expect(details(await f.trade(trade.id)).locks.find(lock=>lock.role==="maker_bond")?.txid).toBe(operation);
   await expect.poll(async()=>(await walletState(pages[1])).availableSats,{timeout:30000}).toBe(String(250000-Number(trade.maker_bond_sats)-Number(trade.principal_sats)));
   await runTradeJourney(pages[0],pages[1],{...options,resume:true},value=>results.push(value));
  }else if(stopAfterRuling){
   await runTradeJourney(pages[0],pages[1],{...options,stopAfterRuling:false,stopBeforeReview:true},value=>results.push(value));
   const waiting=results.at(-1)!;
   expect(waiting).toMatchObject({status:"funded dispute awaiting review",renewalNeeded:false});
   expect(waiting.locks).toHaveLength(2);
   expect(details(await f.trade(waiting.trade as string)).ruling).toBeUndefined();
   expect(f.calls.register).toBe(0);
   for(const page of pages){await page.reload();await unlockWallet(page);await navigate(page,"Market");}
   await runTradeJourney(pages[0],pages[1],{...options,resume:true},value=>results.push(value));
  }else await runTradeJourney(pages[0],pages[1],options,value=>results.push(value));
  if(stopAfterRuling){
   const prepared=results.at(-1)!;
   expect(prepared).toMatchObject({status:"funded dispute retained for Bitcoin acceptance",makerRole,approvers:makerRole,executorSelected:false,settlementSubmitted:false,bitcoinExecutionEnabled:false});
   const saved=await serviceRead<Trade>(pages[0],"trade",{id:prepared.trade as string}),before={...f.calls};
   expect(saved.state).toBe("disputed");expect(Object.keys(details(saved).rulingConsents??{})).toHaveLength(0);expect(details(saved).bitcoin).toBeUndefined();
   expect(f.calls.submitArk).toBe(3);
   for(const page of pages){await page.reload();await unlockWallet(page);await navigate(page,"Market");}
   await runTradeJourney(pages[0],pages[1],{...options,resume:true},value=>results.push(value));
   expect(results.at(-1)).toMatchObject({...prepared,resumed:true,samples:[]});
   expect(f.calls.submitArk).toBe(before.submitArk);expect(f.calls.finalizeArk).toBe(before.finalizeArk);
   // This is an explicit second mode, not automatic preparation or Bitcoin
   // acceptance: finish through Ark only after proving the retained stop point.
   await runTradeJourney(pages[0],pages[1],{...options,resume:true,stopAfterRuling:false},value=>results.push(value));
  }
  expect(results.at(-1)).toMatchObject({status:"financial outcome observed",makerRole,outcome,tradeState:outcome==="release"?"completed":outcome==="cancel"?"refunded":"resolved"});
  const settlement=settlements[0];
  expect(settlement?.authorization.command.phase).toBe("finalize");
  const prepare=settlement.preparation!.command,complete=settlement.completion!.command;
  expect(prepare.action).toBe("prepared");expect(complete.action).toBe("complete");
  expect(JSON.parse(complete.payload).operation).toBe(settlement.authorization.command.operation_id);
  expect(new Set(settlements.map(execution=>execution.completion?.command.command_id)).size).toBe(1);
  expect(f.serviceCalls.filter(call=>call.operation==="command"&&(call.action==="prepared"||call.command===complete.command_id))).toEqual([]);
  expect((await f.commandResult(complete)).trade.state).toBe(results.at(-1)!.tradeState);
  await expect(runTradeJourney(pages[0],pages[1],{...options,resume:true},()=>{})).rejects.toThrow(/No unfinished trade/);
  // Publication, taker contribution, maker pairing and settlement.
   expect(f.calls.submitArk).toBe(4);expect(f.calls.finalizeArk).toBe(f.calls.submitArk);expect(administrative).toEqual([]);
 }finally{await Promise.all(contexts.map(context=>context.close()));await f.close();await a.close();await b.close();}
});
