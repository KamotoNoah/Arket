import {readTradeChat} from "./trade-runtime";
import {
  rulingConsent, rulingDigest,
  rulingSigner,
  rulingUsesBitcoin,
  disputeRefreshProofBytes,
  originalDisputeLocks,
  verifyDispute,
  verifyRuling,
  chatCommitment,
  chatTranscriptDigest,
  payouts,
  participant,
  checkpointTrade,
  tradeCommandBytes,
  payoutExecutor,
  type TradeCommand,
  validatePayoutBundle,
  payoutTemplate,
  verifyTradePayment,
} from "../trade/model";
import {test} from "node:test";
import assert from "node:assert/strict";
import {approveFixtureRuling,disputeCryptoFixture,preparedPayoutFixture,ruleFixture} from "../../test/trade-fixture";
import {encryptEvidence,decryptEvidence,arbiterCommand,type SelectedEvidence} from "./dispute";
import {allocateContributions,contributionRoles,returnContributions,type Shares} from "../trade/terms";
import {signDisputeRefresh,signPayout,encryptTradeMessage} from "./trade";
import {psbtString, financialPSBT, withholdCheckpoints} from "./psbt";
import {sha256} from "@noble/hashes/sha2.js";
import {hex,NETWORK,COORDINATOR} from "../protocol";
import {signTrade,tradeKeys} from "./keys";
import {CHAIN} from "../deployment";
import {DefaultVtxo,SingleKey} from "@arkade-os/sdk";
import {encrypt,getConversationKey} from "nostr-tools/nip44";

for(const maker of ["buyer","seller"] as const)test(`a selected Bitcoin preparation cannot authorize Ark signing: ${maker}`,async()=>{
 const f=await disputeCryptoFixture(maker,"buyer");
 try{
  assert.equal(rulingUsesBitcoin(f.trade),false);
  const {approved}=await ruleFixture(f,returnContributions(maker),"either","buyer",true);
  assert.equal(rulingUsesBitcoin(f.trade),true);assert.equal(rulingUsesBitcoin(checkpointTrade(f.trade)),true);
  await assert.rejects(signPayout(f.wallet,f.buyer,f.buyerMember,f.trade,approved),/explicit exact consent/);
  const signed=f.data.rulingConsents![f.buyerMember.actor];signed.command.payload=signed.command.payload.replace('"bitcoinSelection":true','"bitcoinSelection":false');
  f.trade.details=JSON.stringify(f.data);assert.equal(rulingUsesBitcoin(f.trade),false);assert.throws(()=>verifyRuling(f.trade),/selection/);
 }finally{f.close();}
});

test("frozen transcript digest matches the coordinator's golden vector",()=>{
 const base:TradeCommand={network:NETWORK,coordinator:COORDINATOR,action:"chat",command_id:"11111111-1111-4111-8111-111111111111",
  actor:"00".repeat(32),trade_id:"22222222-2222-4222-8222-222222222222",expected_revision:"7",
  payload:JSON.stringify({cipher:"abc",commitment:"11".repeat(32)})};
 const proofs=[{command:base,signature:hex(Uint8Array.from({length:64},(_,i)=>i))},
  {command:{...base,command_id:"33333333-3333-4333-8333-333333333333",actor:"ff".repeat(32),
   payload:JSON.stringify({cipher:"xyz",commitment:"22".repeat(32)})},signature:"a5".repeat(64)}];
 assert.equal(chatTranscriptDigest(proofs),NETWORK==="mainnet"
  ?"d16d1473b65270ee5f0dd229142d64ad25e4e40de17a55be62548f6cbe5c9c27"
  :"8377440f0294773310c943420bcc20865b36a0611d4f2f6b545d9d815985031d");
 assert.equal(chatTranscriptDigest([]),"4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945");
});

for(const maker of ["buyer","seller"] as const)for(const selected of ["buyer","seller"] as const)
test(`either-trader ruling binds distinct branches and its accepted selection: ${maker}/${selected}`,async()=>{
 const f=await disputeCryptoFixture(maker);try{
  await ruleFixture(f,returnContributions(maker),"either",selected);
  const payload=JSON.parse(f.data.ruling!.command.payload),other=selected==="buyer"?"seller":"buyer";
  assert.notEqual(financialPSBT(payload.bundles.buyer.signedArkTx).id,financialPSBT(payload.bundles.seller.signedArkTx).id);
  verifyRuling(f.trade,payload.bundles[selected]);
  await assert.rejects(signPayout(f.wallet,f[other],f[`${other}Member`],f.trade,payload.bundles[other]));
  const full=await signPayout(f.wallet,f[selected],f[`${selected}Member`],f.trade,payload.bundles[selected]);
  verifyRuling(checkpointTrade(f.trade),full);
  const saved=structuredClone(f.data);
  f.trade.details=JSON.stringify({...saved,executor:other});assert.throws(()=>verifyRuling(f.trade),/selection/);
  f.data.rulingSelection!.signature="00".repeat(64);f.trade.details=JSON.stringify(f.data);assert.throws(()=>verifyRuling(f.trade),/selection/);
  f.trade.details=JSON.stringify({...saved,executor:undefined,rulingSelection:undefined,rulingConsents:undefined});verifyRuling(f.trade);
  await assert.rejects(signPayout(f.wallet,f[selected],f[`${selected}Member`],f.trade,payload.bundles[selected]));
 }finally{f.close();}
});

for(const maker of ["buyer","seller"] as const)for(const allocation of [
 {buyerBps:6000,sellerBps:3000,arbiterBps:1000},
 {buyerBps:0,sellerBps:0,arbiterBps:10000},
 {buyerBps:3333,sellerBps:3333,arbiterBps:3334},
] satisfies Shares[])test(`exact percentage payout: ${maker} maker, ${allocation.arbiterBps} bp arbitration fee`,async()=>{
 const f=await disputeCryptoFixture(maker);try{
  const rows=contributionRoles.map(role=>({role,...allocation}));
  const {template,approved}=await ruleFixture(f,rows,"buyer","buyer");
  const amounts=allocateContributions(f.trade,rows);
  const executor=payoutExecutor(f.trade),full=await signPayout(f.wallet,f[executor],f[`${executor}Member`],f.trade,approved);
  validatePayoutBundle(f.trade,full,template,[f.data.arbiter,participant(f.trade,executor).key]);
  const outputs=payouts(f.trade);assert.equal(outputs.reduce((sum,out)=>sum+out.amount,0n),110000n);
  assert.equal(outputs.filter(out=>out.owner===undefined).reduce((sum,out)=>sum+out.amount,0n),amounts.arbiter);
  for(const role of ["buyer","seller"] as const)verifyTradePayment(withholdCheckpoints(full),{destination:"fixture",member:f[`${role}Member`],snapshot:checkpointTrade(f.trade),pendingProof:full.pendingProof,checkpointTxs:full.checkpointTxs});
  const tampered=financialPSBT(full.signedArkTx);tampered.updateOutput(0,{amount:1n},true);
  assert.throws(()=>validatePayoutBundle(f.trade,{...full,signedArkTx:psbtString(tampered)},template,[f.data.arbiter]),/differs|output|allocation|amount|Financial/i);
 }finally{f.close();}
});

for(const maker of ["buyer","seller"] as const)for(const recipient of ["buyer","seller"] as const)test(`${maker}-maker three-row award to ${recipient} needs exact participant+arbiter signatures`,async()=>{
 const f=await disputeCryptoFixture(maker,recipient);try{
  verifyRuling(f.trade,f.approved);
  assert.deepEqual(payouts(f.trade).map(out=>out.amount),[110000n]);
  const peer=recipient==="buyer"?"seller":"buyer";
  if(recipient===maker){
    delete f.data.rulingConsents![f[`${peer}Member`].actor];f.trade.details=JSON.stringify(f.data);
  }
  const partial=f.approved;
  const full=await signPayout(f.wallet,f[recipient],f[`${recipient}Member`],f.trade,partial);
  validatePayoutBundle(f.trade,full,f.template,[participant(f.trade,recipient).key,f.data.arbiter]);
  assert.throws(()=>validatePayoutBundle(f.trade,f.approved,f.template,[participant(f.trade,recipient).key]),/Missing signatures/);
  for(const role of ["buyer","seller"] as const){
   verifyTradePayment(withholdCheckpoints(full),{destination:"fixture",member:f[`${role}Member`],snapshot:checkpointTrade(f.trade),pendingProof:full.pendingProof,checkpointTxs:full.checkpointTxs});
  }
  const saved=f.trade.details;
  delete f.data.rulingConsents![f[`${recipient}Member`].actor];f.trade.details=JSON.stringify(f.data);
  await assert.rejects(signPayout(f.wallet,f[recipient],f[`${recipient}Member`],f.trade,partial),/explicit exact consent|selection/);
  f.trade.details=saved;
  const altered=financialPSBT(full.signedArkTx);altered.updateOutput(0,{amount:1n},true);
  assert.throws(()=>verifyRuling(f.trade,{...full,signedArkTx:psbtString(altered)}),/differs/);
  for(const change of [{executor:"split"},{feeSats:"1"},{penaltySats:"1"},{generation:crypto.randomUUID()},{dispute:crypto.randomUUID()},{reviewed:false}]){
   const p={...JSON.parse(f.data.ruling!.command.payload),...change};
   const ruling=await arbiterCommand(f.arbiter,f.trade,"ruling",p);
   f.trade.details=JSON.stringify({...f.data,ruling});assert.throws(()=>verifyRuling(f.trade),/changes|differs|selection/);
  }
  f.trade.details=JSON.stringify({...f.data,ruling:{...f.data.ruling,signature:"00".repeat(64)}});assert.throws(()=>verifyRuling(f.trade),/signature/);
 }finally{f.close();}
});

test("one dispute statement discloses the complete frozen chat or no chat",async()=>{
 const raw=crypto.getRandomValues(new Uint8Array(32)),arbiter=SingleKey.fromPrivateKey(raw),f=await disputeCryptoFixture("buyer","buyer",undefined,arbiter);
 try{
  const messages=[f.buyer,f.seller].map((keys,index)=>{
   const text=index?"Second\nline":"First line",salt=hex(crypto.getRandomValues(new Uint8Array(32))),actor=index?f.sellerMember.actor:f.buyerMember.actor;
   const command:TradeCommand={...f.data.dispute!.command,command_id:crypto.randomUUID(),actor:index?f.sellerMember.actor:f.buyerMember.actor,
    action:"chat",payload:JSON.stringify({cipher:encryptTradeMessage(keys,f.trade,{text,salt}),commitment:chatCommitment(f.trade,actor,text,salt)})};
   return {id:command.command_id,actor:command.actor,text,salt,proof:{command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)}};
  });
  f.data.disputeTranscript=messages.map(message=>message.id);f.data.disputeTranscriptDigest=chatTranscriptDigest(messages.map(message=>message.proof));f.trade.details=JSON.stringify(f.data);
  const proofs=messages.map(message=>message.proof);
  for(const [keys,member] of [[f.buyer,f.buyerMember],[f.seller,f.sellerMember]] as const){
    const decoded=readTradeChat(keys,f.trade,member.actor,proofs,true);
    assert.deepEqual(decoded.map(({pending,...row})=>row),messages);
    assert.throws(()=>readTradeChat(keys,f.trade,member.actor,proofs.slice(1),true),/frozen transcript/);
    assert.throws(()=>readTradeChat(keys,f.trade,member.actor,[proofs[0],{...proofs[1],signature:"00".repeat(64)}],true),/signature is invalid/);
  }
  const ciphers=encryptEvidence(f.buyer,f.trade,{statement:"Only this statement",chatDisclosure:"all",messages});
  assert.ok(!JSON.stringify(ciphers).includes("Only this statement"));
  const command:TradeCommand={...f.data.dispute!.command,command_id:crypto.randomUUID(),action:"evidence",payload:JSON.stringify({generation:f.data.generation,
   dispute:f.data.dispute!.command.command_id,chatDisclosure:"all",chatIDs:f.data.disputeTranscript,ciphers})};
  const signed={command,signature:signTrade(tradeCommandBytes(command),f.buyer,f.trade.id)};
  assert.deepEqual(decryptEvidence(raw,f.trade,signed,messages.map(m=>m.proof)).messages.map(message=>message.text),["First line","Second\nline"]);
  assert.throws(()=>decryptEvidence(crypto.getRandomValues(new Uint8Array(32)),f.trade,signed));
  const none=encryptEvidence(f.buyer,f.trade,{statement:"No conversation needed",chatDisclosure:"none",messages:[]});
  const noneCommand:TradeCommand={...command,command_id:crypto.randomUUID(),payload:JSON.stringify({generation:f.data.generation,
   dispute:f.data.dispute!.command.command_id,chatDisclosure:"none",chatIDs:[],ciphers:none})};
  assert.deepEqual(decryptEvidence(raw,f.trade,{command:noneCommand,signature:signTrade(tradeCommandBytes(noneCommand),f.buyer,f.trade.id)}).messages,[]);
  assert.throws(()=>encryptEvidence(f.buyer,f.trade,{statement:"",chatDisclosure:"none",messages:[]}),/needs one statement/);
  assert.throws(()=>encryptEvidence(f.buyer,f.trade,{statement:"Omitted",chatDisclosure:"all",messages:[messages[0]]}),/complete frozen chat/);
  assert.throws(()=>encryptEvidence(f.buyer,f.trade,{statement:"Reordered",chatDisclosure:"all",messages:[...messages].reverse()}),/complete frozen chat/);
  assert.throws(()=>encryptEvidence(f.buyer,f.trade,{statement:"Hidden selection",chatDisclosure:"none",messages}),/no chat/);
  const alteredText=structuredClone(messages);alteredText[1].text="Different text attributed to the seller";
  assert.throws(()=>encryptEvidence(f.buyer,f.trade,{statement:"Forged text",chatDisclosure:"all",messages:alteredText}),/signed opening/);
  const unsafeEvidence=(value:SelectedEvidence)=>{
   const own=tradeKeys(f.buyer,f.trade.id),conversation=getConversationKey(own.chat,f.data.arbiter);
   try{
    const text=JSON.stringify({domain:"arket.dispute-evidence.v3",network:command.network,coordinator:command.coordinator,trade:f.trade.id,
     generation:f.data.generation,dispute:f.data.dispute!.command.command_id,author:own.actor,...value,messages:value.messages.map(({id,actor,text,salt})=>({id,actor,text,salt}))});
    const ciphers=[encrypt(JSON.stringify({index:0,count:1,text}),conversation)];
    const forged={...command,command_id:crypto.randomUUID(),payload:JSON.stringify({...JSON.parse(command.payload),ciphers})};
    return {command:forged,signature:signTrade(tradeCommandBytes(forged),f.buyer,f.trade.id)};
   }finally{own.persona.fill(0);own.chat.fill(0);conversation.fill(0);}
  };
  assert.throws(()=>decryptEvidence(raw,f.trade,unsafeEvidence({statement:"Forged peer text",chatDisclosure:"all",messages:alteredText}),messages.map(m=>m.proof)),/signed opening/);
  const changedProof=structuredClone(messages),ownCommand=changedProof[0].proof.command;
  changedProof[0].text="Changed original message";
  ownCommand.payload=JSON.stringify({cipher:encryptTradeMessage(f.buyer,f.trade,{text:changedProof[0].text,salt:changedProof[0].salt}),
   commitment:chatCommitment(f.trade,ownCommand.actor,changedProof[0].text,changedProof[0].salt)});
  changedProof[0].proof.signature=signTrade(tradeCommandBytes(ownCommand),f.buyer,f.trade.id);
  assert.throws(()=>decryptEvidence(raw,f.trade,unsafeEvidence({statement:"Re-signed own message",chatDisclosure:"all",messages:changedProof}),changedProof.map(m=>m.proof)),/changes the complete frozen chat/);
  const missingSalt=structuredClone(messages);delete (missingSalt[1] as Partial<typeof missingSalt[number]>).salt;
  assert.throws(()=>decryptEvidence(raw,f.trade,unsafeEvidence({statement:"Missing opening",chatDisclosure:"all",messages:missingSalt}),messages.map(m=>m.proof)),/chat opening/);
  f.trade.details=JSON.stringify({...f.data,generation:crypto.randomUUID()});assert.throws(()=>decryptEvidence(raw,f.trade,signed,messages.map(m=>m.proof)),/scope/);
 }finally{raw.fill(0);f.close();}
});

for(const maker of ["buyer","seller"] as const)test(`reusing a ruling ID cannot reuse consent for another valid allocation: ${maker} maker`,async()=>{
 const f=await disputeCryptoFixture(maker,"buyer");try{
  const original=f.data.ruling!,oldPayload=JSON.parse(original.command.payload);
  f.data.allocation=contributionRoles.map(role=>({role,buyerBps:0,sellerBps:10000,arbiterBps:0}));f.trade.details=JSON.stringify(f.data);
  const next=payoutTemplate(f.wallet,f.trade),payout={signedArkTx:psbtString(await f.arbiter.sign(next.arkTx)),
   checkpointTxs:await Promise.all(next.checkpoints.map(async tx=>psbtString(await f.arbiter.sign(tx)))),pendingProof:psbtString(await f.arbiter.sign(next.proof))};
  const command={...original.command,payload:JSON.stringify({...oldPayload,allocation:f.data.allocation,bundles:{buyer:payout}})};
  f.data.ruling={command,signature:hex(await f.arbiter.signMessage(sha256(tradeCommandBytes(command))))};f.trade.details=JSON.stringify(f.data);
  assert.throws(()=>verifyRuling(f.trade,payout),/selection/);
  const executor=payoutExecutor(f.trade),member=f[`${executor}Member`];
  assert.equal(rulingConsent(f.trade,member.actor),false,"an ID is not consent to changed signed bytes");
  await assert.rejects(signPayout(f.wallet,f[executor],member,f.trade,payout),/explicit exact consent|selection/);
 }finally{f.close();}
});

for(const alphabet of ["x","漢🙂"] as const)test(`bounded full-chat delivery survives restart and rejects missing/tampered parts (${alphabet})`,async t=>{
 const secret=crypto.getRandomValues(new Uint8Array(32)),arbiter=SingleKey.fromPrivateKey(secret),f=await disputeCryptoFixture("buyer","buyer",undefined,arbiter);
 try{
  const messages:SelectedEvidence["messages"]=[];let storedBytes=0;
  for(let index=0;;index++){
   const keys=index%2?f.seller:f.buyer,actor=index%2?f.sellerMember.actor:f.buyerMember.actor;
   const text=alphabet.repeat(2000).slice(0,2000),salt=hex(crypto.getRandomValues(new Uint8Array(32)));
   const command:TradeCommand={...f.data.dispute!.command,command_id:crypto.randomUUID(),actor,action:"chat",payload:JSON.stringify({cipher:encryptTradeMessage(keys,f.trade,{text,salt}),commitment:chatCommitment(f.trade,actor,text,salt)})};
   const proof={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)},size=Buffer.byteLength(JSON.stringify(proof));
   if(storedBytes+size>524288)break;storedBytes+=size;messages.push({id:command.command_id,actor,text,salt,proof});
  }
  assert.ok(messages.length>=20);
  f.data.disputeTranscript=messages.map(m=>m.id);f.data.disputeTranscriptDigest=chatTranscriptDigest(messages.map(m=>m.proof));f.trade.details=JSON.stringify(f.data);
  const ciphers=encryptEvidence(f.buyer,f.trade,{statement:"My statement\n"+"🙂".repeat(1900),chatDisclosure:"all",messages});
  const command:TradeCommand={...f.data.dispute!.command,command_id:crypto.randomUUID(),action:"evidence",payload:JSON.stringify({generation:f.data.generation,dispute:f.data.dispute!.command.command_id,chatDisclosure:"all",chatIDs:f.data.disputeTranscript,ciphers})};
  const sign=(c:TradeCommand)=>({command:c,signature:signTrade(tradeCommandBytes(c),f.buyer,f.trade.id)}),signed=sign(command),proofs=messages.map(m=>m.proof);
  assert.ok(ciphers.length>1);assert.ok(Buffer.byteLength(command.payload)<2*1024*1024);assert.ok(Buffer.byteLength(JSON.stringify(signed))<3*1024*1024);
  const restored=JSON.parse(JSON.stringify(signed));
  assert.deepEqual(decryptEvidence(new Uint8Array(secret),f.trade,restored,JSON.parse(JSON.stringify(proofs))).messages,messages);
  for(const parts of [ciphers.slice(1),[...ciphers].reverse(),[ciphers[0].slice(0,-4)+"AAAA",...ciphers.slice(1)]]){
   const changed={...command,payload:JSON.stringify({...JSON.parse(command.payload),ciphers:parts})};
   assert.throws(()=>decryptEvidence(secret,f.trade,sign(changed),proofs));
  }
  assert.throws(()=>decryptEvidence(secret,f.trade,signed,proofs.slice(1)));
  t.diagnostic(JSON.stringify({fixture:true,messages:messages.length,storedBytes,evidenceBytes:Buffer.byteLength(command.payload),parts:ciphers.length}));
 }finally{secret.fill(0);f.close();}
});

for(const opener of ["buyer","seller"] as const)test(`dispute refresh binds original locks, ANYONECANPAY forfeits and arbiter refresh proof: ${opener}`,async()=>{
 const f=await disputeCryptoFixture("buyer",opener);
 try{
  const originalLocks=structuredClone(f.data.locks),member=f[`${opener}Member`],keys=f[opener];
  const refresh=await signDisputeRefresh(keys,member,f.trade);
  const command:TradeCommand={command_id:crypto.randomUUID(),action:"dispute",actor:member.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,
   network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({generation:f.data.generation,previousState:"payment_sent",locks:originalLocks,refresh})};
  f.data.dispute={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};
  delete f.data.ruling;delete f.data.rulingConsents;delete f.data.rulingSelection;delete f.data.executor;
  f.trade.details=JSON.stringify(f.data);
  verifyDispute(f.trade);
  assert.deepEqual(originalDisputeLocks(f.trade),originalLocks);
  // Tampered refresh message or forfeit is rejected even before refresh execution.
  for(const bad of [{...refresh,message:"{}"},{...refresh,forfeits:[refresh.forfeits[0],refresh.forfeits[0]]}]){
   const c={...command,payload:JSON.stringify({generation:f.data.generation,previousState:"payment_sent",locks:originalLocks,refresh:bad})};
   const tampered={...f.data,dispute:{command:c,signature:signTrade(tradeCommandBytes(c),keys,f.trade.id)}};
   assert.throws(()=>verifyDispute({...f.trade,details:JSON.stringify(tampered)}),/refresh/);
  }
  const allocation=returnContributions("buyer");
  const {approved:originalPayout}=await ruleFixture(f,allocation,"either",opener);
  const prior={
    priorRuling:f.data.ruling,
    priorRulingConsent:f.data.rulingConsents![member.actor],
    priorRulingSelection:f.data.rulingSelection
  };
  // Simulate arbiter refresh into a new leaf txid with the same two escrow scripts and values.
  const leafTxid=hex(crypto.getRandomValues(new Uint8Array(32))),commitmentTxid=hex(crypto.getRandomValues(new Uint8Array(32)));
  const refreshedLocks=originalLocks.map((lock,vout)=>({...lock,txid:leafTxid,vout}));
  const proof={commitmentTxid,locks:refreshedLocks,refreshedAt:Math.floor(Date.now()/1000),signature:""};
  f.data.locks=refreshedLocks;f.data.refreshProof=proof;f.trade.details=JSON.stringify(f.data);
  proof.signature=hex(await f.arbiter.signMessage(sha256(disputeRefreshProofBytes(f.trade,f.data,proof))));
  f.trade.details=JSON.stringify(f.data);
  verifyDispute(f.trade);
  const reordered=proof.locks.map(({value,txid,vout,role,script})=>({value,txid,vout,role,script}));
  verifyDispute(f.trade,{...f.data,refreshProof:{...proof,locks:reordered}});
  assert.deepEqual(originalDisputeLocks(f.trade),originalLocks);
  Object.assign(f.data,prior);
  const {approved}=await ruleFixture(f,allocation,"either",opener);
  assert.notEqual(financialPSBT(approved.signedArkTx).id,financialPSBT(originalPayout.signedArkTx).id);
  verifyRuling(f.trade);
  verifyRuling(checkpointTrade(f.trade));
  const full=await signPayout(f.wallet,keys,member,checkpointTrade(f.trade),approved);
  verifyRuling(checkpointTrade(f.trade),full);
  const prepared=await preparedPayoutFixture(f);
  assert.equal(prepared.id,financialPSBT(full.signedArkTx).id);
  const restored=JSON.parse(JSON.stringify(checkpointTrade(f.trade)));
  for(const role of ["buyer","seller"] as const){
   assert.ok(payouts(restored).some(out=>out.owner===role));
   verifyTradePayment(withholdCheckpoints(full),{destination:"fixture",
    member:f[`${role}Member`],snapshot:restored,pendingProof:full.pendingProof,checkpointTxs:full.checkpointTxs});
  }
  const other=opener==="buyer"?"seller":"buyer";
  const changedEvidence={...JSON.parse(f.data.ruling!.command.payload),evidenceIDs:[crypto.randomUUID(),crypto.randomUUID()].sort()};
  f.data.ruling=await arbiterCommand(f.arbiter,f.trade,"ruling",changedEvidence);
  await approveFixtureRuling(f,opener);
  assert.throws(()=>verifyRuling(checkpointTrade(f.trade)),/evidence/);
  const unapproved={...f.data,executor:undefined,rulingConsents:undefined,rulingSelection:undefined};
  assert.equal(rulingSigner({...f.trade,details:JSON.stringify(unapproved)},other),false);
  await ruleFixture(f,allocation,"either",other);
  assert.throws(()=>verifyRuling(f.trade),/accepted award or executor/);
  // Forged refresh proof signature or altered refreshed lock value must fail closed.
  assert.throws(()=>verifyDispute({...f.trade,details:JSON.stringify({...f.data,refreshProof:{...proof,signature:"00".repeat(64)}})}),/signature/);
  const wrongLocks=refreshedLocks.map((l,i)=>i===0?{...l,value:l.value-1}:l);
  assert.throws(()=>verifyDispute({...f.trade,details:JSON.stringify({...f.data,locks:wrongLocks,refreshProof:{...proof,locks:wrongLocks}})}),/contribution/);
 }finally{f.close();}
});

for(const paid of [false,true])test(`restored seller can approve an arbitration payout after two quiet renewals (paid fallback: ${paid})`,async()=>{
 const f=await disputeCryptoFixture("buyer","seller");
 try{
  const original=structuredClone(f.data.locks);
  const opening=f.data.dispute!.command;
  const refresh=await signDisputeRefresh(f.buyer,f.buyerMember,f.trade);
  const command:TradeCommand={...opening,action:"payout",actor:f.buyerMember.actor,payload:JSON.stringify({locks:original,generation:f.data.generation,refresh,payout:f.early})};
  const consent={command,signature:signTrade(tradeCommandBytes(command),f.buyer,f.trade.id)};
  f.data.readinessRenewal=consent;
  const leaf=hex(crypto.getRandomValues(new Uint8Array(32)));
  f.data.locks=original.map((lock,vout)=>({...lock,txid:leaf,vout}));
  const proof={locks:f.data.locks,commitmentTxid:hex(crypto.getRandomValues(new Uint8Array(32))),refreshedAt:Math.floor(Date.now()/1000),signature:""};
  const message=JSON.stringify(["arket.readiness-refresh.v1",COORDINATOR,NETWORK,f.trade.policy_id,f.trade.id,f.data.generation,command.command_id,rulingDigest(consent),proof.commitmentTxid,proof.refreshedAt,proof.locks]);
  proof.signature=hex(await f.arbiter.signMessage(sha256(new TextEncoder().encode(message))));
  f.data.readinessProof=proof;
  f.trade.details=JSON.stringify(f.data);
  const signer=SingleKey.fromRandomBytes();
  const contract=new DefaultVtxo.Script({pubKey:await signer.xOnlyPublicKey(),serverPubKey:await f.operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:BigInt(CHAIN.exitDelay)}});
  const sponsor={signer,script:hex(contract.pkScript),feeSats:17,coin:{txid:"db".repeat(32),vout:1,value:5000,tapTree:contract.encode(),proofTapLeafScript:contract.forfeit(),forfeitTapLeafScript:contract.forfeit(),status:{confirmed:true}}};
  const secondCommand:TradeCommand={...opening,command_id:crypto.randomUUID(),actor:f.sellerMember.actor,action:"renew_escrow",payload:JSON.stringify({locks:f.data.locks,generation:f.data.generation,refresh:await signDisputeRefresh(f.seller,f.sellerMember,f.trade,paid?sponsor:undefined)})};
  const secondConsent={command:secondCommand,signature:signTrade(tradeCommandBytes(secondCommand),f.seller,f.trade.id)};
  const secondLeaf=hex(crypto.getRandomValues(new Uint8Array(32)));
  f.data.locks=f.data.locks.map(lock=>({...lock,txid:secondLeaf}));
  const secondProof={...proof,commitmentTxid:hex(crypto.getRandomValues(new Uint8Array(32))),locks:f.data.locks};
  const secondMessage=JSON.stringify(["arket.readiness-refresh.v1",COORDINATOR,NETWORK,f.trade.policy_id,f.trade.id,f.data.generation,secondCommand.command_id,rulingDigest(secondConsent),secondProof.commitmentTxid,secondProof.refreshedAt,secondProof.locks]);
  secondProof.signature=hex(await f.arbiter.signMessage(sha256(new TextEncoder().encode(secondMessage))));
  f.data.renewalHistory=[{consent,proof:secondProof}];
  f.trade.details=JSON.stringify(f.data);
  assert.throws(()=>originalDisputeLocks(f.trade),/authorization/);
  f.data.renewalHistory=[{consent:secondConsent,proof:secondProof}];
  f.trade.details=JSON.stringify(f.data);
  const renewedOpening={...opening,actor:f.sellerMember.actor,payload:JSON.stringify({previousState:"payment_sent",generation:f.data.generation,locks:f.data.locks,refresh:await signDisputeRefresh(f.seller,f.sellerMember,f.trade)})};
  f.data.dispute={command:renewedOpening,signature:signTrade(tradeCommandBytes(renewedOpening),f.seller,f.trade.id)};
  f.trade.details=JSON.stringify(f.data);
  assert.deepEqual(originalDisputeLocks(checkpointTrade(f.trade)),original);
  const {approved}=await ruleFixture(f,returnContributions("buyer"),"either","seller");
  const restored=checkpointTrade(f.trade);
  const signed=await signPayout(f.wallet,f.seller,f.sellerMember,restored,approved);
  verifyRuling(restored,signed);
 }finally{f.close();}
});

test("a ruling requires both statements before the deadline or an explicit elapsed cutoff for an empty review",async()=>{
 const f=await disputeCryptoFixture();
 try{
  const past=Math.floor(Date.now()/1000)-60,future=past+86400;
  const base=JSON.parse(f.data.ruling!.command.payload);
  async function review(statementDeadline:number|undefined,evidenceIDs:string[]|undefined,noStatementsAt?:number){
   const ruling=await arbiterCommand(f.arbiter,f.trade,"ruling",{...base,evidenceIDs,noStatementsAt});
   return {...f.trade,details:JSON.stringify({...f.data,executor:undefined,rulingSelection:undefined,rulingConsents:undefined,
     statementDeadline,ruling})};
  }
  const a=crypto.randomUUID(),b=crypto.randomUUID();
  for(const trade of [await review(future,[a]),await review(future,[a,a]),await review(future,[],future),
    await review(undefined,[]),await review(undefined,[a]),await review(undefined,[a,b].sort()),await review(0,[a]),
    await review(-1,[a]),await review(past+0.5,[a]),await review(past,[""]),await review(past,[a,a]),
    await review(past,[a,b].sort().reverse()),await review(past,[a,b,crypto.randomUUID()].sort()),await review(past,[]),await review(past,[],past-1),await review(past,undefined,past),
    await review(past,[a],past)])assert.throws(()=>verifyRuling(trade),/evidence/);
  for(const trade of [await review(future,[a,b].sort()),await review(past,[a]),await review(past,[],past)]){
   verifyRuling(trade);
   verifyRuling(checkpointTrade(trade));
   assert.throws(()=>verifyRuling({...trade,details:JSON.stringify({...JSON.parse(trade.details!),
     evidence:{[f.buyerMember.actor]:{command:{command_id:"substituted"}}}})}),/evidence/);
  }
 }finally{f.close();}
});
