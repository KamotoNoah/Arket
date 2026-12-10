import {receiveArkAddress} from "./helpers";
import {test,expect} from "@playwright/test";
import {boardingFixture} from "./boarding-fixture";
import {tradeCryptoFixture} from "./trade-fixture";
import {CoordinatorChannel,channelSessionBytes,serviceAttemptEvents} from "../src/service";
import {SingleKey} from "@arkade-os/sdk";
import {signTrade} from "../src/wallet/keys";
import {tradeCommandBytes,type SignedTradeCommand} from "../src/trade/model";
import {NETWORK,COORDINATOR} from "../src/protocol";
import type {TradeUpdate,TradeUpdatePage} from "../src/trade/update-view";

test("service channel: commit, lost reply, restart, fresh session, original receipt and cursor catch-up",async()=>{
 test.setTimeout(45000);
 const operator=SingleKey.fromRandomBytes(),network=await boardingFixture({operator}),f=await tradeCryptoFixture("buyer",undefined,undefined,SingleKey.fromPrivateKey(network.arbiterKey.slice()),true,operator);
 const connection=await(await fetch(network.url+"/service.json")).json();let channel=new CoordinatorChannel(connection);
 const authenticate=async()=>{const proof=await channel.call<{nonce:string}>("challenge");const session=await channel.call<{token:string}>("authenticate",{nonce:proof.nonce,public_key:f.buyerMember.actor,signature:signTrade(channelSessionBytes(proof.nonce,f.buyerMember.actor,channel.publicKey),f.buyer,f.trade.id)});channel.session=session.token;};
 let stopWatch:(()=>void)|undefined;
 try{
  f.trade.state="funded";await network.installTrade(f.trade,{fundOutputs:false});await authenticate();
  const initial=await channel.call<{cursor:string}>("snapshot",{listed:false});
  const command:SignedTradeCommand["command"]={command_id:crypto.randomUUID(),action:"paid" as const,actor:f.buyerMember.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,network:NETWORK,coordinator:COORDINATOR,payload:"{}"};
  const signed:SignedTradeCommand={command,signature:signTrade(tradeCommandBytes(command),f.buyer,f.trade.id)};
  let stopped=false;
  const release=network.serviceHook(async(request,phase)=>{if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.command_id===command.command_id){if(stopped)return false;const outcome=await network.commandResult(command);expect({code:outcome.code,message:outcome.message,state:outcome.trade?.state}).toMatchObject({state:"payment_sent"});await network.pauseService();stopped=true;return false;}});
  const attempt=channel.prepare("command",signed);
  await expect(channel.send(attempt,AbortSignal.timeout(2000))).rejects.toThrow();expect(stopped).toBe(true);
  const accepted=await network.trade(f.trade.id);expect(accepted.state).toBe("payment_sent");
  const oldEvents=Array.from(serviceAttemptEvents(attempt,channel.secret)),oldToken=channel.session;channel.close();await network.resumeService();release();
  channel=new CoordinatorChannel(connection);channel.session=oldToken;
  await expect(channel.call("snapshot",{listed:false})).rejects.toThrow(/session/i);
  channel.session=undefined;await authenticate();
  const receipt=await channel.call<{command_id:string;trade:{revision:string}}>("receipt",signed);
  expect(receipt.command_id).toBe(command.command_id);expect(receipt.trade.revision).toBe(accepted.revision);
  // Replaying original encrypted bytes through another connection repeats no
  // effect. Session renewal never changes the inner signed command or digest.
  await Promise.allSettled(oldEvents.flatMap(event=>channel.pool.publish(connection.relays,event,{maxWait:2000})));
  const changes:TradeUpdate[]=[];
  stopWatch=channel.observe(initial.cursor,change=>{if(change.update)changes.push(change.update);},()=>{});
  await expect.poll(()=>changes).toMatchObject([{trade_id:f.trade.id,action:"paid",source:"you",state:"payment_sent",viewer_role:"buyer"}]);
  const history=await channel.call<TradeUpdatePage>("changes",{history:true});
  const heads=await channel.call<TradeUpdatePage>("changes",{heads:[f.trade.id]});
  expect(history.updates).toEqual(changes);
  expect(heads.updates).toEqual(changes);
  expect((await network.trade(f.trade.id)).revision).toBe(accepted.revision);
  const reads=network.serviceCalls.filter(r=>r.operation==="changes").length;
  network.disconnectServiceRelay();
  await expect.poll(()=>network.serviceCalls.filter(r=>r.operation==="changes").length,{timeout:12000}).toBeGreaterThan(reads);
  expect(changes).toHaveLength(1);
  expect((await network.trade(f.trade.id)).revision).toBe(accepted.revision);
 }finally{stopWatch?.();channel.close();f.close();await network.close();}
});


// These checks use the real browser worker, session owner and Go service.
for(const interruption of ["silent cursor reply loss","expired session on reconnect","stalled secondary route"] as const)
test(`service channel UI recovers from ${interruption} without reload`,async({browser})=>{
 test.setTimeout(60000);
 const {createWallet,navigate}=await import("./helpers");
 const {relayFixture}=await import("./relay-fixture"),secondary=await relayFixture({stallHandshake:interruption==="stalled secondary route"});
 const f=await boardingFixture(interruption==="stalled secondary route"?{extraServiceRelays:[secondary.url]}:{}),context=await browser.newContext(),page=await context.newPage();
 await context.addInitScript(()=>{
  const scope=window as typeof window&{serviceStates?:{code?:string;failed:boolean}[]};scope.serviceStates=[];
  const Original=Worker;
  window.Worker=class extends Original{constructor(...args:ConstructorParameters<typeof Worker>){super(...args);this.addEventListener("message",({data})=>{if(data.serviceEvent&&!data.serviceEvent.change)scope.serviceStates!.push({code:data.serviceEvent.code,failed:!!data.serviceEvent.error});});}};
 });
 const reads:{id:string;after:string}[]=[];
 let dropped:string|undefined;
 f.serviceHook(async(request,phase)=>{
  if(request.operation!=="changes")return;
  if(phase==="request"){
   reads.push({id:request.id,after:JSON.parse(request.payload).after});
   if(interruption==="silent cursor reply loss")dropped??=request.id;
  }
  if(interruption==="silent cursor reply loss"&&phase==="reply"&&request.id===dropped)return false;
 });
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Market");
  await expect.poll(()=>reads.length).toBeGreaterThan(0);
  if(interruption==="silent cursor reply loss"){
   await expect.poll(()=>reads.some(read=>read.id!==dropped),{timeout:30000}).toBe(true);
   expect(reads.find(read=>read.id!==dropped)!.after).toBe(reads[0]!.after);
  }else if(interruption==="stalled secondary route"){
   await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
   secondary.resumeHandshakes();
   await expect.poll(()=>secondary.connections).toBeGreaterThanOrEqual(2);
   // The catch-up may finish through either relay. Count completed cursor
   // reads at the worker, where both routes deliver their result.
   const completed=()=>page.evaluate(()=>(window as typeof window&{serviceStates:{failed:boolean}[]}).serviceStates.filter(state=>!state.failed).length);
   const before=await completed();f.disconnectServiceRelay();
   await expect.poll(completed,{timeout:15000}).toBeGreaterThan(before);
  }else{
   await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
   const logins=f.serviceCalls.filter(call=>call.operation==="authenticate").length;
   expect(await f.expireSessions()).toBeGreaterThan(0);f.disconnectServiceRelay();
   await expect.poll(()=>f.serviceCalls.filter(call=>call.operation==="authenticate").length,{timeout:20000}).toBeGreaterThan(logins);
  }
  await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true",{timeout:30000});
  await expect(page.getByRole("heading",{name:"Buy & sell Bitcoin",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Lock wallet",exact:true}).click();
  await expect(page.getByLabel("Wallet password",{exact:true})).toBeVisible();
  await page.waitForTimeout(100);
  const stopped=reads.length;f.disconnectServiceRelay();
  await page.waitForTimeout(1500);expect(reads.length).toBe(stopped);
  expect(f.calls.submitArk).toBe(0);
 }finally{
 console.info(JSON.stringify({fixture:interruption,operations:f.serviceCalls.reduce((counts,call)=>({...counts,[call.operation]:(counts[call.operation]??0)+1}),{} as Record<string,number>),states:await page.evaluate(()=>(window as typeof window&{serviceStates:unknown[]}).serviceStates)}));
 await context.close();await f.close();await secondary.close();
 }
});

test("service channel UI resumes a silent established route without reload or financial replay",async({browser})=>{
 test.setTimeout(30000);
 const {createWallet,navigate}=await import("./helpers"),f=await boardingFixture(),context=await browser.newContext(),page=await context.newPage();
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Market");
  await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
  const reads=f.serviceCalls.filter(call=>call.operation==="changes").length,connections=f.serviceRelay.connections;
  const original=f.serviceRelay.beforeMessage;let suppressed=0;
  // Established-path black hole: a new socket is necessary for progress.
  f.serviceRelay.beforeMessage=async message=>{
   if(f.serviceRelay.connections===connections){suppressed++;return false;}
   return original?.(message);
  };
  const began=performance.now();
  await page.evaluate(()=>{
   let visibility="hidden";Object.defineProperty(document,"visibilityState",{configurable:true,get:()=>visibility});
   document.dispatchEvent(new Event("visibilitychange"));visibility="visible";document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("focus"));
  });
  await expect.poll(()=>f.serviceCalls.filter(call=>call.operation==="changes").length,{timeout:15000}).toBeGreaterThan(reads);
  expect(suppressed).toBeGreaterThan(0);expect(f.serviceRelay.connections).toBeGreaterThan(connections);
  await expect(page.locator("[data-application]")).toHaveAttribute("data-coordinator-connected","true");
  expect(f.calls.submitArk).toBe(0);expect(f.calls.finalizeArk).toBe(0);
  console.info(JSON.stringify({fixture:"browser established silence",recoveryMs:Math.round(performance.now()-began),reconnected:true,financialSubmissions:0}));
 }finally{await context.close();await f.close();}
});

test("stock relay: browser reopen reconciles an accepted command after lost reply and service restart",async({browser})=>{
 test.skip(!process.env.ARKET_SERVICE_RELAYS,"stock relay required");test.setTimeout(180000);
 const native=process.env.ARKET_SERVICE_RELAYS!.split(",")[0]!;
 const {ArkAddress}=await import("@arkade-os/sdk");
 const {createWallet,navigate,prepareOfferReview,confirmOffer,confirmTradeAction,unlockWallet}=await import("./helpers");
 const {openService,ServiceAssembly,digest,replyToken}=await import("../src/service");
 const {WebSocket,WebSocketServer}=await import("ws"),{once}=await import("node:events");
 const f=await boardingFixture({extraServiceRelays:[native]}),context=await browser.newContext();let page=await context.newPage();
 const assembly=new ServiceAssembly(),sockets=new Set<InstanceType<typeof WebSocket>>(),commands:{id:string;digest:string;reply:string}[]=[],receipts:typeof commands=[];
 let drop=false,routed=0,droppedReplies=0;const blocked=new Set<string>();
 // Playwright does not intercept worker WebSockets. Forward frames without
 // storing/acknowledging anything: stock strfry still owns every relay effect.
 const proxy=new WebSocketServer({host:"127.0.0.1",port:0});await once(proxy,"listening");
 proxy.on("connection",socket=>{
  routed++;const upstream=new WebSocket(native),queued:string[]=[];sockets.add(socket);sockets.add(upstream);
  const close=()=>{socket.terminate();upstream.terminate();sockets.delete(socket);sockets.delete(upstream);};
  socket.on("close",close);upstream.on("close",close);socket.on("error",close);upstream.on("error",close);
  upstream.on("open",()=>{for(const message of queued)upstream.send(message);queued.length=0;});
  socket.on("message",raw=>{
   const message=raw.toString();
   const frame=JSON.parse(String(message));
   if(frame[0]==="EVENT"){
    const opened=openService(frame[1],f.arbiterKey);
    if(opened){const request=assembly.add(opened.author,opened.part) as import("../src/service").ServiceRequest|undefined;
     if(request&&["command","receipt"].includes(request.operation)&&JSON.parse(request.payload).command?.action==="pause"){
      (request.operation==="command"?commands:receipts).push({id:request.id,digest:digest(request.payload),reply:request.reply});
      if(drop&&request.operation==="command")blocked.add(replyToken(request.id,0));
     }
    }
   }
   if(upstream.readyState===WebSocket.OPEN)upstream.send(message);
   else if(queued.length<32)queued.push(message);else close();
  });
  upstream.on("message",raw=>{
   const message=raw.toString(),frame=JSON.parse(message);
   if(frame[0]==="EVENT"&&frame[2].tags.some((tag:string[])=>tag[0]==="X"&&blocked.has(tag[1]!))){droppedReplies++;return;}
   if(socket.readyState===WebSocket.OPEN)socket.send(message);
  });
 });
 await context.route("**/service.json",async route=>{const response=await route.fetch(),config=await response.json();await route.fulfill({response,json:{...config,relays:[`ws://127.0.0.1:${(proxy.address() as {port:number}).port}`]}});});
 try{
  await page.goto(f.url);await createWallet(page);await navigate(page,"Home");
  await page.getByRole("button",{name:"Receive",exact:true}).click();const address=receiveArkAddress((await page.locator("[data-receive-code]").textContent())!);await page.keyboard.press("Escape");
  await f.fundVirtual(ArkAddress.decode(address).pkScript,100000,1200);await expect(page.locator("[data-wallet-balance]")).toContainText("100,000");
  await navigate(page,"Market");await page.locator("header.page-title").getByRole("button",{name:"Create offer",exact:true}).click();await prepareOfferReview(page,{role:"buyer"});await confirmOffer(page);await confirmTradeAction(page,"Lock 5,000 sats and publish offer");
  const room=page.locator("[data-trade-state]");await expect(room).toHaveAttribute("data-trade-state","listed",{timeout:30000});const id=(await room.getAttribute("data-trade-id"))!;
  const effects={submit:f.calls.submitArk,finalize:f.calls.finalizeArk};
  drop=true;await page.getByRole("button",{name:"Pause offer",exact:true}).click();
  await expect.poll(async()=>(await f.trade(id)).state).toBe("paused");
  await expect.poll(()=>droppedReplies).toBeGreaterThan(0);
  expect(routed).toBeGreaterThan(0);expect(commands).toHaveLength(1);
  const committed=await f.trade(id);await f.pauseService();
  for(const socket of sockets)socket.terminate();
  await page.close();await f.resumeService();drop=false;blocked.clear();
  page=await context.newPage();await page.goto(f.url);await unlockWallet(page);await navigate(page,"Trades");
  const own=page.locator(`[data-owned-offer="${id}"]`);
  await expect(own).toContainText("Paused · Hidden from the market");
  await own.getByRole("button",{name:"Check saved result",exact:true}).click();
  await expect(own.getByRole("button",{name:"Resume offer",exact:true})).toBeVisible();
  expect(receipts.length).toBeGreaterThan(0);expect(receipts.at(-1)!.reply).not.toBe(commands[0]!.reply);
  expect(receipts.at(-1)!.digest).toBe(commands[0]!.digest);expect(commands).toHaveLength(1);
  expect((await f.trade(id)).revision).toBe(committed.revision);expect({submit:f.calls.submitArk,finalize:f.calls.finalizeArk}).toEqual(effects);
 }finally{console.info(JSON.stringify({fixture:"stock browser reopen",routed,droppedReplies,commandRequests:commands.length,receiptRequests:receipts.length,submit:f.calls.submitArk,finalize:f.calls.finalizeArk}));await context.close();for(const socket of sockets)socket.terminate();await new Promise<void>(resolve=>proxy.close(()=>resolve()));await f.close();}
});
