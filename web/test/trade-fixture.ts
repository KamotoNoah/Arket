import {onchainAddress} from "../src/wallet/ark";
import {rateBytes} from "../src/trade/rates";
import {sha256} from "@noble/hashes/sha2.js";
import {ArkAddress,SingleKey,Transaction,VtxoScript,CSVMultisigTapscript,MultisigTapscript,type Wallet} from "@arkade-os/sdk";
import {newPhrase,deriveKeys,escrowKey,tradeIdentity,signTrade} from "../src/wallet/keys";
import {hex,unhex,NETWORK,COORDINATOR,POLICY,type Trade} from "../src/protocol";
import {CHAIN} from "../src/deployment";
import {
  binding,
  details,
  fundingTargets,
  selectTradeAmount,
  settlementPlan,
  takeAccountBinding,
  takeReturnTemplate,
  rulingBundle,
  tradeCommandBytes,
  matchProofBytes,
  timingProofBytes,
  rulingDigest,
  rulingSelectionBytes,
  approverRoles,
  type RulingApprovers,
  type Payout,
  type TradeCommand,
  type TradeDetails,
  type TradeMember,
  payoutTemplate,
} from "../src/trade/model";
import {escrowContract} from "../src/wallet/contracts";
import {allocateContributions,contributionRoles,type Allocation} from "../src/trade/terms";
import {signDisputeRefresh, signPayout} from "../src/wallet/trade";
import {psbtString} from "../src/wallet/psbt";

function fixtureAddress(owner:Uint8Array,operator:Uint8Array){
  const script=new VtxoScript([CSVMultisigTapscript.encode({pubkeys:[owner],timelock:{type:"seconds",value:BigInt(CHAIN.exitDelay)}}).script,
    MultisigTapscript.encode({pubkeys:[owner,operator]}).script]);
  return new ArkAddress(operator,script.pkScript.slice(2),CHAIN.hrp).encode();
}

// Cryptographic fixture only: public SDK construction/signing and random keys,
// with synthetic outpoints. No provider mutation, Bitcoin, relay or funds.
export async function tradeCryptoFixture(makerRole:"buyer"|"seller"="buyer",arbiterKey?:string,owners={buyer:deriveKeys(newPhrase()),seller:deriveKeys(newPhrase())},arbiter=SingleKey.fromRandomBytes(),paired=true,operator=SingleKey.fromRandomBytes(),publication=false){
  const {buyer,seller}=owners;
  const op=await operator.xOnlyPublicKey(),id=crypto.randomUUID(),generation=crypto.randomUUID();
  async function person(keys:typeof buyer){const raw=escrowKey(keys,id,generation);try{return {actor:tradeIdentity(keys,id).actor,key:hex(await SingleKey.fromPrivateKey(raw).xOnlyPublicKey()),
    chat:tradeIdentity(keys,id).chatPublicKey,bitcoinAddress:await onchainAddress(keys.bitcoin),address:fixtureAddress(await keys.bitcoin.xOnlyPublicKey(),op)};}finally{raw.fill(0);}}
  const bp=await person(buyer),sp=await person(seller),a=arbiterKey??hex(await arbiter.xOnlyPublicKey());
  const rate={currency:"USD",rate:"100000",as_of:"2026-11-03T00:00:00Z",source:"Yadio",signature:""};
  rate.signature=hex(await arbiter.signMessage(sha256(rateBytes(rate))));
  const matchedAt=Math.floor(Date.now()/1000),window=86400,paymentReadyAt=matchedAt+1;
  const data:TradeDetails={...(publication?{latestMatchAt:matchedAt+86400+1800,directFunding:{fundingWindow:10800}}:{}),minimumFiat:"10000",window,matchedAt,paymentReadyAt,deadline:paymentReadyAt+window,paymentMethods:["ach"],paymentOptions:[{method:"ach",class:"regular",seconds:window}],publicDuration:86400,paymentMethod:"ach",rate,acceptedRate:rate,generation,maker:makerRole==="buyer"?bp:sp,taker:makerRole==="buyer"?sp:bp,
    arbiter:a,operator:hex(op),feeAddress:fixtureAddress(unhex(a),op),delay:CHAIN.exitDelay,...(paired?{makerBondPaired:true as const}:{}),locks:[],makerConsent:{} as TradeDetails["makerConsent"]};
  // The fixture carries the same authenticated match stamp the coordinator
  // signs at the live matched transition; when the caller supplies an
  // external arbiter, that coordinator stamps its own trade instead.
  if(!arbiterKey){
    data.matchProof={window,matchedAt,signature:hex(await arbiter.signMessage(sha256(matchProofBytes(id,data))))};
    // The fixture's trade is already funded, so it carries the coordinator's
    // authenticated readiness clock exactly as the payout transition stamps it.
    const timing={method:data.paymentMethod,window,readyAt:paymentReadyAt,deadline:data.deadline!};
    data.timingProof={...timing,signature:hex(await arbiter.signMessage(sha256(timingProofBytes(id,generation,timing))))};
  }
  const trade:Trade={id,revision:"5",state:"payment_sent",trade_window:window,maker_role:makerRole,maker:data.maker.actor,taker:data.taker!.actor,
    principal_sats:"100000",minimum_sats:"100000",maximum_sats:"100000",maximum_fiat_minor:"10000",fiat_currency:"USD",fiat_minor:"10000",policy_id:POLICY,maker_bond_sats:"5000",taker_bond_sats:"5000",maker_fee_sats:"500",taker_fee_sats:"1000",fixture:true,details:JSON.stringify(data)};
  for(const role of ["maker_bond","taker_bond","principal"] as const){
    data.locks.push({role,txid:hex(crypto.getRandomValues(new Uint8Array(32))),vout:0,value:role==="principal"?100000:Number(trade.maker_bond_sats),script:hex(escrowContract(binding({...trade,details:JSON.stringify(data)},role)).pkScript)});
  }
  trade.details=JSON.stringify(data);
  const member=(who:typeof bp):TradeMember=>({protocol:"arket.market.v1",coordinator:{network:NETWORK,authority:data.arbiter},id,generation,actor:who.actor,address:who.address,descriptor:"fixture not used for escrow signing",params:{}});
  const buyerMember=member(bp),sellerMember=member(sp);
  const checkpointTapscript=await fixtureCheckpointScript();
  const wallet={serverUnrollScript:CSVMultisigTapscript.decode(Uint8Array.from(checkpointTapscript.match(/../g)!,b=>parseInt(b,16))),
    arkProvider:{async getInfo(){throw new Error("Payout construction must use public SDK state, without fetching info.");}}} as unknown as Wallet;
  const template=await payoutTemplate(wallet,trade),early=await signPayout(wallet,buyer,buyerMember,trade);data.payout=early;trade.details=JSON.stringify(data);
  const release:TradeCommand={command_id:crypto.randomUUID(),action:"release",actor:sp.actor,trade_id:id,expected_revision:trade.revision,
    network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({payout:early})};
  data.releaseConsent={command:release,signature:signTrade(tradeCommandBytes(release),seller,id)};trade.details=JSON.stringify(data);
  return {buyer,seller,arbiter,operator,trade,data,wallet,template,buyerMember,sellerMember,early,checkpointTapscript,
    close(){for(const keys of [buyer,seller]){keys.recovery.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);}}};
}

export async function withdrawalCryptoFixture(makerRole:"buyer"|"seller"="buyer",arbiterKey?:string){
  const f=await tradeCryptoFixture(makerRole,arbiterKey,undefined,undefined,false,undefined,!!arbiterKey),maker=makerRole==="buyer"?f.buyer:f.seller;
  f.data.outcome="withdrawal";f.data.taker=undefined;f.data.takerConsent=undefined;
  f.data.locks=f.data.locks.filter(lock=>lock.role==="maker_bond");delete f.data.payout;delete f.data.releaseConsent;
  delete f.trade.taker;f.trade.state="listed";f.trade.details=JSON.stringify(f.data);
  const template=payoutTemplate(f.wallet,f.trade),unsigned={signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)};
  const command:TradeCommand={command_id:crypto.randomUUID(),action:"withdraw",actor:f.data.maker.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,
    network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({payout:unsigned})};
  return {...f,template,unsigned,maker,member:makerRole==="buyer"?f.buyerMember:f.sellerMember,
    consent:{command,signature:signTrade(tradeCommandBytes(command),maker,f.trade.id)}};
}

export async function refundCryptoFixture(makerRole:"buyer"|"seller"="buyer",arbiterKey?:string,roles?:TradeDetails["locks"][number]["role"][]){
  const f=await tradeCryptoFixture(makerRole,arbiterKey,undefined,undefined,!roles);
  f.trade.state=roles?"matched":"funded";f.data.outcome="refund";delete f.data.releaseConsent;delete f.data.payout;
  if(roles)f.data.locks=f.data.locks.filter(lock=>roles.includes(lock.role));
  f.trade.details=JSON.stringify(f.data);
  const template=payoutTemplate(f.wallet,f.trade),unsigned={signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)};
  for(const [action,keys,member]of [["cancel",f.seller,f.sellerMember],["refund",f.buyer,f.buyerMember]] as const){
    const command:TradeCommand={command_id:crypto.randomUUID(),action,actor:member.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,
      network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({payout:unsigned,...(action==="cancel"?{previousState:f.trade.state}:{})})};
    const signed={command,signature:signTrade(tradeCommandBytes(command),keys,f.trade.id)};
    if(action==="cancel")f.data.cancellation=signed;else f.data.refundConsent=signed;
  }
  f.trade.state="refunding";f.trade.details=JSON.stringify(f.data);
  const early=await signPayout(f.wallet,f.buyer,f.buyerMember,f.trade);f.data.payout=early;f.trade.details=JSON.stringify(f.data);
  return {...f,template,unsigned,early};
}

export async function disputeCryptoFixture(makerRole:"buyer"|"seller"="buyer",executor:"buyer"|"seller"="buyer",owners?:Parameters<typeof tradeCryptoFixture>[2],arbiter?:SingleKey){
 const f=await tradeCryptoFixture(makerRole,undefined,owners,arbiter);
 f.data.executor=executor;f.trade.details=JSON.stringify(f.data);
 delete f.data.payout;delete f.data.releaseConsent;f.trade.state="disputed";
 const refresh=await signDisputeRefresh(f.buyer,f.buyerMember,f.trade);
 const command:TradeCommand={command_id:crypto.randomUUID(),action:"dispute",actor:f.buyerMember.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,
  network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({generation:f.data.generation,previousState:"payment_sent",locks:f.data.locks,refresh})};
 f.data.dispute={command,signature:signTrade(tradeCommandBytes(command),f.buyer,f.trade.id)};
 f.data.outcome="dispute";f.trade.details=JSON.stringify(f.data);
 const allocation=contributionRoles.map(role=>({role,buyerBps:executor==="buyer"?10000:0,sellerBps:executor==="seller"?10000:0,arbiterBps:0}));
 const {template,approved}=await ruleFixture(f,allocation,executor,executor);
 return {...f,template,approved};
}

export async function approveFixtureRuling(f:Awaited<ReturnType<typeof tradeCryptoFixture>>,executor:"buyer"|"seller",bitcoinSelection=false){
 const member=f[`${executor}Member`],command:TradeCommand={command_id:crypto.randomUUID(),actor:member.actor,trade_id:f.trade.id,expected_revision:f.trade.revision,
  network:NETWORK,coordinator:COORDINATOR,action:"accept_ruling",payload:JSON.stringify({generation:f.data.generation,ruling:f.data.ruling!.command.command_id,rulingDigest:rulingDigest(f.data.ruling!),executor,...bitcoinSelection?{bitcoinSelection:true}:{}})};
 const consent={command,signature:signTrade(tradeCommandBytes(command),f[executor],f.trade.id)};
 f.data.executor=executor;f.data.rulingConsents={[member.actor]:consent};f.data.rulingSelection={consentDigest:rulingDigest(consent),signature:""};f.trade.details=JSON.stringify(f.data);
 f.data.rulingSelection.signature=hex(await f.arbiter.signMessage(sha256(rulingSelectionBytes(f.trade))));f.trade.details=JSON.stringify(f.data);
}
export async function ruleFixture(f:Awaited<ReturnType<typeof tradeCryptoFixture>>,allocation:Allocation,approvers:RulingApprovers,executor:"buyer"|"seller",bitcoinSelection=false){
 const {arbiterCommand}=await import("../src/wallet/dispute");
 f.data.outcome="dispute";f.data.allocation=allocation;f.data.approvers=approvers;delete f.data.rulingSelection;delete f.data.rulingConsents;delete f.data.released;
 const bundles:Partial<Record<"buyer"|"seller",Payout>>={};let template!:ReturnType<typeof payoutTemplate>;
 for(const role of approverRoles(approvers)){
  f.data.executor=role;f.trade.details=JSON.stringify(f.data);const plan=payoutTemplate(f.wallet,f.trade);
  const approved={signedArkTx:psbtString(await f.arbiter.sign(plan.arkTx)),checkpointTxs:await Promise.all(plan.checkpoints.map(async cp=>psbtString(await f.arbiter.sign(cp)))),pendingProof:psbtString(await f.arbiter.sign(plan.proof))};
  bundles[role]=approved;if(role===executor)template=plan;
 }
 delete f.data.executor;
 f.data.ruling=await arbiterCommand(f.arbiter,f.trade,"ruling",{generation:f.data.generation,dispute:f.data.dispute!.command.command_id,allocation,approvers,
  feeSats:allocateContributions(f.data.locks,allocation).arbiter.toString(),penaltySats:"0",reviewed:true,evidenceIDs:f.data.priorRuling?JSON.parse(f.data.priorRuling.command.payload).evidenceIDs:[crypto.randomUUID()],bundles});
 f.trade.details=JSON.stringify(f.data);await approveFixtureRuling(f,executor,bitcoinSelection);
 return {template,approved:bundles[executor]!};
}

// Exact public response/final-checkpoint material, built with the same SDK
// signers as the browser executor. No provider or Bitcoin effect occurs here.
export async function preparedPayoutFixture(f:Awaited<ReturnType<typeof tradeCryptoFixture>>,terminal=true){
 const d=details(f.trade),decode=(value:string)=>Transaction.fromPSBT(Uint8Array.from(atob(value),c=>c.charCodeAt(0)));
 if(d.outcome==='dispute')d.released=rulingBundle(f.trade);
 else d.released={signedArkTx:psbtString(await f.arbiter.sign(decode(f.early.signedArkTx))),
  checkpointTxs:await Promise.all(f.early.checkpointTxs.map(async cp=>psbtString(await f.arbiter.sign(decode(cp))))),
  pendingProof:psbtString(await f.arbiter.sign(decode(f.early.pendingProof)))};
 f.trade.details=JSON.stringify(d);
 const executor=d.outcome==='dispute'?d.executor!:'seller',signed=await signPayout(f.wallet,f[executor],f[`${executor}Member`],f.trade,d.released);
 const {withholdCheckpoints}=await import('../src/wallet/psbt');
 const request=withholdCheckpoints({signedArkTx:signed.signedArkTx,checkpointTxs:signed.checkpointTxs});
 d.preparation={response:{arkTxid:decode(signed.signedArkTx).id,finalArkTx:psbtString(await f.operator.sign(decode(signed.signedArkTx))),
  signedCheckpointTxs:await Promise.all(request.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(decode(cp)))))},
  checkpoints:await Promise.all(signed.checkpointTxs.map(async cp=>psbtString(await f.operator.sign(decode(cp)))))};
 f.trade.state=terminal?d.outcome==='dispute'?'resolved':d.outcome==='refund'?'refunded':'completed':d.outcome==='dispute'?'adjudicating':d.outcome==='refund'?'refunding':'releasing';
 f.trade.details=JSON.stringify(d);return {id:d.preparation.response.arkTxid,preparation:d.preparation};
}

// Build an exact take return for a synthetic, independently observed contribution.
// The Go fixture owns the persona signature and coordinator archive.
export async function takeReturnFixture(offer:Trade, actor:string, operation:string, fiat:string,
  rate:TradeDetails["rate"], checkpoint:string, batch=false){
  const keys=deriveKeys(newPhrase()), d=details(offer);
  const raw=escrowKey(keys,offer.id,d.generation);
  try{
    const signer=SingleKey.fromPrivateKey(raw);
    const person={actor,key:hex(await signer.xOnlyPublicKey()),chat:tradeIdentity(keys,offer.id).chatPublicKey,bitcoinAddress:await onchainAddress(keys.bitcoin),address:fixtureAddress(await keys.bitcoin.xOnlyPublicKey(),unhex(d.operator))};
    const selected=selectTradeAmount(offer,fiat,rate,d);
    const candidate={...selected,taker:actor,details:JSON.stringify({...details(selected),taker:person})};
    const locks=fundingTargets(candidate,actor).map(({binding,value},vout)=>({
      role:binding.role,txid:operation,vout,value,script:hex(escrowContract(binding).pkScript)
    }));
    const wallet={serverUnrollScript:CSVMultisigTapscript.decode(unhex(checkpoint))};
    const template=takeReturnTemplate(wallet,candidate,actor,locks);
    const payout={signedArkTx:psbtString(await signer.sign(template.arkTx)),
      checkpointTxs:await Promise.all(template.checkpoints.map(async tx=>psbtString(await signer.sign(tx)))),
      pendingProof:psbtString(await signer.sign(template.proof))};
    const member:TradeMember={protocol:"arket.market.v1",coordinator:{network:NETWORK,authority:d.arbiter},id:offer.id,generation:d.generation,actor,address:person.address,descriptor:"fixture",params:{}};
    const refresh=batch?await signDisputeRefresh(keys,member,settlementPlan(candidate,{locks,outcome:"early_refund",executor:offer.maker_role==="seller"?"buyer":"seller"})):undefined;
    return {person,locks,payout,refresh,principal:selected.principal_sats,
      take:{rail:"ark",role:offer.maker_role==="seller"?"buyer":"seller",returnAddress:person.address,
        accountBinding:takeAccountBinding(actor,offer.id,d.generation)}};
  }finally{raw.fill(0);keys.coordination.fill(0);keys.lifecycles.fill(0);keys.recovery.fill(0);}
}

export async function fixtureCheckpointScript(){
  const signer=SingleKey.fromRandomBytes();
  return hex(CSVMultisigTapscript.encode({pubkeys:[await signer.xOnlyPublicKey()],timelock:{type:"seconds",value:4096n}}).script);
}
