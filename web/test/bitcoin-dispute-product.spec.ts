import {loginFixtureAdmin} from "./amber-fixture";
import {contributionRoles} from "../src/trade/terms";
import "fake-indexeddb/auto";
import {test,expect,type Page} from "@playwright/test";
import {readFile} from "node:fs/promises";
import {OnchainWallet,SingleKey,Transaction,getNetwork} from "@arkade-os/sdk";
import {bitcoinCoreFixture} from "./bitcoin-core-fixture";
import {bitcoinDisputeFixture} from "./bitcoin-dispute-fixture";
import {boardingFixture} from "./boarding-fixture";
import {relayFixture} from "./relay-fixture";
import {RecoveryReplicas} from "../src/wallet/recovery";
import {queueRecovery,localRecovery} from "../src/wallet/recovery-store";
import {checkpointTrade, details, payoutTemplate} from "../src/trade/model";
import {arkOnly} from "../src/wallet/ark";
import {hex} from "../src/protocol";
import {psbtString} from "../src/wallet/psbt";
import {restoreWallet,configureRecovery,openSavedTrade,openDisclosure} from "./helpers";
import {uiCapture} from "./ui-review";

import {observeWallet} from "../../scripts/live-lightning";

await import(new URL("../public/wasm_exec.js",import.meta.url).href);
const go=new (globalThis as any).Go();void go.run((await WebAssembly.instantiate(await readFile(new URL("../public/exit-verify.wasm",import.meta.url)),go.importObject)).instance);
const bytes=(value:string)=>Uint8Array.from(Buffer.from(value,"hex"));

for(const executor of ["buyer","seller"] as const)test(`isolated browser-to-Go Bitcoin dispute ${executor}: exact fees, ancestors, lost replies and fresh restore`,async({browser})=>{
 test.setTimeout(240000);
 const node=await bitcoinCoreFixture();test.skip(!node,"Pinned isolated Core is not configured.");if(!node)return;
 const relays=[await relayFixture(),await relayFixture()],replicas=new RecoveryReplicas(relays.map(relay=>relay.url)),operator=SingleKey.fromRandomBytes();
 const known=new Map<string,Transaction>(),broadcasts:string[][]=[];let feeRate=1;
 const read=async(id:string)=>{try{return await node.rpc("getrawtransaction",id,true);}catch(error){if(/No such mempool/.test(String(error)))return;throw error;}};
 const block=async(hash:string)=>{const b=await node.rpc("getblockheader",hash);return {id:hash,height:b.height,previousblockhash:b.previousblockhash,mediantime:b.mediantime,timestamp:b.time};};
 const status=async(id:string)=>{const tx=await read(id);if(!tx)return;return tx.confirmations?{confirmed:true,block_hash:tx.blockhash,block_height:(await block(tx.blockhash)).height,block_time:(await block(tx.blockhash)).timestamp}:{confirmed:false};};
 const network=await boardingFixture({operator,bitcoinDisputes:true,recoveryRelays:relays.map(relay=>relay.url),bitcoinHandler:async(request,response)=>{
  const url=new URL(request.url!,"http://fixture.invalid"),path=url.pathname;
  const json=(value:unknown)=>{response.setHeader("Content-Type","application/json");response.end(JSON.stringify(value));return true;};
  if(path==="/api/fee-estimates")return json({"1":feeRate});
  if(path==="/api/blocks/tip/hash"){response.end((await node.rpc("getblockchaininfo")).bestblockhash);return true;}
  if(path.startsWith("/api/block-height/")){response.end(await node.rpc("getblockhash",Number(path.split("/").at(-1))));return true;}
  if(path==="/api/blocks")return json([await block((await node.rpc("getblockchaininfo")).bestblockhash)]);
  if(path.startsWith("/api/block/"))return json(await block(path.split("/").at(-1)!));
  if(request.method==="POST"){
   const data:Buffer[]=[];for await(const chunk of request)data.push(chunk);const body=Buffer.concat(data).toString(),raws=path.endsWith("/package")?JSON.parse(body):[body];
   const result=raws.length===2?await node.rpc("submitpackage",raws):await node.rpc("sendrawtransaction",raws[0]);
   if(raws.length===2&&result.package_msg!=="success")throw new Error("Core rejected the exact fixture package");
   for(const raw of raws){const tx=Transaction.fromRaw(bytes(raw));known.set(tx.id,tx);}broadcasts.push(raws);
   return raws.length===2?json(result):(response.end(Transaction.fromRaw(bytes(raws[0])).id),true);
  }
  const address=/^\/api\/address\/([^/]+)\/utxo$/.exec(path);
  if(address){
   const script=new Transaction();script.addOutputAddress(address[1],1n,getNetwork("mutinynet"));const pk=hex(script.getOutput(0).script!),coins=[];
   for(const [id,tx]of known)for(let i=0;i<tx.outputsLength;i++)if(hex(tx.getOutput(i).script!)===pk){const output=await node.rpc("gettxout",id,i,true);if(output)coins.push({txid:id,vout:i,value:Number(tx.getOutput(i).amount!),status:await status(id)});}
   return json(coins);
  }
  if(path.endsWith("/txs"))return json([]);
  const tx=/^\/api\/tx\/([a-f0-9]{64})(\/hex|\/status|\/outspends)?$/.exec(path);
  if(tx){
   const value=await read(tx[1]);if(!value){response.statusCode=404;response.end("not found");return true;}
   if(tx[2]==="/hex"){response.end(value.hex);return true;}
   if(tx[2]==="/outspends"){
    const spends=[];for(let i=0;i<value.vout.length;i++){
     if(await node.rpc("gettxout",tx[1],i,true)){spends.push({spent:false});continue;}
     let spender:string|undefined;
     for(const [id,candidate]of known)if(Array.from({length:candidate.inputsLength},(_,j)=>candidate.getInput(j)).some(input=>hex(input.txid!)===tx[1]&&input.index===i)&&await read(id)){spender=id;break;}
     if(!spender)throw new Error("Unknown spent fixture input");spends.push({spent:true,txid:spender,status:await status(spender)});
    }return json(spends);
   }
   return json(tx[2]==="/status"?await status(tx[1]):{txid:tx[1],status:await status(tx[1])});
  }
  return false;
 }});
 let context=await browser.newContext({viewport:{width:executor==="buyer"?1440:390,height:executor==="buyer"?900:844},reducedMotion:"reduce"}),page=await context.newPage();
 let f:Awaited<ReturnType<typeof bitcoinDisputeFixture>>|undefined;
 const fund=async(outputs:{script:Uint8Array;amount:bigint}[])=>{
  const [coin]=await node.rpc("listunspent",101),tx=new Transaction({version:3});tx.addInput({txid:coin.txid,index:coin.vout});for(const output of outputs)tx.addOutput(output);
  const funded=await node.rpc("fundrawtransaction",tx.hex,{fee_rate:1}),signed=await node.rpc("signrawtransactionwithwallet",funded.hex);
  expect(signed.complete).toBe(true);await node.rpc("sendrawtransaction",signed.hex);await node.rpc("generatetoaddress",1,node.miner);
  const result=Transaction.fromRaw(bytes(signed.hex));known.set(result.id,result);return result;
 };
 const open=async(current:Page,phrase:string)=>{await current.goto(network.url);await restoreWallet(current,phrase);await configureRecovery(current,relays.map(relay=>relay.url));await openSavedTrade(current,f!.trade.id);await current.getByRole("button",{name:"Review onchain payout"}).click();await openDisclosure(current,"Onchain dispute settlement");};
 try{
  const config=await network.configuration();
  f=await bitcoinDisputeFixture(executor,executor,executor==="seller"?contributionRoles.map(role=>({role,buyerBps:0,sellerBps:10000,arbiterBps:0})):undefined,0,network.arbiterKey.slice(),100000,false,
   {operator:network.info.signerPubkey.slice(2),operatorIdentity:operator,feeAddress:config.feeAddress,checkpointScript:network.info.checkpointTapscript},fund);
  // The funded fixture supplies original escrows/ruling only. The browser
  // prepares/signs its own payout and fee child through the real worker/Go path.
  delete f.data.rulingConsents;delete f.data.rulingSelection;delete f.data.executor;
  f.trade.details=JSON.stringify(f.data);await network.installTrade(f.trade);
  const keys=f[executor],member=f[`${executor}Member`],wallet=await OnchainWallet.create(keys.bitcoin,"mutinynet",arkOnly);
  for(const material of f.value.materials)material.holder=material.escrow.keys[executor];
  await fund(Array.from({length:4},()=>({script:wallet.onchainP2TR.script!,amount:15000n})));
  await queueRecovery(keys.accountID,keys.recovery,`trade:${f.trade.id}`,{kind:"trade",member});
  await queueRecovery(keys.accountID,keys.recovery,`trade-context:${f.trade.id}`,{kind:"trade-context",trade:checkpointTrade(f.trade)});
  for(const material of f.value.materials){
   network.indexExitGraph(material);
   // The live peer normally has only its own archive. The public SDK indexer
   // must supply the other peer's exact graphs through the normal collector.
   if(executor==="buyer"&&material.escrow.owner!==executor)continue;
   await queueRecovery(keys.accountID,keys.recovery,`exit:${material.outpoint}`,material);
  }
  if(executor==="buyer"){
   // Real payment readiness already saved the buyer's non-executable release
   // shares. Preserve them during Bitcoin approval, execution and fresh restore.
   const snapshot={...f.trade,state:"funded" as const,details:JSON.stringify({...f.data,outcome:undefined,ruling:undefined,rulingConsents:undefined})};
   const template=payoutTemplate(f.wallet,snapshot);
   await queueRecovery(keys.accountID,keys.recovery,`financial:${template.arkTx.id}:submit`,{stage:"submit",protocol:"arket.market.v1",
    request:{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString)},
    payment:{destination:wallet.address,owned:[],trade:{member,snapshot,purpose:"recipient-approval"}}});
  }
  for(const saved of await localRecovery(keys.accountID))await replicas.checkpoint(saved.event,saved.parts);
  const routePublic=async()=>{await observeWallet(context);await context.route("https://mempool.mutinynet.arkade.sh/api/**",async route=>{
   const result=await route.fetch({url:route.request().url().replace("https://mempool.mutinynet.arkade.sh/api",network.bitcoinURL)});await route.fulfill({response:result});
  });};
  await routePublic();
  await page.goto(network.url);await restoreWallet(page,f.phrases[executor]);
  await configureRecovery(page,relays.map(relay=>relay.url));await openSavedTrade(page,f.trade.id);
  await expect(page.getByRole("button",{name:"Review onchain payout"})).toHaveCount(0);
  const admin=await browser.newPage();
  try{
   await admin.goto(network.url+"/#arbiter");await loginFixtureAdmin(admin,network.arbiterKey);
   await admin.getByLabel("Trade ID",{exact:true}).fill(f.trade.id);
   await admin.getByRole("button",{name:"Review submissions",exact:true}).click();
   const response=admin.waitForResponse(r=>r.url().endsWith("/open-bitcoin"));
   await admin.getByRole("button",{name:"Open onchain recovery",exact:true}).click();
   const opened=await response;expect(opened.ok(),opened.ok()?"":await opened.text()).toBe(true);
   await expect.poll(async()=>details(await network.trade(f!.trade.id)).bitcoinRecoveryRuling,{timeout:30000}).toBe(f.data.ruling!.command.command_id);
  }finally{await admin.close();}
  await page.getByRole("button",{name:"Review onchain payout"}).click({timeout:30000});
  await openDisclosure(page,"Onchain dispute settlement");
  await page.getByRole("button",{name:"Choose Bitcoin and review fees",exact:true}).click();
  const review=page.getByRole("dialog",{name:"Review Bitcoin settlement",exact:true});await expect(review).toBeVisible({timeout:30000});
  const diagram=review.getByRole("figure",{name:"Signing overview"});
  await expect(diagram.locator(".signing-seals").getByRole("img",{name:"Platform",exact:true})).toBeVisible();
  await expect(diagram.getByRole("button",{name:/^Copy VTXO outpoint /})).toHaveCount(3);
  await expect(review.getByText("Escrow unrolling network fees",{exact:true})).toBeVisible();expect(broadcasts).toHaveLength(0);
  await uiCapture(page,`bitcoin-dispute-product/${executor}`,"exact-fee-review",true);
  const approval=review.getByRole("button",{name:"Approve and send to coordinator",exact:true});
  feeRate=2;await approval.click();await expect(review.getByText(/Bitcoin fees changed/)).toBeVisible();expect(broadcasts).toHaveLength(0);feeRate=1;
  relays[1].rejectWrites=true;await approval.click();await expect(review.getByRole("alert")).toBeVisible({timeout:15000});
  expect(details(await network.trade(f.trade.id)).bitcoin).toBeUndefined();expect(broadcasts).toHaveLength(0);relays[1].rejectWrites=false;
  if(executor==="seller"){
   const stop=network.serviceHook(async(request,phase)=>{if(phase==="reply"&&request.operation==="command"&&JSON.parse(request.payload).command.action==="bitcoin")return false;});
   await approval.click();await expect.poll(async()=>!!details(await network.trade(f!.trade.id)).bitcoin,{timeout:30000}).toBe(true);
   await context.close();stop();context=await browser.newContext({viewport:{width:390,height:844},reducedMotion:"reduce"});page=await context.newPage();await routePublic();await open(page,f.phrases[executor]);
   await page.getByRole("button",{name:"Choose Bitcoin and review fees",exact:true}).click();
   await page.getByRole("dialog",{name:"Review Bitcoin settlement",exact:true}).getByRole("button",{name:"Approve and send to coordinator",exact:true}).click();
  }else await approval.click();
  await expect(page.getByText("The coordinator has your approved payout. You can close Arket.",{exact:true})).toBeVisible({timeout:40000});
  const accepted=details(await network.trade(f.trade.id)).bitcoin!;
  expect(accepted.handoff).toBeTruthy();
  await uiCapture(page,`bitcoin-dispute-product/${executor}`,"handoff",true);
  await context.close();
  // The coordinator alone is live. Mine each prerequisite, then move the
  // median time past forward so Core can admit the original CSV spends.
  let mined=0,time=(await node.rpc("getblockchaininfo")).mediantime;
  await expect.poll(async()=>{
   if(broadcasts.length>mined){await node.rpc("generatetoaddress",1,node.miner);mined=broadcasts.length;}
   if(mined===2){for(let i=0;i<12;i++){time+=512;await node.rpc("setmocktime",time+7200);await node.rpc("generatetoaddress",1,node.miner);}mined=2.5;}
   return (await network.trade(f!.trade.id)).state;
  },{timeout:150000,intervals:[1000]}).toBe("resolved");
  const completed=details(await network.trade(f.trade.id)).bitcoin!;
  expect(completed.handoff).toBe(accepted.handoff);expect(completed.observed).toHaveLength(2);
  for(const tx of completed.observed!)expect((await status(tx.txid))?.confirmed).toBe(true);
  expect(broadcasts).toHaveLength(3);
  expect(network.calls.submitArk).toBe(0);expect(network.calls.finalizeArk).toBe(0);
 }finally{await context.close();await network.close();replicas.close();for(const relay of relays)await relay.close();f?.close();await node.close();}
});
