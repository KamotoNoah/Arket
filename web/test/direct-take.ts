import {fundingOwnership,onchainAddress,walletNetwork} from "../src/wallet/ark";
import {sealStandingWindow} from "../src/wallet/standing-window";
import {durableSdkIntents} from "../src/wallet/sdk-maintenance";
import assert from "node:assert/strict";
import {test} from "node:test";
import {IDBFactory,IDBIndex,IDBKeyRange} from "fake-indexeddb";
import {ed25519} from "@noble/curves/ed25519.js";
import {sha256} from "@noble/hashes/sha2.js";
import {schnorr} from "@noble/curves/secp256k1.js";
import {
  ArkAddress, combineTapscriptSigs, EsploraProvider, InMemoryContractRepository,
  InMemoryBatchRegistrationRepository, InMemoryWalletRepository, RestOperatorProvider, RestIndexerProvider, Wallet,
  verifyTapscriptSignatures, type OffchainTxAttempt
} from "@arkade-os/sdk";
import {boardingFixture} from "./boarding-fixture";
import {seedCommandRows} from "./command-rows";
import {COORDINATOR, NETWORK, POLICY, hex, sessionActorBytes, type Receipt, type Trade} from "../src/protocol";
import {CoordinatorChannel,channelSessionBytes,savedServiceAttempt,restoreServiceAttempt,type ServiceConnection} from "../src/service";
import {labOfferPolicy} from "../src/dev/offer-policy";
import {ESCROW_RESERVE} from "../src/trade/payment-timing";
import {
  checkpointTrade,
  details,
  fundingRecipient,
  fundingTarget,
  selectTradeAmount,
  takeAccountBinding,
  tradeCommandBytes,
  tradeCommandSlot,
  verifyTakeObservation,
  verifyTradeConsent,
  type LockedOutput,
  type Payout,
  type SignedTradeCommand,
  type TakeTerms,
  type TradeCommand,
  type TradeMember,
} from "../src/trade/model";
import {psbtString, parseSubmit, financialPSBT, verifySubmissionResponse, withholdCheckpoints} from "../src/wallet/psbt";
import type {ExchangeRate} from "../src/trade/catalog";
import {rateBytes} from "../src/trade/rates";
import {deriveKeys,newPhrase,signTrade,tradeChatPublicKey,type WalletKeys} from "../src/wallet/keys";
import {escrowSigner,installTradeMember,newTradeMember,signTakeReturn} from "../src/wallet/trade";
import {escrowContract} from "../src/wallet/contracts";
import {coordinatorRecovery,openCoordinatorRecovery,readTradeWithMatchReceipt,restoreCoordinatorHistory,
  takeStatusRequest,verifyCoordinatorReceipt} from "../src/wallet/coordinator-recovery";
import {queueRecovery} from "../src/wallet/recovery-store";
import {FinancialJournal, finalizationObserved, finalRecord} from "../src/wallet/financial";
import {WriterSession} from "../src/wallet/writer";
import {pendingCommands,read,writeCommand,writeMember} from "../src/trade/storage";
import {tradeSession,type SavedCommand} from "../src/wallet/trade-runtime";
import {RecoveryFailure} from "../src/wallet/types";

globalThis.IDBKeyRange=IDBKeyRange;

function consent(keys:WalletKeys,member:TradeMember,revision:string,action:TradeCommand["action"],payload:unknown):SignedTradeCommand {
  const command:TradeCommand={network:NETWORK,coordinator:COORDINATOR,actor:member.actor,trade_id:member.id,
    expected_revision:revision,command_id:crypto.randomUUID(),action,payload:JSON.stringify(payload)};
  return {command,signature:signTrade(tradeCommandBytes(command),keys,member.id)};
}

async function archiveConsent(keys:WalletKeys,member:TradeMember,signed:SignedTradeCommand,
    phases: {event:Awaited<ReturnType<typeof queueRecovery>>["event"];parts?:Awaited<ReturnType<typeof queueRecovery>>["parts"]}[]=[]){
  const {command}=signed;
  const bundle=await queueRecovery(keys.accountID,keys.recovery,"command:"+command.command_id,
    {protocol:"arket.market.v1",kind:"trade-command",member,signed,phases});
  return {...signed,recovery:coordinatorRecovery(keys,member.coordinator.authority,{trade_id:member.id,generation:member.generation,
    operation_id:command.command_id,phase:command.action,request_digest:hex(sha256(tradeCommandBytes(command)))},bundle)};
}

async function profile(phrase:string,route:ServiceConnection,endpoint:string,bitcoin:string){
  const keys=deriveKeys(phrase),channel=new CoordinatorChannel(route),actor=keys.coordinationPublicKey;
  const provider=new RestOperatorProvider(endpoint),indexer=new RestIndexerProvider(endpoint);
  const intents=durableSdkIntents(new InMemoryBatchRegistrationRepository());
  const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:keys.bitcoin,walletMode:"hd",settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,
    onchainProvider:new EsploraProvider(bitcoin),storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:intents}});
  channel.bindSession(actor,nonce=>hex(ed25519.sign(channelSessionBytes(nonce,actor,channel.publicKey),keys.coordination)),()=>{});
  async function grant(member:TradeMember){
    await channel.grant(member.actor,nonce=>signTrade(sessionActorBytes(nonce,actor,member.actor),keys,member.id));
  }
  async function person(member:TradeMember){
    const {raw,signer}=escrowSigner(keys,member);
    // Sign fields in a different order from the Go participant returned on readback.
    try{return {bitcoinAddress:await onchainAddress(keys.bitcoin),actor:member.actor,key:hex(await signer.xOnlyPublicKey()),chat:tradeChatPublicKey(keys,member.id),address:member.address,payoutKey:member.params.pubKey};}
    finally{raw.fill(0);}
  }
  let closed=false;
  return {wallet,channel,keys,provider,indexer,intents,grant,person,async close(){
    if(closed)return;
    closed=true;channel.close();await wallet.dispose();
    keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);
  }};
}

for (const [makerRole,swept] of [["seller",false],["buyer",false],["buyer",true]] as const) test(
  `competing ${makerRole==="seller"?"buyer-taker deposits":"seller-taker principal and deposits"} return independently from a fresh profile${swept?" after a sweep":""}`,
  {timeout:120000},async({mock})=>{
  globalThis.indexedDB=new IDBFactory();
  const reads=new Map<string,number>();
  const f=await boardingFixture({verifyArkScripts:true,indexedFees:!swept,onCoordinatorRead(points){
    for(const {Txid} of points)reads.set(Txid,(reads.get(Txid)??0)+1);
  }});
  const endpoint=f.bitcoinURL.replace(/\/api$/,""),profiles:Awaited<ReturnType<typeof profile>>[]=[];
  try {
    const route=await (await fetch(f.url+"/service.json")).json() as ServiceConnection;
    const {arbiter,feeAddress}=await f.configuration();
    const phrases=[newPhrase(),newPhrase(),newPhrase()];
    const [maker,...takers]=await Promise.all(phrases.map(async phrase=>{
      const opened=await profile(phrase,route,endpoint,f.bitcoinURL);
      profiles.push(opened);return opened;
    }));
    const id=crypto.randomUUID(),generation=crypto.randomUUID();
    const member=await newTradeMember(maker.wallet,maker.keys,id,generation,arbiter);
    await maker.grant(member);
    const rate=await maker.channel.call<ExchangeRate>("rates",{currency:"USD"});
    const directFunding={fundingWindow:labOfferPolicy.fundingWindows.regular.default};
    const offerTerms={latestMatchAt:Math.floor(Date.now()/1000)+86400+1800,policy:POLICY,currency:"USD",paymentOptions:[{method:"ach",class:"regular",seconds:86400}],publicDuration:86400,rate,reserve:ESCROW_RESERVE,directFunding};
    async function makerCommand(action:TradeCommand["action"],revision:string,payload:unknown){
      const signed=await archiveConsent(maker.keys,member,consent(maker.keys,member,revision,action,payload));
      return (await maker.channel.call<Receipt>("command",signed)).trade;
    }
    const draftTerms={...offerTerms,makerRole,generation,minimum:"100000",minimumFiat:"10000",
      principal:"200000",fiat:"20000",person:await maker.person(member)};
    await assert.rejects(makerCommand("draft","0",{...draftTerms,directFunding:{...directFunding,fundingWindow:directFunding.fundingWindow+1}}),/funding window supported/);
    await assert.rejects(makerCommand("draft","0",{...draftTerms,directFunding:undefined}),/funding window supported/);
    await assert.rejects(makerCommand("draft","0",{...draftTerms,directFunding:{...directFunding,bitcoinTakes:true}}),{code:"trade_payload"});
    const draft=await makerCommand("draft","0",draftTerms);
    verifyTradeConsent(draft);
    assert.equal(details(draft).feeIndex,swept?undefined:0);
    assert.deepEqual(details(draft).directFunding,directFunding);
    const makerScript=escrowContract(fundingTarget(draft,draft.maker).binding).pkScript;
    const makerBond={role:"maker_bond",txid:await f.fundVirtual(makerScript,10000),vout:0,value:10000,script:hex(makerScript)};
    const newStanding=(actor:string)=>sealStandingWindow(crypto.getRandomValues(new Uint8Array(32)),route.service,{purpose:"open",initial:{new:true}},id,actor);
    const makerStanding=newStanding(member.actor);
    const reserved=await makerCommand("funding",draft.revision,{operation:makerBond.txid,locks:[makerBond],standing:makerStanding});
    const listed=await makerCommand("publish",reserved.revision,{locks:[makerBond],standing:makerStanding});
    verifyTradeConsent(listed);
    assert.equal(listed.state,"listed");

    let shortQuoteExpiry:number|undefined;
    const attempts=await Promise.all(takers.map(async(p,i)=>{
      const owner=await newTradeMember(p.wallet,p.keys,id,generation,arbiter);
      await p.grant(owner);
      const person=await p.person(owner),fiat=i===0?"12345":"16789";
      const take:TakeTerms={accountBinding:takeAccountBinding(p.keys.coordinationPublicKey,id,generation),
        rail:"ark",role:makerRole==="seller"?"buyer":"seller",returnAddress:owner.address};
      const selected=selectTradeAmount(listed,fiat,rate),d=details(selected);
      const candidate={...selected,taker:owner.actor,details:JSON.stringify({...d,taker:person})};
      const standing=newStanding(owner.actor);
      const target=fundingTarget(candidate,owner.actor);
      assert.equal(target.binding.role,"taker_bond");
      assert.equal(target.vout,0);
      const amount=target.value;
      assert.equal(amount,Number(selected.taker_bond_sats)+(makerRole==="buyer"?Number(selected.principal_sats):0));
      await f.fundVirtual(ArkAddress.decode(await p.wallet.getAddress()).pkScript,amount);
      await (await p.wallet.getContractManager()).refreshVtxos({after:0,includeInactive:true});
      const journal=new FinancialJournal(p.keys.accountID,p.keys.recovery);
      const takeCall=<T>(phase:"prepare"|"return"|"status",signed:SignedTradeCommand)=>p.channel.call<T>("take",phase==="status"?takeStatusRequest(signed):{phase,signed});
      let attempt:OffchainTxAttempt|undefined, signed:SignedTradeCommand|undefined, locks:LockedOutput[]|undefined;
      async function fund(){
        return p.wallet.send({recipients:[fundingRecipient(target)],maxChangeFee:0,attempt:{
          async load(){return attempt;},
          async save(next){
            if(!signed){
              assert.equal(next.phase,"prepared");
              const request={signedArkTx:next.signedArkTx,checkpointTxs:next.checkpointTxs};
              const parsed=parseSubmit(request),tx=parsed.tx;
              locks=[{role:target.binding.role,txid:tx.id,vout:target.vout,value:target.value,
                script:hex(escrowContract(target.binding).pkScript)}];
              const payout=await signTakeReturn(p.wallet,p.keys,owner,candidate,locks);
              const phase=await journal.prepareFunding(request,
                {...await fundingOwnership(p.wallet,parsed),destination:await onchainAddress(p.wallet.identity),member:owner,snapshot:candidate,standing});
              // Start the second taker's short quote at review. The first taker's
              // interrupted submission and recovery must not consume its lifetime.
              let reviewedRate=rate;
              if(makerRole==="buyer"&&!swept&&i===1){
                shortQuoteExpiry=Date.now()+18000;
                reviewedRate={...rate,as_of:new Date(shortQuoteExpiry-900000).toISOString()};
                reviewedRate.signature=hex(schnorr.sign(sha256(rateBytes(reviewedRate)),f.arbiterKey));
              }
              const reviewPayload={...offerTerms,paymentMethod:"ach",rate:reviewedRate,person,generation,principal:selected.principal_sats,fiat};
              signed=await archiveConsent(p.keys,owner,consent(p.keys,owner,listed.revision,"match",
                {...reviewPayload,take,standing,locks,operation:tx.id,payout}),[phase]);
              const {recovery:_,...missing}=signed;
              await assert.rejects(takeCall("prepare",missing),/recovery is missing/);
              await assert.rejects(p.channel.call("command",signed),/recovery record was not retained/);
              assert.deepEqual(await takeCall("status",signed),{state:"unknown",otherWinner:false});
              // Interrupt a real compact, multi-part Take. No incomplete
              // preparation may be visible, even on the same session.
              if(i===0){
                const input={phase:"prepare",signed};
                const transport=p.channel.prepare("take",input);
                assert.ok(transport.seals.length>1);
                const retained=savedServiceAttempt(transport);
                let writes=0;
                await assert.rejects(p.channel.send(transport,undefined,()=>{
                  if(++writes===2)throw new Error("Interrupted Take");
                }),/Interrupted Take/);
                assert.deepEqual(await takeCall("status",signed),{state:"unknown",otherWinner:false});
                const restored=restoreServiceAttempt(retained,input,p.channel.publicKey);
                assert.deepEqual(restored.seals,transport.seals);
                const resumed=await p.channel.send(restored);
                assert.equal(resumed.status,200);
                assert.equal((await p.channel.send(transport)).payload,resumed.payload);
              }
              const saved=await takeCall<{signature:string}>("prepare",signed);
              assert.deepEqual(Object.keys(saved),["signature"]);
              verifyCoordinatorReceipt(signed.recovery!,saved.signature);
              assert.deepEqual(await takeCall("status",signed),{state:"prepared",otherWinner:false,awaitingMatch:true});
              assert.deepEqual(await takeCall("prepare",signed),saved);
              if(i===0){
                // Signed preparation and exact retries must not reserve the
                // public listing or change its revision before funding.
                const book=await takers[1].channel.call<{trades:Trade[]}>("snapshot",{listed:true});
                assert.equal(f.calls.submitArk,0);
                assert.equal(book.trades.find(t=>t.id===id&&t.state==="listed")?.revision,listed.revision);
              }
              await assert.rejects(p.channel.call("command",signed),/funding is not yet eligible/);
              assert.equal((await f.trade(id)).state,"listed");
            }
            attempt=next;
          },
          async recover(saved){
            const response=saved.response;
            return {response,observed:!!response?.finalArkTx&&
              await finalizationObserved(p.indexer,saved,{...response,finalArkTx:response.finalArkTx},d.operator)};
          },
          async beforeEffect(){assert.ok(signed?.recovery,"encrypted preparation must precede any provider effect");},
        }});
      }
      return {p,owner,amount,fund,takeCall,get signed(){assert.ok(signed);return signed;},
        get locks(){assert.ok(locks);return locks;},get attempt(){assert.ok(attempt);return attempt;}};
    }));
    const publishedBond=f.coins.find(coin=>coin.outpoint.txid===makerBond.txid&&coin.outpoint.vout===makerBond.vout)!;
    publishedBond.isSpent=true; // Temporarily hide the maker bond from independent observation.
    await maker.close();
    // Deliberately lose one funding finalization reply. It must be resolved
    // from the same Ark transaction, without a new submit or finalize.
    f.loseArkFinalizeReply();
    await assert.rejects(attempts[0].fund(),{name:"ProviderUnavailableError"});
    assert.equal(f.calls.errors.at(-1),"fixture lost Ark finalize reply");
    assert.equal(await attempts[0].fund(),attempts[0].attempt.id);
    await attempts[1].fund();
    assert.equal(f.calls.submitArk,2);
    assert.equal(f.calls.finalizeArk,2);
    assert.equal((await f.trade(id)).state,"listed");
    assert.notEqual(attempts[0].locks[0].script,attempts[1].locks[0].script);
    await assert.rejects(attempts[0].p.channel.call("command",attempts[0].signed),/maker bond is not currently available/);
    assert.equal((await f.trade(id)).state,"listed");
    const firstLock=attempts[0].locks[0];
    const shortCoverage=f.coins.find(coin=>coin.outpoint.txid===firstLock.txid&&coin.outpoint.vout===firstLock.vout)!;
    const originalExpiry=shortCoverage.expiresAt;
    try{
      shortCoverage.expiresAt=String(Math.floor(Date.now()/1000)+directFunding.fundingWindow+offerTerms.paymentOptions[0].seconds+offerTerms.reserve-1);
      await assert.rejects(attempts[0].p.channel.call("command",attempts[0].signed),{code:"take_expired"});
      assert.equal((await f.trade(id)).state,"listed");
    }finally{shortCoverage.expiresAt=originalExpiry;}

    if(shortQuoteExpiry){
      const expired=attempts[1];
      const lock=expired.locks[0];
      const shortCoin=f.coins.find(coin=>coin.outpoint.txid===lock.txid&&coin.outpoint.vout===lock.vout)!;
      await assert.rejects(expired.takeCall("return",expired.signed),{code:"take_return"});
      shortCoin.expiresAt=String(Math.floor(Date.now()/1000)+600);
      await assert.rejects(expired.p.channel.call("command",expired.signed),{code:"take_expired"});
      const returned=await expired.takeCall<Payout>("return",expired.signed);
      assert.equal(financialPSBT(returned.signedArkTx).id,financialPSBT(JSON.parse(expired.signed.command.payload).payout.signedArkTx).id);
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,shortQuoteExpiry!-Date.now()+25)));
      // The competing take still has a live observation job. Count only
      // requests for this contribution and prove the counter saw it earlier.
      const observed=reads.get(lock.txid);
      assert.ok(observed);
      const result=await expired.p.channel.send(expired.p.channel.prepare("command",expired.signed));
      assert.equal(result.status,409);
      assert.equal(JSON.parse(result.payload).code,"take_expired");
      assert.equal(reads.get(lock.txid),observed);
      assert.equal((await f.trade(id)).state,"listed");
      const payout=await expired.takeCall<Payout>("return",expired.signed);
      assert.deepEqual(payout,returned);
      assert.equal(f.calls.submitArk,2);
    }

    // Neither taker sends a Match. Restart the coordinator's channel and worker
    // over their persisted database with an eligible funded Take waiting.
    await f.pauseService();
    publishedBond.isSpent=false;
    if(swept)await new Promise(resolve=>setTimeout(resolve,30000));
    assert.equal((await f.trade(id)).state,"listed");
    await f.resumeService();
    const until=Date.now()+15000;
    while((await f.trade(id)).state==="listed"&&Date.now()<until)await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(f.calls.submitArk,2);
    assert.equal(f.calls.finalizeArk,2);
    const current=await f.trade(id),win=attempts.find(entry=>entry.owner.actor===current.taker)!;
    assert.equal(current.state,"matched");
    verifyTradeConsent(checkpointTrade(current));
    const committed=details(current);
    verifyTakeObservation(committed.takerConsent!,arbiter,directFunding.fundingWindow,offerTerms.paymentOptions[0].seconds,committed.matchedAt!,offerTerms.reserve);
    await assert.rejects(attempts.find(entry=>entry!==win)!.p.channel.call("take",takeStatusRequest(win.signed)),{code:"trade_signature"});
    const wrongProof={...committed.takerConsent!,command:attempts.find(entry=>entry!==win)!.signed.command};
    assert.throws(()=>verifyTakeObservation(wrongProof,arbiter,directFunding.fundingWindow,offerTerms.paymentOptions[0].seconds,committed.matchedAt!,offerTerms.reserve));
    const tampered=details(current);
    tampered.fundingDeadline!++;
    assert.throws(()=>verifyTradeConsent(checkpointTrade({...current,details:JSON.stringify(tampered)})),/changed its funding deadline/);
    const rebound=details(current);
    rebound.locks[1].txid="ee".repeat(32);
    assert.throws(()=>verifyTradeConsent(checkpointTrade({...current,details:JSON.stringify(rebound)})),/changed the observed take output/);
    assert.ok(win);
    assert.deepEqual(details(current).locks,[makerBond,...win.locks]);
    assert.equal(details(current).fundingDeadline,details(current).matchedAt!+directFunding.fundingWindow);
    // The coordinator committed the match, but the wallet only has the local
    // command and a newer trade projection. Receipt recovery needs no Ark phase.
    const saved:SavedCommand={id:tradeCommandSlot(win.signed.command),signed:win.signed,status:"pending"};
    const previous={arbiter:walletNetwork.arbiter,signer:walletNetwork.signer,feeAddress:walletNetwork.feeAddress};
    Object.assign(walletNetwork,{arbiter,signer:f.info.signerPubkey,feeAddress});
    const winnerSession=()=>tradeSession({
      keys:win.p.keys,sessionActor:win.p.keys.coordinationPublicKey,access:async()=>win.p.channel,
      connection:{wallet:win.p.wallet},journal:new FinancialJournal(win.p.keys.accountID,win.p.keys.recovery),
      standing:{},capture(){},refresh:async()=>{},
    } as unknown as Parameters<typeof tradeSession>[0]);
    const session=winnerSession();
    try{
      await writeMember(win.owner);
      await writeCommand(saved,()=>{});
      const before=[f.calls.submitArk,f.calls.finalizeArk];
      const requests=f.serviceCalls.length;
      const hideReceipt=f.serviceHook(async(request,phase)=>{
        if(phase!=="request"||request.operation!=="take"||JSON.parse(request.payload).phase!=="status"||JSON.parse(request.payload).signed.command.command_id!==win.signed.command.command_id)return;
        await f.fulfillService(request,200,{state:"prepared",otherWinner:false});
        return false;
      });
      try{
        assert.deepEqual(await session.action({trade:current,action:"sync"}),current);
        assert.equal((await read<SavedCommand>("commands",saved.id))?.status,"pending");
      }finally{hideReceipt();}
      const recoveryStart=performance.now();
      const observations=f.calls.coordinatorVtxos;
      const results=await Promise.all([session.action({trade:current,action:"sync"}),session.action({trade:current,action:"sync"})]);
      for(const result of results)assert.deepEqual(result,current);
      console.log(JSON.stringify({fixture:"winner recovery",makerRole,swept,elapsedMs:Math.round(performance.now()-recoveryStart),
        arkObservations:f.calls.coordinatorVtxos-observations,statusReads:f.serviceCalls.slice(requests).filter(call=>call.takePhase==="status").length-1}));
      assert.equal(f.calls.coordinatorVtxos,observations);
      const recovered=await read<SavedCommand>("commands",saved.id);
      assert.equal(recovered?.status,"done");
      assert.equal(recovered.receipt?.command_id,win.signed.command.command_id);
      assert.equal(recovered.receipt?.trade.revision,current.revision);
      assert.deepEqual(f.serviceCalls.slice(requests).filter(call=>call.action==="match").map(call=>[call.operation,call.command]),
        [["take",win.signed.command.command_id],["take",win.signed.command.command_id]]);

      await seedCommandRows([saved]);
      const winID=win.signed.command.command_id,otherID=attempts.find(attempt=>attempt!==win)!.signed.command.command_id;
      const readAsWinner=(input:{id:string;summary?:boolean;match_receipts?:string[]})=>
        win.p.channel.read("trade",input,()=>win.p.grant(win.owner));
      assert.equal((await readAsWinner({id,match_receipts:[otherID]})).matchReceipt,undefined);
      assert.equal((await readAsWinner({id,summary:true,match_receipts:[winID]})).matchReceipt,undefined);
      if(makerRole==="seller"){
        const makerReader=await profile(phrases[0],route,endpoint,f.bitcoinURL);
        try{
          const reply=await makerReader.channel.read("trade",{id,match_receipts:[winID]},()=>makerReader.grant(member));
          assert.equal(reply.status,200);
          assert.equal(reply.matchReceipt,undefined);
        }finally{await makerReader.close();}
      }

      const combinedStart=f.serviceCalls.length;
      const refreshedAttempt=savedServiceAttempt(win.p.channel.prepare("command",win.signed));
      const combined=await readTradeWithMatchReceipt(id,win.owner.actor,async input=>{
        await writeCommand({...saved,transport:refreshedAttempt},()=>{});
        return readAsWinner(input);
      },()=>{});
      assert.equal(combined.status,200);
      assert.equal("matchReceipt" in combined,false,"the worker consumes the receipt");
      const displayed=JSON.parse(combined.payload);
      assert.equal(displayed.revision,current.revision);
      const combinedSaved=await read<SavedCommand>("commands",saved.id);
      assert.ok(combinedSaved);
      assert.deepEqual(combinedSaved.receipt,recovered.receipt);
      assert.deepEqual(combinedSaved.transport,refreshedAttempt);
      assert.deepEqual(await session.action({trade:displayed,action:"sync"}),displayed);
      if(makerRole==="seller"){
        // A real participant must still match the exact signed payout address,
        // even if the same wallet owns the replacement address.
        const other=await newTradeMember(win.p.wallet,win.p.keys,id,generation,arbiter);
        assert.notEqual(other.address,win.owner.address);
        await writeMember(other);
        const reopened=winnerSession();
        // As in worker.ts, bind the authenticated read before handing the
        // projected trade back to the new session. No second read is needed.
        reopened.observeRead(displayed);
        try{
          await assert.rejects(reopened.action({trade:displayed,action:"sync"}),/exact keys or payout destination/);
        }finally{reopened.close();await writeMember(win.owner);}
      }
      assert.deepEqual(f.serviceCalls.slice(combinedStart).map(call=>call.operation),["trade"]);
      assert.deepEqual([f.calls.submitArk,f.calls.finalizeArk],before);
    }finally{session.close();Object.assign(walletNetwork,previous);}
    const loser=attempts.find(entry=>entry!==win)!;
    const retries=await Promise.all(attempts.map(entry=>entry.p.channel.send(entry.p.channel.prepare("command",entry.signed))));
    assert.deepEqual(retries.map(reply=>reply.status).sort(),[200,409]);
    const accepted=retries.find(reply=>reply.status===200)!;
    assert.deepEqual(JSON.parse(accepted.payload),await f.commandResult(win.signed.command));
    assert.equal((await f.trade(id)).revision,current.revision);
    await assert.rejects(win.takeCall("return",win.signed),/only a losing take/i);
    const winningArchive=new WriterSession(win.p.keys,{access:async()=>win.p.channel});
    try{
      const page=await winningArchive.archive();
      const archived=page.records.find(record=>record.recovery.operation_id===win.signed.command.command_id);
      assert.ok(archived?.matchReceipt);
      assert.deepEqual(archived.matchReceipt,JSON.parse(accepted.payload));
      if(makerRole==="seller"){
        const previousDB=globalThis.indexedDB;
        globalThis.indexedDB=new IDBFactory();
        try{
          const members:string[]=[],admitted:string[]=[];
          const restore=(matchReceipt:Receipt)=>restoreCoordinatorHistory(win.p.keys,arbiter,
            async after=>after?winningArchive.archive(after):{...page,records:page.records.map(record=>
              record===archived?{...record,matchReceipt}:record)},()=>{},
            async member=>{members.push(member.id);},async op=>{admitted.push(op.id);});
          await assert.rejects(restore({...archived.matchReceipt,command_id:crypto.randomUUID()}),RecoveryFailure);
          assert.equal(members.length,0);
          assert.equal(admitted.length,0);
          assert.equal(await read("commands",saved.id),undefined);
          await restore(archived.matchReceipt);
          assert.ok(members.includes(id));
          assert.deepEqual(admitted,[win.attempt.id]);
          const restored=await read<SavedCommand>("commands",saved.id);
          assert.equal(restored?.status,"done");
          assert.deepEqual(restored.receipt,archived.matchReceipt);
        }finally{globalThis.indexedDB=previousDB;}
      }
    }finally{winningArchive.close();}

    await Promise.all(takers.map(p=>p.close()));
    globalThis.indexedDB=new IDBFactory();
    const restored=await profile(phrases[attempts.indexOf(loser)+1],route,endpoint,f.bitcoinURL);
    profiles.push(restored);
    const returnCall=<T>(signed:SignedTradeCommand)=>restored.channel.call<T>("take",{phase:"return",signed});
    const writer=new WriterSession(restored.keys,{access:async()=>restored.channel});
    try {
      const page=await writer.archive();
      assert.equal(page.records.length,1);
      const stored=page.records[0],opened=openCoordinatorRecovery(restored.keys,arbiter,stored);
      const recovered=opened.record.payload.signed as SignedTradeCommand;
      const recoveredOwner=opened.record.payload.member as TradeMember;
      const exact={...recovered,recovery:stored.recovery};
      await restored.channel.authenticateSession();
      await assert.rejects(returnCall(exact),/invalid for this persona/);
      await restored.grant(recoveredOwner);
      await assert.rejects(returnCall(recovered),/recovery is missing/);
      await assert.rejects(async()=>openCoordinatorRecovery(restored.keys,arbiter,{...stored,recovery:{...stored.recovery,payload:"{}"}}));
      assert.equal(f.calls.submitArk,2,"missing material must leave the contribution untouched");
      let fundingRecovered=false;
      await restoreCoordinatorHistory(restored.keys,arbiter,after=>writer.archive(after),()=>{},
        member=>installTradeMember(restored.wallet,restored.keys,member),async op=>{
          assert.equal(op.id,loser.attempt.id);fundingRecovered=true;
        });
      assert.ok(fundingRecovered);
      const savedTake=await read<{signed:SignedTradeCommand;status:string}>("commands",tradeCommandSlot(recovered.command));
      assert.deepEqual(savedTake?.signed,exact);
      assert.equal(savedTake?.status,"pending");

      if(makerRole==="seller"){
        await seedCommandRows(Array.from({length:120},(_,i)=>({id:`completed-take-${i}`,status:"done",
          signed:{command:{network:"mutinynet",coordinator:"arket-local-v1",action:"match",trade_id:crypto.randomUUID(),actor:recovered.command.actor}}})));
        let lookups=0;
        const lookup=IDBIndex.prototype.getAll;
        const indexReads=mock.method(IDBIndex.prototype,"getAll",function(this:IDBIndex,...args:Parameters<IDBIndex["getAll"]>){
          if(this.name==="pendingAction")lookups++;
          return lookup.apply(this,args);
        });
        try{
          const found=[];
          for await(const candidate of pendingCommands<{signed:SignedTradeCommand}>({action:"match"}))
            if(candidate.signed.command.actor===recovered.command.actor)found.push(candidate.signed);
          assert.deepEqual(found,[exact]);
          assert.equal(lookups,1);
        }finally{indexReads.mock.restore();}
      }
      async function spendReturnedContribution(returnTxid:string) {
        // This fresh profile began with exactly the contribution it lost.
        // Spending all of it also exercises the recovered signing descriptor.
        await (await restored.wallet.getContractManager()).refreshVtxos({after:0,includeInactive:true});
        const destination=await maker.wallet.getAddress();
        const spend=await restored.wallet.send({recipients:[{address:destination,amount:loser.amount}],maxChangeFee:0});
        const input=f.coins.find(coin=>coin.outpoint.txid===returnTxid && coin.outpoint.vout===0);
        assert.equal(input?.arkTxid,spend);
        const output=f.coins.find(coin=>coin.outpoint.txid===spend && coin.outpoint.vout===0);
        assert.equal(output?.amount,String(loser.amount));
        assert.equal(output.script,hex(ArkAddress.decode(destination).pkScript));
      }
      if(swept){
        assert.ok((await returnCall<Payout>(exact)).signedArkTx);
        for(const lock of loser.locks){
          const coin=f.coins.find(c=>c.outpoint.txid===lock.txid&&c.outpoint.vout===lock.vout)!;
          coin.isSwept=true;
        }
        await assert.rejects(returnCall(exact),{code:"take_batch_required"});
        const before=f.calls.register;
        const journal=new FinancialJournal(restored.keys.accountID,restored.keys.recovery);
        const session=tradeSession({
          keys:restored.keys,sessionActor:restored.keys.coordinationPublicKey,access:async()=>restored.channel,
          connection:{wallet:restored.wallet},journal,standing:{reject:async()=>{}},progress(){},
          capture(){assert.fail("A returned taker is not a participant");},refresh:async()=>{},
        } as unknown as Parameters<typeof tradeSession>[0]);
        try{
          Object.assign(walletNetwork,{arbiter,signer:f.info.signerPubkey,feeAddress});
          await writeMember(recoveredOwner);
          await session.action({trade:current,action:"sync"});
          assert.equal((await read<SavedCommand>("commands",tradeCommandSlot(recovered.command)))?.status,"rejected");
          // A queued progress check can arrive after the exact return, with
          // either the original listing or the other taker's winning trade.
          const requests=f.serviceCalls.length;
          for(const trade of [listed,current]){
            assert.equal(await session.action({trade,action:"sync"}),trade);
          }
          assert.equal(f.serviceCalls.length,requests);
        }finally{session.close();Object.assign(walletNetwork,previous);}
        const receipt=await returnCall<{returned:string;commitment:string}>(exact);
        assert.deepEqual(await restored.channel.call("take",takeStatusRequest(exact)),{state:"return_authorized",otherWinner:true,batch:receipt});
        assert.equal(f.calls.register,before+1);
        assert.equal(f.calls.submitArk,2);
        assert.equal(f.calls.finalizeArk,2);
        for(const lock of loser.locks)assert.equal(f.coins.find(c=>c.outpoint.txid===lock.txid&&c.outpoint.vout===lock.vout)?.settledBy,receipt.commitment);
        const output=f.coins.find(c=>c.outpoint.txid===receipt.returned&&c.outpoint.vout===0);
        assert.equal(output?.amount,String(loser.amount));
        assert.equal(output.script,hex(ArkAddress.decode(recoveredOwner.address).pkScript));
        for(const lock of [...win.locks,makerBond])assert.equal(f.coins.find(c=>c.outpoint.txid===lock.txid&&c.outpoint.vout===lock.vout)?.isSpent,false);
        await spendReturnedContribution(receipt.returned);
        return;
      }
      const payout=await returnCall<Payout>(exact);
      const original=JSON.parse(recovered.command.payload).payout as Payout;
      const approved=financialPSBT(payout.signedArkTx),out=approved.getOutput(0);
      assert.equal(approved.id,financialPSBT(original.signedArkTx).id);
      assert.equal(out.amount,BigInt(loser.amount));
      assert.equal(hex(out.script!),hex(ArkAddress.decode(recoveredOwner.address).pkScript));
      const originalTerms=JSON.parse(recovered.command.payload),payerKey=originalTerms.person.key as string;
      for(let i=0;i<approved.inputsLength;i++){
        assert.throws(()=>verifyTapscriptSignatures(financialPSBT(original.signedArkTx),i,[arbiter]));
        verifyTapscriptSignatures(approved,i,[payerKey,arbiter]);
        assert.deepEqual(approved.getInput(i).tapScriptSig!.map(([sig])=>hex(sig.pubKey)).sort(),[payerKey,arbiter].sort());
      }
      const request=withholdCheckpoints(payout);
      const journal=new FinancialJournal(restored.keys.accountID,restored.keys.recovery);
      const funding=await journal.saved(loser.attempt.id,"submit");
      assert.ok(funding?.stage==="submit"&&funding.funding);
      await journal.preparePayment(request,{destination:await onchainAddress(restored.wallet.identity),
        member:recoveredOwner,snapshot:checkpointTrade(funding.funding.snapshot),pendingProof:payout.pendingProof,
          checkpointTxs:payout.checkpointTxs,takeFunding:loser.attempt.id});
      const response=await restored.provider.submitTx(request.signedArkTx,request.checkpointTxs);
      const operator=f.info.signerPubkey.slice(2);
      const checkpoints=verifySubmissionResponse(parseSubmit(request),response,operator).pairs.map(({server,local})=>{
        const retained=payout.checkpointTxs.map(financialPSBT).find(cp=>cp.id===local.id)!;
        return psbtString(combineTapscriptSigs(server,retained));
      });
      const final={arkTxid:approved.id,finalCheckpointTxs:checkpoints};
      await journal.prepare(approved.id,finalRecord(final,response));
      f.loseArkFinalizeReply();
      await assert.rejects(restored.provider.finalizeTx(final.arkTxid,final.finalCheckpointTxs),{name:"ProviderUnavailableError"});
      assert.equal(f.calls.errors.at(-1),"fixture lost Ark finalize reply");
      const restarted=new FinancialJournal(restored.keys.accountID,restored.keys.recovery);
      const retained=await restarted.saved(approved.id,"finalize");
      assert.ok(retained?.stage==="finalize");
      assert.deepEqual(retained.request,final);
      assert.ok(await restarted.observe(approved.id,(saved,reply)=>finalizationObserved(restored.indexer,saved,reply,operator)));
      assert.equal(f.calls.submitArk,3);
      assert.equal(f.calls.finalizeArk,3);
      for(const lock of loser.locks)assert.ok(f.coins.find(c=>c.outpoint.txid===lock.txid&&c.outpoint.vout===lock.vout)?.isSpent);
      for(const lock of [...win.locks,makerBond])assert.equal(f.coins.find(c=>c.outpoint.txid===lock.txid&&c.outpoint.vout===lock.vout)?.isSpent,false);
      assert.deepEqual(await restored.channel.call("take",takeStatusRequest(exact)),{state:"return_authorized",otherWinner:true,payout});
      assert.deepEqual(await returnCall(exact),payout);
      assert.equal(f.calls.submitArk,3);
      assert.equal(f.calls.finalizeArk,3);
      await spendReturnedContribution(approved.id);
    }finally{writer.close();}

  } finally {
    await Promise.all(profiles.map(p=>p.close()));
    await f.close();
  }
});
