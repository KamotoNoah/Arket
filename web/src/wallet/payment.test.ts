import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ArkAddress, collectContracts, CSVMultisigTapscript, identityDescriptor, InMemoryContractRepository,
  InMemoryBatchRegistrationRepository, InMemoryWalletRepository, MnemonicIdentity, RestOperatorProvider,
  RestIndexerProvider, SingleKey, Transaction, Wallet, type OperatorInfo, type VirtualCoin,
  DefaultContractHandler,buildOffchainTx,getArkPsbtFields,OperatorKeyTweak,verifyTapscriptSignatures,
} from "@arkade-os/sdk";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {fixtureStanding,offchainFixture} from "../../test/offchain-fixture";
import {signDirectFixture,tradeCryptoFixture} from "../../test/trade-fixture";
import {sha256} from "@noble/hashes/sha2.js";
import {NETWORK,hex, paymentAmount} from "../protocol";
import {arkOnly, arkSnapshot,fundingOwnership,onchainAddress,PinnedArkProvider,restoreSaleCoins,walletNetwork} from "./ark";
import {newPhrase,signTrade} from "./keys";
import {coordinatorRecovery} from "./coordinator-recovery";
import {recoveryBundle} from "./recovery";
import {recoveryRecord,saveRecovery} from "./recovery-store";
import {makerDeposit,savedMakerDeposit} from "./maker-deposit";
import {writeCommand} from "../trade/storage";
import {escrowSigner,installOwnedContract,newTradeMember,signJointRefund,signPairedPenalty,signSellerPairing,signTakeReturn} from "./trade";
import {approveOfflinePairing} from "./offline-pairing-approval";
import {checkSharedSale,installSaleCoin,isOwnedContract,ownedLocator,saleInputs} from "./sale-coin";
import {saleApprovalUntil} from "./sale-reserve";
import {walletContractSigner} from "./contract-signing";
import {escrowContract} from "./contracts";
import {contributionLocks,FinancialJournal,finalRecord,journaledOffchainProvider,localFinancialReservations,validateFunding,
  finalizationObserved,recordedSigners,type FinancialObserver,type SharedSale,type SubmitRecord} from "./financial";
import {signJointFunding} from "./joint-funding";
import {prepareSavedOwnedExit,verifyExitGraph} from "./exit";
import {startExitVerifier} from "../../test/owned-exit-fixture";
import {tradeCommandSlot,tradeCommandPayload,tradeCommandBytes,details,fundingTarget,pairedPenaltyTemplate,settlementPlan,validatePayoutBundle,verifyMixedPayment} from "../trade/model";
import {canCloseMakerTimeout} from "../trade/lifecycle";
import {automaticPairingLimit} from "../trade/terms";
import {paymentAddress} from "./destination";
import {prefetchReleaseInputs,requireFreshInputs} from "./payment";
import {psbtString,financialPSBT,parseSubmit,verifySubmissionResponse,withholdCheckpoints} from "./psbt";

test("a fresh release shares its in-flight input observation once and checks eligibility at use",async t=>{
  const f=await tradeCryptoFixture();t.after(f.close);
  const request=withholdCheckpoints(f.early),{tx,inputs}=parseSubmit(request);
  const plan=settlementPlan(f.trade,{state:"releasing",released:f.early});
  const payment={snapshot:plan.snapshot(),member:f.sellerMember,destination:f.sellerMember.address,
    pendingProof:f.early.pendingProof,checkpointTxs:f.early.checkpointTxs};
  const original=inputs.map(i=>({txid:i.txid,vout:i.vout,script:i.script,value:Number(i.value),createdAt:new Date(),
    status:{confirmed:true},isPreconfirmed:false,isSpent:false,isSwept:false,isUnrolled:false})) as VirtualCoin[];
  let reads=0,coins=original,paginated=false,fail=false,now=Date.now();
  t.mock.method(Date,"now",()=>now);
  let go!:()=>void;
  const wait=new Promise<void>(resolve=>{go=resolve;});
  const wallet={indexerProvider:{async getVtxos(query:{outpoints:unknown[]}){
    reads++;
    assert.deepEqual(query.outpoints,plan.locks.map(({txid,vout})=>({txid,vout})));
    await wait;
    if(fail)throw new Error("Indexer outage");
    return {vtxos:coins,...(paginated?{page:{current:0,total:1}}:{})};
  }}} as unknown as Wallet;
  const start=()=>prefetchReleaseInputs(wallet,plan,tx.id);
  const hint=start();
  assert.equal(reads,1);
  now+=8000;
  const checked=requireFreshInputs(wallet,request,undefined,hint,payment);
  assert.equal(reads,1,"a slow provider still has only one request");
  go();await checked;
  await requireFreshInputs(wallet,request,undefined,hint,payment);
  assert.equal(reads,2,"resumption cannot reuse this read");
  const stale=start();
  await new Promise<void>(resolve=>setImmediate(resolve));
  now+=2000;
  coins=[{...original[0],isSpent:true},original[1]];
  await assert.rejects(requireFreshInputs(wallet,request,undefined,stale,payment),/not currently eligible/);
  assert.equal(reads,4,"a stale successful read cannot hide a later spend");
  for(const patch of [{isSwept:true},{value:1},{script:"5120"+"00".repeat(32)},{assets:[{assetId:"ab".repeat(32),amount:1n}]}]){
    coins=[original[0],{...original[1],...patch}];
    await assert.rejects(requireFreshInputs(wallet,request,undefined,start(),payment),/not currently eligible/);
  }
  coins=[original[0],original[0]];
  await assert.rejects(requireFreshInputs(wallet,request,undefined,start(),payment),/incomplete or duplicated/);
  coins=original;paginated=true;
  await assert.rejects(requireFreshInputs(wallet,request,undefined,start(),payment),/incomplete or duplicated/);
  paginated=false;fail=true;
  await assert.rejects(requireFreshInputs(wallet,request,undefined,start(),payment),/Indexer outage/);
  assert.equal(reads,11,"an error is never retried into success");
  const failed=start();
  await new Promise<void>(resolve=>setImmediate(resolve));
  now+=2000;
  fail=false;
  await requireFreshInputs(wallet,request,undefined,failed,payment);
  assert.equal(reads,13,"a failure before suspension does not block a fresh observation");
  const old=reads;
  await requireFreshInputs(wallet,request,undefined,prefetchReleaseInputs(wallet,plan,"00".repeat(32)),payment);
  await requireFreshInputs(wallet,request,undefined,start(),{...payment,member:{...f.sellerMember,generation:"other"}});
  await requireFreshInputs(wallet,request,undefined,start(),{...payment,snapshot:{...payment.snapshot,revision:"other"}});
  await requireFreshInputs({...wallet} as Wallet,request,undefined,start(),payment);
  assert.equal(reads,old+8,"operation, generation, revision and wallet changes force independent reads");
  assert.equal(prefetchReleaseInputs(wallet,settlementPlan(f.trade),tx.id),undefined);
  assert.equal(prefetchReleaseInputs(wallet,settlementPlan(plan,{outcome:"refund"}),tx.id),undefined);
  assert.equal(prefetchReleaseInputs(wallet,settlementPlan(plan,{parsed:{...plan.details,renewedRelease:true}}),tx.id),undefined);
  assert.equal(reads,old+8,"no speculative reads for review, refunds or renewed releases");
});

test("saved input observation checks exact eligibility without selecting its own reserved coins",async()=>{
  const sdk=await offchainFixture(),inputs=parseSubmit(sdk.request).inputs;
  const original=inputs.map(input=>({txid:input.txid,vout:input.vout,script:input.script,value:Number(input.value),
    createdAt:new Date(),status:{confirmed:true},isPreconfirmed:false,isSpent:false,isSwept:false,isUnrolled:false})) as VirtualCoin[];
  let coins=original,reads=0,paginated=false;
  const wallet={getSpendableVtxos:()=>{throw new Error("This operation's reservation is excluded from generic selection.");},
    indexerProvider:{getVtxos:async(query:unknown)=>{
      reads++;assert.deepEqual(query,{outpoints:inputs.map(({txid,vout})=>({txid,vout}))});
      return {vtxos:coins,...(paginated?{page:{current:0,total:1}}:{})};
    }}} as unknown as Wallet;
  await assert.rejects(requireFreshInputs(wallet,sdk.request,{coins:[],until:Date.now()-1}),/expired/);
  const selection={until:Date.now()+30_000,coins:original};
  await requireFreshInputs(wallet,sdk.request,selection);
  assert.equal(reads,0,"funding uses the exact SDK selection");
  await requireFreshInputs(wallet,sdk.request);
  for(const patch of [{isSpent:true},{isSwept:true},{script:"5120"+"00".repeat(32)},{value:1},{assets:[{assetId:"ab".repeat(32),amount:1n}]}]){
    coins=original.map(coin=>({...coin,...patch}));
    await assert.rejects(requireFreshInputs(wallet,sdk.request,{...selection,coins}),/not currently eligible/);
    await assert.rejects(requireFreshInputs(wallet,sdk.request),/not currently eligible/);
  }
  for(const invalid of [[],[...original,...original]]){
    coins=invalid;await assert.rejects(requireFreshInputs(wallet,sdk.request),/incomplete or duplicated/);
    await assert.rejects(requireFreshInputs(wallet,sdk.request,{...selection,coins}),/incomplete or duplicated/);
  }
  coins=original;paginated=true;
  await assert.rejects(requireFreshInputs(wallet,sdk.request),/incomplete or duplicated/);
  assert.equal(reads,9);
});
async function fixture() {
  const operator=SingleKey.fromRandomBytes(),operatorKey=hex(await operator.xOnlyPublicKey());
  const raw={...arkFixtureInfo(),signerPubkey:"02"+operatorKey,forfeitPubkey:"02"+operatorKey,
    checkpointTapscript:hex(CSVMultisigTapscript.encode({pubkeys:[await operator.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script)};
  const fetch=globalThis.fetch;
  let info:OperatorInfo;
  try {globalThis.fetch=async()=>Response.json(raw);info=await new RestOperatorProvider("https://fixture.invalid").getInfo();}
  finally {globalThis.fetch=fetch;}
  const coins:VirtualCoin[]=[];
  const pending=new Map<string,Transaction>();
  const calls={submit:0,finalize:0,graph:0,pendingHold:false};
  class Indexer extends RestIndexerProvider {
    override async getVtxos(filter:Parameters<RestIndexerProvider["getVtxos"]>[0]) {
      return {vtxos:coins.filter(coin=>filter?.scripts?.includes(coin.script) ||
        filter?.outpoints?.some(point=>point.txid===coin.txid && point.vout===coin.vout))};
    }
    override async subscribeForScripts(){return "fixture";}
    override async unsubscribeForScripts(){}
    override async *getSubscription(_id:string,signal:AbortSignal){
      if(!signal.aborted) await new Promise<void>(resolve=>signal.addEventListener("abort",()=>resolve(),{once:true}));
    }
    override async getVtxoChain():Promise<never>{calls.graph++;throw new Error("no post-finalization graph lookup");}
    override async getVirtualTxs():Promise<never>{calls.graph++;throw new Error("no post-finalization virtual lookup");}
  }
  const indexer=new Indexer("https://fixture.invalid");
  let root:Transaction;
  class Provider extends RestOperatorProvider {
    override async getInfo(){return info;}
    override async submitTx(tx:string,cps:string[]) {
      calls.submit++;
      calls.pendingHold=(await sender.getSpendableVtxos({requireSynced:true})).length===0;
      const ark=await operator.sign(financialPSBT(tx));
      pending.set(ark.id,ark);
      return {arkTxid:ark.id,finalArkTx:psbtString(ark),
        signedCheckpointTxs:await Promise.all(cps.map(async cp=>psbtString(await operator.sign(financialPSBT(cp)))))};
    }
    override async finalizeTx(id:string) {
      calls.finalize++;
      const tx=pending.get(id)!;
      for(const coin of coins) if(coin.txid===root.id) coin.isSpent=true;
      for(let vout=0;vout<tx.outputsLength;vout++) {
        const output=tx.getOutput(vout);
        if(output.amount && output.amount>=330n) coins.push({txid:id,vout,value:Number(output.amount),script:hex(output.script!),
          createdAt:new Date(),isUnrolled:false,isSpent:false,isPreconfirmed:true,status:{confirmed:false}});
      }
      pending.delete(id);
    }
  }
  let sender:Wallet;
  const provider=new Provider("https://fixture.invalid");
  const storage=()=>({walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()});
  const wallets:Wallet[]=[];
  try {
  sender=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}),walletMode:"hd",storage:storage(),settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly});wallets.push(sender);
  const receiver=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:MnemonicIdentity.fromMnemonic(newPhrase(),{isMainnet:false}),walletMode:"hd",storage:storage(),settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,onchainProvider:arkOnly});wallets.push(receiver);
  const recipientAddress=await receiver.getAddress();
  root=new Transaction({version:2});root.addInput({txid:"01".repeat(32),index:0});
  // Spend a separately allocated HD address, rather than only index zero.
  const [allocated]=await sender.getNewAddresses({forceNew:true});
  root.addOutput({script:ArkAddress.decode(allocated.address).pkScript,amount:42000n});
  const coin:VirtualCoin={txid:root.id,vout:0,value:42000,script:hex(root.getOutput(0).script!),
    createdAt:new Date(),isUnrolled:false,isSpent:false,isPreconfirmed:false,status:{confirmed:true}};
  coins.push(coin);await sender.getSpendableVtxos({requireSynced:true});
  return {sender,receiver,provider,operator,calls,coins,indexer,address:recipientAddress,
    send:()=>sender.send({recipients:[{address:recipientAddress,amount:10000}],maxChangeFee:0}),
    async close(){await sender.dispose();await receiver.dispose();},
  };
  } catch(error) {
    for(const wallet of wallets) await wallet.dispose();
    throw error;
  }
}

test("offline buyer pairing authorizes just the deposit and gives the seller an independent timeout",async t=>{
  const f=await fixture();
  t.after(f.close);
  const market=await tradeCryptoFixture("buyer",undefined,undefined,undefined,false,f.operator);
  t.after(market.close);
  const {sender}=f,{trade,data:d,buyer,seller,sellerMember}=market;
  const member=await newTradeMember(sender,buyer,trade.id,d.generation,d.arbiter);
  d.maker={...d.maker,payoutKey:member.params.pubKey,address:member.address};
  d.directFunding.autoPairBuyer=true;
  await signDirectFixture(market);
  const offlinePairing={limitSats:"0"};
  const draft={...trade,state:"draft" as const,taker:undefined,details:JSON.stringify({...d,offlinePairing,locks:[],
    taker:undefined,takerConsent:undefined,matchedAt:undefined,fundingDeadline:undefined,matchProof:undefined,
    acceptedRate:undefined,paymentReadyAt:undefined,deadline:undefined,timingProof:undefined})};
  assert.equal(automaticPairingLimit(draft,details(draft)),"0");
  const fundingKey=await sender.signerForDescriptor(member.descriptor);
  const input=DefaultContractHandler.createScript(member.params);
  async function deposit(automatic:boolean){
    const snapshot=automatic?draft:{...draft,details:JSON.stringify({...details(draft),offlinePairing:undefined})};
    const {arkTx,checkpoints}=buildOffchainTx([{txid:(automatic?"ab":"cd").repeat(32),vout:0,value:5000,
      tapTree:input.encode(),tapLeafScript:input.forfeit()}],[
      {script:escrowContract(fundingTarget(snapshot,member.actor).binding).pkScript,amount:5000n}],sender.serverUnrollScript);
    const request={signedArkTx:psbtString(await fundingKey.sign(arkTx)),checkpointTxs:checkpoints.map(psbtString)};
    const funding={member,snapshot,standing:fixtureStanding(draft.id,member.actor),destination:await onchainAddress(sender.identity),
      ...(automatic&&{offlinePairing}),...await fundingOwnership(sender,parseSubmit(request))};
    return {request,funding,arkTx};
  }
  await t.test("the new default never upgrades an existing manual approval",async()=>{
    const manual=await deposit(false),journal=new FinancialJournal(buyer.accountID,buyer.recovery);
    await journal.prepareFunding(manual.request,manual.funding);
    assert.throws(()=>savedMakerDeposit(journal,member,{autoPairLimitSats:"0"}),/resume this deposit with manual pairing/i);
    assert.equal(savedMakerDeposit(journal,member,{})?.id,manual.arkTx.id);
    assert.equal(savedMakerDeposit(journal,member)?.id,manual.arkTx.id);
  });
  const {request,funding,arkTx}=await deposit(true);
  validateFunding(request,funding);
  assert.equal(saleApprovalUntil(funding),undefined,"no sale output to monitor on unlock");
  assert.throws(()=>validateFunding(request,{...funding,offlinePairing:undefined}),/Missing buyer/);
  const record={stage:"submit",protocol:"arket.market.v1",request,funding} as const;
  const locks=contributionLocks(arkTx.id,record);
  const grant=await approveOfflinePairing(sender,buyer,record,locks);
  assert.equal(financialPSBT(grant.pendingProof).inputsLength,2,"one dummy and only the original bond");
  await t.test("a restart reuses the signed reservation and its exact pairing permit",async()=>{
    const journal=new FinancialJournal(buyer.accountID,buyer.recovery);
    await journal.prepareFunding(request,funding);
    assert.throws(()=>savedMakerDeposit(journal,member,{}),/resume this deposit with automatic pairing/i);
    const operation=savedMakerDeposit(journal,member,{autoPairLimitSats:"0"})!;
    const approved=makerDeposit(member,operation.id,record);
    const guard=()=>{};
    assert.equal(await approved.pendingCommand("funding",guard),undefined);
    const command={...grant.consent.command,command_id:crypto.randomUUID(),action:"funding" as const,
      payload:tradeCommandPayload({...approved.payload,offlineGrant:grant})};
    const bytes=tradeCommandBytes(command),signature=signTrade(bytes,buyer,trade.id);
    const bundle=recoveryBundle(buyer.recovery,{domain:"arket.recovery.v2",network:NETWORK,entity:"command:"+command.command_id,
      revision:1,parent:null,payload:{protocol:"arket.market.v1",kind:"trade-command",member,signed:{command,signature}}});
    const recovery=coordinatorRecovery(buyer,d.arbiter,{trade_id:trade.id,generation:d.generation,operation_id:command.command_id,
      phase:"funding",request_digest:hex(sha256(bytes))},bundle);
    const row={id:tradeCommandSlot(command),status:"pending" as const,signed:{command,signature,recovery}};
    await writeCommand(row,guard);
    const resumed=makerDeposit(member,operation.id,structuredClone(record));
    assert.deepEqual(await resumed.pendingCommand("funding",guard),row);
    assert.equal(await resumed.pendingCommand("publish",guard),undefined);
    for(const change of [{signature:"00".repeat(64)},{recovery:{...recovery,phase:"publish"}},
      {recovery:{...recovery,request_digest:"00".repeat(32)}}]){
      await writeCommand({...row,signed:{...row.signed,...change}},guard);
      await assert.rejects(resumed.pendingCommand("funding",guard),/reservation differs/);
    }
  });
  const buyerPermit=JSON.parse(grant.consent.command.payload).permit;
  const terms={...d,locks,offlinePairing,buyerPermit,paymentReadyAt:undefined,deadline:undefined,timingProof:undefined};
  const candidate={...trade,state:"listed" as const,details:JSON.stringify(terms)};
  const take=d.locks.slice(1);
  const refund=await signTakeReturn(sender,seller,sellerMember,candidate,take);
  const {bond,penalty}=await signPairedPenalty(sender,seller,sellerMember,candidate,take);
  assert.equal(bond.value,5000);
  assert.equal(bond.script,take[0].script);
  assert.notEqual(bond.txid,arkTx.id);
  const {plan,template}=pairedPenaltyTemplate(sender,candidate,terms,bond);
  validatePayoutBundle(plan,penalty,template,[d.taker!.key]);
  assert.deepEqual(parseSubmit(penalty).inputs.map(i=>i.txid),[bond.txid]);
  assert.deepEqual(parseSubmit(refund).inputs.map(i=>i.txid),[take[0].txid]);
  const matched={...trade,state:"matched" as const,details:JSON.stringify({...terms,locks:[bond,...take],
    offlinePairing:{...offlinePairing,operation:bond.txid},makerBondPaired:true,pairingConsent:grant.consent})};
  assert.equal(canCloseMakerTimeout(matched,sellerMember.actor,d.fundingDeadline!*1000-1),false);
  assert.equal(canCloseMakerTimeout(matched,sellerMember.actor,d.fundingDeadline!*1000),true);
  const other={...candidate,details:JSON.stringify({...terms,locks:[{...locks[0],txid:"cd".repeat(32)}]})};
  await assert.rejects(signPairedPenalty(sender,seller,sellerMember,other,take),/another deposit/);
});

test("one joint take signs only seller HD coins and recovers both locks after a lost submit reply",async t=>{
  const f=await fixture();t.after(f.close);
  const market=await tradeCryptoFixture("buyer",undefined,undefined,undefined,false,f.operator);t.after(market.close);
  const {sender,receiver,coins,operator}=f,{trade,data:d,buyer,seller,arbiter}=market;
  const maker=await newTradeMember(receiver,buyer,trade.id,d.generation,d.arbiter);
  const taker=await newTradeMember(sender,seller,trade.id,d.generation,d.arbiter);
  d.maker={...d.maker,address:maker.address,payoutKey:maker.params.pubKey};
  d.taker={...d.taker!,address:taker.address,payoutKey:taker.params.pubKey};
  d.directFunding.autoPairBuyer=true;
  d.acceptedRate={...d.rate,as_of:new Date().toISOString()};
  await signDirectFixture(market);
  const offlinePairing={limitSats:"0",joint:true};
  const snapshot={...trade,state:"draft" as const,taker:undefined,details:JSON.stringify({...d,offlinePairing,locks:[],
    taker:undefined,takerConsent:undefined,matchedAt:undefined,fundingDeadline:undefined,matchProof:undefined,
    acceptedRate:undefined,paymentReadyAt:undefined,deadline:undefined,timingProof:undefined})};
  const input=DefaultContractHandler.createScript(maker.params);
  const deposit=buildOffchainTx([{txid:"ad".repeat(32),vout:0,value:5000,tapTree:input.encode(),tapLeafScript:input.forfeit()}],
    [{script:escrowContract(fundingTarget(snapshot,maker.actor).binding).pkScript,amount:5000n}],receiver.serverUnrollScript);
  const signed=await (await receiver.signerForDescriptor(maker.descriptor)).sign(deposit.arkTx);
  const request={signedArkTx:psbtString(signed),checkpointTxs:deposit.checkpoints.map(psbtString)};
  const funding={member:maker,snapshot,standing:fixtureStanding(trade.id,maker.actor),destination:await onchainAddress(receiver.identity),
    offlinePairing,...await fundingOwnership(receiver,parseSubmit(request))};
  validateFunding(request,funding);
  assert.throws(()=>validateFunding(request,{...funding,offlinePairing:{limitSats:"0"}}),/approved buyer/);
  const approval={stage:"submit",protocol:"arket.market.v1",request,funding} as const;
  const locks=contributionLocks(signed.id,approval);
  const grant=await approveOfflinePairing(receiver,buyer,approval,locks);
  const buyerPermit=JSON.parse(grant.consent.command.payload).permit;
  const terms={...d,locks,offlinePairing,buyerPermit,takerConsent:undefined,paymentReadyAt:undefined,deadline:undefined,timingProof:undefined};
  const candidate={...trade,state:"listed" as const,details:JSON.stringify(terms)};
  // Two different HD keys with a third address for change.
  coins[0].expiresAt=new Date(Date.now()+30*86400_000);
  const [other]=await sender.getNewAddresses({forceNew:true});
  coins.push({...coins[0],txid:"bc".repeat(32),value:70000,script:hex(ArkAddress.decode(other.address).pkScript)});
  const observed=[{...coins[0],...locks[0]}];
  const journal=new FinancialJournal(seller.accountID,seller.recovery);
  const prior=walletNetwork.signer;
  walletNetwork.signer="02"+d.operator;
  t.after(()=>{walletNetwork.signer=prior;});
  let dispatches=0,record:SubmitRecord|undefined,held=false;
  const transport=new PinnedArkProvider(walletNetwork,()=>journal,seller.accountID,{
    escrowOwner:async()=>d.taker!.key,
    tradeWriter:()=>({dispatchFence:()=>"scope",execute:async()=>{dispatches++;throw new Error("lost reply");}}),
  } as never);
  transport.wallet=sender;
  await assert.rejects(transport.fundTrade(taker,candidate,async()=>fixtureStanding(candidate.id,taker.actor),{
    authorize:async()=>observed,funding:async(_,saved)=>{record=saved;held=coins.every(c=>sender.isVtxoReserved(c));},
  }),/couldn’t confirm/);
  assert.ok(held);assert.ok(!coins.some(c=>sender.isVtxoReserved(c)));
  assert.equal(dispatches,1);assert.equal(f.calls.submit,0);
  assert.ok(record?.funding?.joint);
  const {request:take,funding:approved}=record;
  const {tx,inputs}=parseSubmit(take,true),id=tx.id;
  const joint=approved.joint!;
  assert.deepEqual(joint,{change:7000,checkpoints:inputs.slice(1).map(c=>c.checkpoint.id)});
  assert.equal(inputs[0].txid,signed.id);
  assert.equal(approved.contracts[locks[0].script],undefined);
  assert.equal(Object.keys(approved.contracts).length,3);
  assert.equal(tx.getInput(0).tapScriptSig,undefined);
  assert.equal(inputs[0].input.tapScriptSig,undefined);
  const sellerLocks=contributionLocks(id,record);
  assert.deepEqual(sellerLocks,[{role:"taker_bond",txid:id,vout:1,value:105000,script:hex(tx.getOutput(0).script!)}]);
  const payout=await signJointRefund(sender,seller,taker,candidate,sellerLocks);
  const refund=parseSubmit(payout,true);
  assert.deepEqual(refund.inputs.map(c=>[c.txid,c.vout]),[[id,0],[id,1]]);
  for(const [i,m] of [maker,taker].entries()){
    verifyTapscriptSignatures(refund.tx,i,[d.taker!.key]);
    assert.equal(hex(refund.tx.getOutput(i).script!),hex(ArkAddress.decode(m.address).pkScript));
    assert.equal(refund.tx.getOutput(i).amount,refund.inputs[i].value);
  }
  const {bond,penalty}=await signPairedPenalty(sender,seller,taker,candidate,sellerLocks);
  assert.equal(bond.txid,id);assert.equal(parseSubmit(penalty).inputs[0].vout,0);
  assert.equal(parseSubmit(await signTakeReturn(sender,seller,taker,candidate,sellerLocks)).inputs[0].vout,1);
  for(const altered of [{...joint,change:0},{...joint,checkpoints:[...joint.checkpoints].reverse()},undefined])
    assert.throws(()=>validateFunding(take,{...approved,joint:altered}));
  assert.throws(()=>validateFunding({...take,checkpointTxs:[...take.checkpointTxs].reverse()},approved));
  assert.throws(()=>validateFunding(withholdCheckpoints(take),approved));
  // No change is valid. Subdust change and alternate signing paths must
  // leave the inputs untouched for the SDK's ordinary contribution instead.
  const [coin]=await sender.getSpendableVtxos({requireSynced:true});
  const target=fundingTarget(candidate,taker.actor);
  const build=(value:number,script=coin.script)=>signJointFunding(sender,approved,target,terms,[{...coin,value,script}],approved.contracts);
  const exact=await build(target.value);
  assert.equal(exact?.joint.change,0);
  assert.equal(await build(target.value+1),undefined);
  assert.equal(await build(target.value,locks[0].script),undefined);
  const {signFixtureTransfer}=await import("../../test/boarding-fixture");
  const cps=inputs.map(i=>i.checkpoint);
  cps[0]=await arbiter.sign(cps[0],[0]);
  const result=await signFixtureTransfer(operator,d.arbiter,await arbiter.sign(tx,[0]),cps);
  const response={arkTxid:id,finalArkTx:psbtString(result.tx),signedCheckpointTxs:result.signed.map(psbtString).reverse()};
  const signers=recordedSigners(record,d.operator);
  verifySubmissionResponse(parseSubmit(take),response,signers);
  assert.throws(()=>verifySubmissionResponse(parseSubmit(take),response,d.operator));
  assert.throws(()=>verifySubmissionResponse(parseSubmit(take),{...response,finalArkTx:take.signedArkTx},signers));
  const virtual=[...response.signedCheckpointTxs,response.finalArkTx];
  const reader={getVirtualTxs:async()=>({txs:virtual})};
  const reopened=new FinancialJournal(seller.accountID,seller.recovery,await localFinancialReservations(seller.accountID,seller.recovery),
    undefined,undefined,()=>({reader,active:d.operator}));
  const results=[0,1,2].map(vout=>({...coins[0],txid:id,vout,value:Number(tx.getOutput(vout).amount),script:hex(tx.getOutput(vout).script!)}));
  const verify:FinancialObserver=(req,reply,saved,retain)=>finalizationObserved({getVtxos:async()=>({vtxos:results})},
    req,reply,recordedSigners(saved,d.operator),retain);
  const check=()=>reopened.observe(id,verify);
  const change=results.pop()!;
  assert.equal(await check(),false);
  assert.equal(await reopened.saved(id,"finalize"),undefined);
  results.push(change);
  assert.equal(await check(),true);
  assert.equal(reopened.operations.get(id)?.status,"observed");
  assert.equal(dispatches,1);
  // Replay the same fixture with a delivered one-shot response instead.
  const delivered=new FinancialJournal(crypto.randomUUID(),seller.recovery);
  await delivered.prepareFunding(take,approved);
  const provider=journaledOffchainProvider({submitTx:async()=>response,finalizeTx:async()=>assert.fail("second effect")},
    delivered,async()=>{},async()=>assert.fail("unsolicited lookup"),verify);
  await provider.submitTx(take.signedArkTx,take.checkpointTxs);
  assert.equal(delivered.operations.get(id)?.status,"observed");
  const attempted=(await journal.phase(id,"submit")).record!;
  const original={stage:record.stage,protocol:record.protocol,request:take,funding:approved};
  for(const scenario of ["attempted","restored","response raced","finalization raced"]){
    await t.test("authenticated joint refusal · "+scenario,async()=>{
      const account=crypto.randomUUID(),key=seller.recovery;
      const saved=await saveRecovery(account,scenario==="restored"?{...attempted,dispatch:undefined}:attempted);
      const fresh=new FinancialJournal(account,key,await localFinancialReservations(account,key));
      const refuse=()=>fresh.refuseJoint(id,original,saved,()=>{});
      await assert.rejects(fresh.refuseJoint(id,approval,saved,()=>{}),/exact unresolved/);
      await assert.rejects(fresh.refuseJoint(id,{...original,funding:{...approved,joint:{...joint,change:1}}},saved,()=>{}),/differs/);
      if(scenario==="response raced"){
        await fresh.saveResponse(id,response);
        await assert.rejects(refuse(),/dispatch changed/);
      }else if(scenario==="finalization raced"){
        const other=new FinancialJournal(account,key);
        await other.prepare(id,finalRecord({arkTxid:id,finalCheckpointTxs:response.signedCheckpointTxs},response));
        await assert.rejects(refuse(),/conflicts with finalization/);
      }else{
        await refuse();
        assert.equal((await recoveryRecord(account,saved.entity))!.dispatch?.state,"refused");
        assert.equal((await localFinancialReservations(account,key))[0].status,"refused");
        await assert.rejects(fresh.saveResponse(id,response),/dispatch evidence/);
        const other=new FinancialJournal(account,key);
        await assert.rejects(other.prepare(id,finalRecord({arkTxid:id,finalCheckpointTxs:response.signedCheckpointTxs},response)),/conflicts with finalization/);
        return;
      }
      assert.equal(fresh.operations.get(id)?.status,"uncertain");
      assert.equal(await fresh.saved(id,"admission-refused"),undefined);
    });
  }
});

test("an approved offline sale survives restore, can exit and spends with its HD owner while listed",async t=>{
  const f=await fixture();
  t.after(f.close);
  const market=await tradeCryptoFixture("seller",undefined,undefined,undefined,false,f.operator);
  t.after(market.close);
  const {sender}=f,{trade,data:d,seller}=market;
  const member=await newTradeMember(sender,seller,trade.id,d.generation,d.arbiter);
  const owner=member.params.pubKey;
  assert.notEqual(owner,hex(await sender.identity.xOnlyPublicKey()));
  d.maker={...d.maker,payoutKey:owner,address:member.address};
  await signDirectFixture(market);
  const asDraft=({trade,data}:typeof market,offlinePairing?:{limitSats:string;joint?:boolean})=>({...trade,state:"draft" as const,taker:undefined,
    details:JSON.stringify({...data,...(offlinePairing?.joint&&{directFunding:{...data.directFunding,readyOnJoint:true}}),
      offlinePairing,locks:[],taker:undefined,takerConsent:undefined,matchedAt:undefined,
      matchProof:undefined,fundingDeadline:undefined,acceptedRate:undefined,paymentReadyAt:undefined,deadline:undefined,timingProof:undefined})});
  const terms={limitSats:"110000"},draft=asDraft(market,terms),approved=details(draft);
  assert.equal(automaticPairingLimit(draft,approved),terms.limitSats);
  assert.equal(automaticPairingLimit(draft,{...approved,minimumFiat:"9000"}),undefined);
  assert.equal(automaticPairingLimit({...draft,maker_role:"buyer"},approved),undefined);
  await assert.rejects(installSaleCoin(f.receiver,draft,member));
  await assert.rejects(installSaleCoin(sender,asDraft(market),member));
  const info=t.mock.method(sender,"getOperatorInfo");
  const sale=await installSaleCoin(sender,draft,member);
  const script=hex(sale.pkScript),manager=await sender.getContractManager();
  const fundingKey=await sender.signerForDescriptor(member.descriptor);
  const input=DefaultContractHandler.createScript(member.params);
  const {arkTx,checkpoints}=buildOffchainTx([{txid:"ab".repeat(32),vout:0,value:115330,
    tapTree:input.encode(),tapLeafScript:input.forfeit()}],[
    {script:escrowContract(fundingTarget(draft,member.actor).binding).pkScript,amount:5000n},
    {script:sale.pkScript,amount:110330n}],sender.serverUnrollScript);
  const request={signedArkTx:psbtString(await fundingKey.sign(arkTx)),checkpointTxs:checkpoints.map(psbtString)};
  const funding={member,snapshot:draft,standing:fixtureStanding(draft.id,member.actor),destination:await onchainAddress(sender.identity),
    offlinePairing:terms,...await fundingOwnership(sender,parseSubmit(request))};
  assert.equal(funding.contracts[script].params.program,undefined);
  const journal=new FinancialJournal(seller.accountID,seller.recovery);
  await journal.prepareFunding(request,funding);
  assert.equal(savedMakerDeposit(journal,member,{autoPairLimitSats:terms.limitSats})?.id,arkTx.id);
  assert.throws(()=>savedMakerDeposit(journal,member,{autoPairLimitSats:terms.limitSats,deferSale:true}),/different sale inputs/);
  assert.throws(()=>savedMakerDeposit(journal,member,{}),/resume this deposit with automatic funding/i);
  assert.equal(journal.operations.get(arkTx.id)!.saleUntil,undefined,"the sale output remains spendable");
  assert.throws(()=>validateFunding(request,{...funding,offlinePairing:undefined}),/Missing automatic sale/);
  assert.throws(()=>validateFunding(request,{...funding,offlinePairing:{limitSats:"110001"}}),/approved fixed sale/);
  const wrong={...draft,details:JSON.stringify({...approved,latestMatchAt:d.latestMatchAt+1})};
  assert.throws(()=>validateFunding(request,{...funding,snapshot:wrong}));
  await manager.deleteContract(script);
  await restoreSaleCoins(sender,journal.operations.values(),()=>{});
  await manager.updateContract(script,{metadata:{}});
  await restoreSaleCoins(sender,journal.operations.values(),()=>{});
  assert.equal(info.mock.callCount(),0,"wallet registration uses the pinned contract without a live operator read");
  const [row]=await collectContracts(sender.contractRepository,{script});
  assert.ok(isOwnedContract(row));
  assert.equal(row.metadata?.signingDescriptor,member.descriptor);
  assert.equal(isOwnedContract({...row,params:{...row.params,program:"{}"}}),false);
  assert.equal(isOwnedContract({...row,metadata:{signingDescriptor:member.descriptor}}),false);
  const identity=await walletContractSigner(sender,row);
  assert.equal(hex(await identity.xOnlyPublicKey()),owner);
  const coin={...f.coins[0],txid:arkTx.id,vout:1,value:110330,script};
  const exit=await prepareSavedOwnedExit(sender,coin,new Map(),{[arkTx.id]:arkTx.hex},funding.destination,
    {identity,params:row.params,type:"arkade"});
  assert.equal(exit.script,script);
  await startExitVerifier();
  await verifyExitGraph(exit);
  f.coins[0].isSpent=true;
  f.coins.push(coin);
  const [available]=await sender.getSpendableVtxos({requireSynced:true,maxSyncAgeMs:0});
  assert.equal(available.script,script);
  assert.equal((await arkSnapshot(sender)).availableSats,"110330");
  const tweaks=sale.vtxoScript.operatorKeyTweaks(sale.vtxoScript.functionByName("spend")!);
  assert.equal(tweaks.length,1);
  await t.test("two independent seller keys share one observed output only when the second sale needs it",async t=>{
    const next=await tradeCryptoFixture("seller",undefined,undefined,market.arbiter,false,f.operator);
    t.after(next.close);
    const other=await newTradeMember(sender,next.seller,next.trade.id,next.data.generation,next.data.arbiter);
    next.data.maker={...next.data.maker,payoutKey:other.params.pubKey,address:other.address};
    await signDirectFixture(next);
    const snapshot=asDraft(next,terms),standing=fixtureStanding(other.id,other.actor);
    const expiresAt=new Date(Date.now()+30*86400000);
    const sibling={...available,expiresAt};
    assert.deepEqual(sibling.operatorKeyTweaks,tweaks);
    const extra={...sibling,operatorKeyTweaks:undefined,script:hex(input.pkScript),value:5000,txid:"cb".repeat(32),vout:0};
    let funds=[sibling,extra];
    const reads=t.mock.method(sender,"getSpendableVtxos",async()=>funds);
    assert.equal(await saleInputs(sender,snapshot,110330,journal),undefined,"unconfirmed publication cannot authorize another offer");
    const response={arkTxid:arkTx.id,finalArkTx:psbtString(await f.operator.sign(financialPSBT(request.signedArkTx))),
      signedCheckpointTxs:await Promise.all(checkpoints.map(async cp=>psbtString(await f.operator.sign(cp))))};
    const finalCheckpointTxs=await Promise.all(response.signedCheckpointTxs.map(async cp=>psbtString(await fundingKey.sign(financialPSBT(cp)))));
    await journal.prepare(arkTx.id,finalRecord({arkTxid:arkTx.id,finalCheckpointTxs},response));
    await journal.observe(arkTx.id,async()=>true);
    const restored=new FinancialJournal(seller.accountID,seller.recovery,await localFinancialReservations(seller.accountID,seller.recovery));
    const transport=new PinnedArkProvider(walletNetwork,()=>restored,seller.accountID,{
      current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
    } as never);
    transport.wallet=sender;
    const expected:SharedSale={signedArkTx:request.signedArkTx,descriptor:member.descriptor,vout:1};
    await t.test("restore and share the source sale script across offer versions",async()=>{
      const jointTerms={...terms,joint:true};
      const joint=await installSaleCoin(sender,asDraft(market,jointTerms),member);
      const jointScript=hex(joint.pkScript);
      assert.notEqual(jointScript,script);
      try{
        const [stored]=await collectContracts(sender.contractRepository,{script:jointScript});
        assert.ok(isOwnedContract(stored));
        const params:typeof stored.params=ownedLocator(stored).params;
        assert.equal(params.program,undefined);
        assert.equal(params.saleJoint,"1");
        const restored=ownedLocator({type:"arkade",params});
        assert.equal(hex(restored.sale!.pkScript),jointScript);
        assert.equal(restored.owner,owner);
        assert.throws(()=>ownedLocator({type:"arkade",params:{...params,saleJoint:"2"}}));
        const {arkTx}=buildOffchainTx([{txid:"ad".repeat(32),vout:0,value:110330,
          tapTree:input.encode(),tapLeafScript:input.forfeit()}],[{script:joint.pkScript,amount:110330n}],sender.serverUnrollScript);
        const signedArkTx=psbtString(await fundingKey.sign(arkTx));
        assert.equal(checkSharedSale(snapshot,{...expected,vout:0,signedArkTx}).joint,true);
        assert.equal(checkSharedSale(asDraft(next,jointTerms),expected).joint,undefined);
      }finally{await manager.deleteContract(jointScript);}
    });
    let selected:SharedSale|undefined,deferred:true|undefined;
    const send=t.mock.method(sender,"send",async(...[args]:Parameters<Wallet["send"]>)=>{
      const prep=transport["preparation"];
      assert.ok(prep?.kind==="funding"&&"recipients" in args);
      selected=prep.trade.sharedSale;
      deferred=prep.trade.deferSale;
      assert.deepEqual(args.selectedVtxos,[funds.at(-1)]);
      assert.equal(args.recipients.length,selected||deferred?1:2);
      return "selected";
    });
    const publish=(deferSale=false)=>transport.fundTrade(other,asDraft(next),async()=>standing,{deferSale,autoPairLimitSats:terms.limitSats,authorize:async()=>{}});
    await publish();
    assert.deepEqual(selected,expected);
    await publish(true);
    assert.deepEqual([selected,deferred],[expected,undefined],"sharing supersedes a deferred top-up");
    assert.equal(await saleInputs(sender,snapshot,110330,restored,new Map([[arkTx.id+":1",true]])),undefined,
      "an observed fill wins over a stale wallet snapshot");
    assert.deepEqual((await saleInputs(sender,snapshot,110330,restored,new Map([[arkTx.id+":0",true]])))?.shared,expected,
      "a different output of the same parent does not consume the sale");
    assert.equal(f.calls.graph,0);
    funds=[{...sibling,value:100000},extra];
    await publish(true);
    assert.deepEqual([selected,deferred],[undefined,true],"an undersized sibling stays untouched while awaiting a top-up");
    funds=[sibling,{...extra,value:115330}];
    await publish();
    assert.deepEqual([selected,deferred],[undefined,undefined]);
    funds=[sibling];
    await assert.rejects(publish,/more sats/);
    assert.equal(send.mock.callCount(),4,"the original sale cannot pay the next deposit");
    // The review saw a full balance. Select from the fresh spendable inputs
    // without changing the seller's cap or requiring a second approval.
    const initial=reads.mock.callCount();
    funds=[extra];
    await publish();
    assert.deepEqual([selected,deferred],[undefined,true],"only the deposit remains");
    funds=[{...extra,value:110330,txid:"cc".repeat(32),expiresAt:new Date(Date.now()+60000)},extra];
    await publish();
    assert.deepEqual([selected,deferred],[undefined,true],"the sale funds expire too early");
    funds=[{...extra,value:115330}];
    const operator=await sender.getOperatorInfo();
    info.mock.mockImplementationOnce(async()=>({...operator,vtxoMaxAmount:110330n}));
    await publish();
    assert.deepEqual([selected,deferred],[undefined,undefined],"each output fits separately");
    funds=[{...extra,value:60000,txid:"cc".repeat(32)},{...extra,value:55330,expiresAt:new Date(+expiresAt+60000)}];
    info.mock.mockImplementationOnce(async()=>({...operator,vtxoMaxAmount:110329n}));
    await publish();
    assert.deepEqual([selected,deferred],[undefined,true],"only the optional output exceeds the maximum");
    info.mock.mockImplementationOnce(async()=>({...operator,vtxoMaxAmount:4999n}));
    await assert.rejects(publish,/maximum output/);
    assert.equal(reads.mock.callCount()-initial,5,"one balance read per approval");
    const lock=()=>transport["selectTradeCoins"](sender,other,{...next.trade,state:"matched"},"lock",100000,{authorize:async()=>{}});
    const before=reads.mock.callCount();
    funds=[sibling,{...extra,value:125000}];
    assert.deepEqual((await lock()).coins,[funds[1]],"manual funding leaves an eligible sibling spendable");
    funds=[sibling,extra];
    assert.deepEqual((await lock()).coins,[sibling],"manual funding may spend the sibling when required");
    assert.equal(reads.mock.callCount()-before,2,"each lock uses just one wallet read");
    const bond=escrowContract(fundingTarget(snapshot,other.actor).binding).pkScript;
    const deposit=buildOffchainTx([{txid:extra.txid,vout:0,value:5000,tapTree:input.encode(),tapLeafScript:input.forfeit()}],
      [{script:bond,amount:5000n}],sender.serverUnrollScript);
    const req={signedArkTx:psbtString(await identity.sign(deposit.arkTx)),checkpointTxs:deposit.checkpoints.map(psbtString)};
    const saved={member:other,snapshot,destination:funding.destination,standing,offlinePairing:terms,
      sharedSale:expected,...await fundingOwnership(sender,parseSubmit(req))};
    for(const changed of [{sharedSale:{...expected,vout:0 as const}},{sharedSale:{...expected,descriptor:other.descriptor}},
      {deferSale:true as const},{offlinePairing:undefined}])assert.throws(()=>validateFunding(req,{...saved,...changed}));
    await restored.prepareFunding(req,saved);
    const resumed=savedMakerDeposit(restored,other,{autoPairLimitSats:terms.limitSats,deferSale:true})!;
    await manager.deleteContract(script);
    await restoreSaleCoins(sender,[resumed],()=>{});
    const [recovered]=await collectContracts(sender.contractRepository,{script});
    assert.equal(recovered.metadata?.signingDescriptor,member.descriptor,"the second listing retains the original wallet owner");
    const record=resumed.stages.get("submit");
    assert.ok(record?.stage==="submit");
    const deferredJournal=new FinancialJournal(next.seller.accountID,next.seller.recovery);
    await deferredJournal.prepareFunding(req,{...saved,sharedSale:undefined,deferSale:true});
    assert.equal(savedMakerDeposit(deferredJournal,other,{autoPairLimitSats:terms.limitSats})?.id,resumed.id,
      "a balance increase on retry resumes the exact deposit without adding an output");
    const grant=await approveOfflinePairing(sender,next.seller,record,contributionLocks(resumed.id,record));
    const authorized=JSON.parse(grant.consent.command.payload);
    assert.equal(authorized.saleTxid,arkTx.id);
    assert.equal(authorized.shared.owner,owner);
    assert.equal(authorized.shared.value,110330);
    assert.equal(authorized.shared.vout,1);
    assert.notEqual(authorized.shared.permit,authorized.permit);
    assert.equal(grant.consent.command.payload.includes(member.descriptor),false);
    const transfer=buildOffchainTx([{txid:"ad".repeat(32),vout:0,value:110330,tapTree:input.encode(),tapLeafScript:input.forfeit()}],
      [{script:sale.pkScript,amount:110330n}],sender.serverUnrollScript);
    const parent=psbtString(await identity.sign(transfer.arkTx));
    funds=[{...sibling,txid:transfer.arkTx.id,vout:0}];
    const read=t.mock.method(f.indexer,"getVirtualTxs",async()=>({txs:[parent]}));
    assert.deepEqual((await saleInputs(sender,snapshot,110330,restored))?.shared,
      {signedArkTx:parent,descriptor:member.descriptor,vout:0});
    assert.equal(read.mock.callCount(),1);
    read.mock.mockImplementation(async()=>({txs:[]}));
    await assert.rejects(saleInputs(sender,snapshot,110330,restored),/transfer is unavailable/);
    funds.push(extra);
    await publish();
    assert.deepEqual([selected,deferred],[undefined,true],"an unindexed sibling cannot block a new deposit");
    read.mock.mockImplementation(async()=>({txs:[parent,parent]}));
    await assert.rejects(publish,/transfer is unavailable/);
    funds=[{...sibling,expiresAt:new Date(Date.now()+1000)}];
    assert.equal(await saleInputs(sender,snapshot,110330,restored),undefined,"shared sales need full coverage");
  });
  await t.test("manual pairing can spend the original special bond and sale",async()=>{
    const bond={...d.locks[0],txid:arkTx.id,script:hex(arkTx.getOutput(0).script!)};
    const matched={...trade,state:"matched" as const,details:JSON.stringify({...d,offlinePairing:terms,
      locks:[bond,d.locks[1]],paymentReadyAt:undefined,deadline:undefined,timingProof:undefined})};
    const plan=settlementPlan(matched,{outcome:"pairing"}),maker=escrowSigner(seller,member);
    try{
      const bundle=await signSellerPairing(sender,plan,maker.signer,[available]);
      const {tx}=verifyMixedPayment(plan,bundle,member,false);
      for(const index of [0,1])assert.deepEqual(getArkPsbtFields(tx,index,OperatorKeyTweak),[tweaks]);
      assert.equal(tx.getOutput(1).amount,10330n);
      assert.equal(hex(tx.getOutput(1).script!),hex(input.pkScript));
    }finally{maker.raw.fill(0);}
  });
  await t.test("a different offer may spend the coin but cannot recreate that permission as change",async()=>{
    const next=await tradeCryptoFixture("seller",undefined,undefined,undefined,false,f.operator);
    try{
      const other=await newTradeMember(sender,next.seller,next.trade.id,next.data.generation,next.data.arbiter);
      next.data.maker={...next.data.maker,payoutKey:other.params.pubKey,address:other.address};
      await signDirectFixture(next);
      const snapshot=asDraft(next);
      const bond=escrowContract(fundingTarget(snapshot,other.actor).binding).pkScript;
      for(const change of [input.pkScript,sale.pkScript]){
        const built=buildOffchainTx([{...available,tapLeafScript:available.forfeitTapLeafScript}],
          [{script:bond,amount:5000n},{script:change,amount:105330n}],sender.serverUnrollScript);
        const submit={signedArkTx:psbtString(await identity.sign(built.arkTx)),checkpointTxs:built.checkpoints.map(psbtString)};
        const saved={member:other,snapshot,destination:funding.destination,standing:fixtureStanding(other.id,other.actor),
          ...await fundingOwnership(sender,parseSubmit(submit))};
        if(hex(change)===hex(input.pkScript)){
          validateFunding(submit,saved);
          assert.throws(()=>validateFunding(submit,{...saved,offlinePairing:terms}),/approved fixed sale/);
        }
        else assert.throws(()=>validateFunding(submit,saved),/unbound output/);
      }
    }finally{next.close();}
  });
  await t.test("interrupted payments use the same seller key for the recovery intent",async()=>{
    const state=await sender.walletRepository.getWalletState();
    assert.ok(state);
    await sender.walletRepository.saveWalletState({...state,settings:{...state.settings,hasPendingTx:true}});
    const pending=t.mock.method(f.provider,"getPendingTxs",async(_intent:Parameters<RestOperatorProvider["getPendingTxs"]>[0])=>[]);
    await sender.finalizePendingTxs([available]);
    const proof=financialPSBT(pending.mock.calls[0].arguments[0].proof);
    for(const index of [0,1])verifyTapscriptSignatures(proof,index,[owner],[],[1]);
    assert.deepEqual(getArkPsbtFields(proof,1,OperatorKeyTweak),[tweaks]);
  });
  const submit=t.mock.method(f.provider,"submitTx"),finalize=t.mock.method(f.provider,"finalizeTx");
  await f.send();
  const tx=financialPSBT(submit.mock.calls[0].arguments[0]);
  verifyTapscriptSignatures(tx,0,[owner]);
  assert.deepEqual(getArkPsbtFields(tx,0,OperatorKeyTweak),[tweaks]);
  const [,signed]=finalize.mock.calls[0].arguments as unknown as [string,string[]];
  verifyTapscriptSignatures(financialPSBT(signed[0]),0,[owner]);
});

test("ordinary SDK send delivers exact sats and returns the change to the sender",async()=>{
  const f=await fixture(),fetch=globalThis.fetch;let network=0;
  globalThis.fetch=async()=>{network++;throw new Error("routine payment must stay off-chain");};
  try {
    const id=await f.send();
    assert.deepEqual(f.coins.filter(c=>c.txid===id).map(c=>[c.vout,c.value]),[[0,10000],[1,32000]]);
    assert.equal(f.coins.find(c=>c.txid===id&&c.vout===0)?.script,hex(ArkAddress.decode(f.address).pkScript));
    const received=await f.receiver.getSpendableVtxos({requireSynced:true});
    assert.equal(received.reduce((sum,coin)=>sum+coin.value,0),10000);
    const change=await f.sender.getSpendableVtxos({requireSynced:true});
    assert.equal(change.reduce((sum,coin)=>sum+coin.value,0),32000);
    assert.equal(f.calls.submit,1);assert.equal(f.calls.finalize,1);
    assert.equal(f.calls.graph,0);assert.equal(network,0);
    assert.equal(f.calls.pendingHold,true);
  } finally {globalThis.fetch=fetch;await f.close();}
});

test("payment validation refuses other operators/networks, fractional or subdust values",async()=>{
  const f=await fixture();
  try {
    const operator=hex(f.sender.operatorPubkey),decoded=ArkAddress.decode(f.address);
    const wrongOperator=await SingleKey.fromRandomBytes().xOnlyPublicKey();
    assert.throws(()=>paymentAddress(new ArkAddress(wrongOperator,decoded.vtxoTaprootKey,"tark").encode(),operator,"tark"));
    assert.throws(()=>paymentAddress(new ArkAddress(decoded.serverPubKey,decoded.vtxoTaprootKey,"ark").encode(),operator,"tark"));
    for(const value of ["0","329","1.1","1e3","-1","9007199254740992"]) assert.throws(()=>paymentAmount(value));
    assert.equal(f.calls.submit,0);assert.equal(f.calls.finalize,0);
  } finally {await f.close();}
});

test("rechecking the SDK's own receive key needs no metadata write or script subscription",async t=>{
  const f=await fixture();
  try{
    const script=hex(ArkAddress.decode(f.address).pkScript);
    const [row]=await collectContracts(f.receiver.contractRepository,{script});
    assert.equal(row.metadata?.signingDescriptor,undefined);
    const saved={type:"default" as const,address:f.address,params:row.params,descriptor:await identityDescriptor(f.receiver.identity)};
    const update=t.mock.method(await f.receiver.getContractManager(),"updateContract");
    const subscribe=t.mock.method(f.indexer,"subscribeForScripts");
    await installOwnedContract(f.receiver,saved);
    await installOwnedContract(f.receiver,saved);
    await assert.rejects(installOwnedContract(f.receiver,{...saved,descriptor:await identityDescriptor(f.sender.identity)}));
    assert.equal(update.mock.callCount(),0);
    assert.equal(subscribe.mock.callCount(),0);
  }finally{await f.close();}
});

test("public SDK restores an unpaid HD output from its authenticated locator, rejects foreign bindings and advances allocation without scans",async()=>{
  const f=await fixture();let reopened:Wallet|undefined;
  const fetch=globalThis.fetch;let requests=0;
  try{
    const [allocated]=await f.sender.getNewAddresses({forceNew:true});
    const script=hex(ArkAddress.decode(allocated.address).pkScript);
    const [contract]=await collectContracts(f.sender.contractRepository, {script});
    const saved={type:"default" as const,address:allocated.address,descriptor:contract.metadata!.signingDescriptor as string,params:contract.params};
    globalThis.fetch=async()=>{requests++;throw new Error("HD locator recovery must not scan Bitcoin or Ark");};
    reopened=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:f.sender.identity,walletMode:"hd",settlementConfig:false,operatorProvider:f.provider,indexerProvider:f.indexer,onchainProvider:arkOnly,
      storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()}});
    await assert.rejects(installOwnedContract(f.receiver,saved));
    await assert.rejects(installOwnedContract(reopened,{...saved,address:await f.receiver.getAddress()}));
    // Discovery can already have installed the exact script without its locator.
    await (await reopened.getContractManager()).createContract({
      type:"default",params:saved.params,script,address:saved.address,metadata:{kept:true},
    });
    await installOwnedContract(reopened,saved);
    const [restored]=await collectContracts(reopened.contractRepository, {script});
    assert.deepEqual(restored.metadata,{kept:true,signingDescriptor:saved.descriptor});
    assert.deepEqual(restored.params,saved.params);
    const signer=await reopened.signerForDescriptor(saved.descriptor),original=await f.sender.signerForDescriptor(saved.descriptor);
    assert.equal(hex(await signer.xOnlyPublicKey()),hex(await original.xOnlyPublicKey()));
    const [next]=await reopened.getNewAddresses({forceNew:true});
    assert.notEqual(next.address,saved.address);assert.equal(requests,0);
  }finally{globalThis.fetch=fetch;await reopened?.dispose();await f.close();}
});


test("Ark-only balance matches public SDK available and recoverable buckets, not its total headline",async t=>{
  const f=await fixture();
  try{
    const ordinary=f.coins[0];
    f.coins.push({...ordinary,txid:"12".repeat(32),value:17000,isSwept:true,isPreconfirmed:false});
    f.coins.push({...ordinary,txid:"13".repeat(32),value:9000,isSpent:true,isPreconfirmed:false});
    await f.sender.getSpendableVtxos({withRecoverable:true,requireSynced:true,maxSyncAgeMs:0});
    // Isolate the SDK's balance arithmetic from the Bitcoin provider: routine
    // Arket snapshots must not invoke this combined Ark+boarding API.
    let boardingReads=0;
    t.mock.method(f.sender,"getBoardingUtxos",async()=>{boardingReads++;return [];});
    const reference=await f.sender.getBalance();
    assert.equal(boardingReads,1);
    const snapshot=await arkSnapshot(f.sender);
    assert.equal(boardingReads,1);
    assert.equal(Number(snapshot.availableSats),reference.available);
    assert.equal(Number(snapshot.recoverableSats),reference.recoverable);
    assert.equal(reference.total,59000);
    assert.equal(reference.available,42000);
    assert.equal(reference.recoverable,17000);
    assert.equal(f.calls.submit,0);assert.equal(f.calls.finalize,0);
  }finally{await f.close();}
});
