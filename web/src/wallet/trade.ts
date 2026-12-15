import {signRenewalQueue} from "../trade/renewal-queue";
import {ownedContractHandler,ownedContractKey,type OwnedContractType} from "./owned-contract";
import {
  ArkAddress,
  SingleKey,
  classifyContractSigner,
  type OperatorInfo,
  collectContracts,
  contractSigner,
  parseHDDescriptor,
  type Contract,
  type Identity,
  type Wallet,
} from "@arkade-os/sdk";
import {encrypt,decrypt,getConversationKey} from "nostr-tools/nip44";
import {gunzipSync} from "fflate";
import {hex,fromBase64,NETWORK,type Trade} from "../protocol";
import {CHAIN,signerSuccessor} from "../deployment";
import {
  checkpointTrade,
  receivingAddress,
  details,
  disputeRefreshTemplate,
  ownedPayouts,
  participant,
  payoutExecutor,
  payoutTemplate,
  roleOf,
  rulingBundle,
  rulingConsent,
  rulingSigner,
  rulingUsesBitcoin,
  settlementPlan,
  takeReturnTemplate,
  validateDisputeRefresh,
  validatePayoutBundle,
  verifyPayoutPreparation,
  verifyRefundConsent,
  verifyReleaseConsent,
  verifyRuling,
  type DisputeRefresh,
  type EscrowRenewalSponsor,
  type Payout,
  type LockedOutput,
  type TradeInput,
  type TradeMember,
} from "../trade/model";
import {psbtString, withholdCheckpoints, financialPSBT, verifySubmissionResponse} from "./psbt";
import {escrowKey,tradeKeys,tradeActor,type WalletKeys} from "./keys";
import {escrowSigner as escrowOperator,rotationTarget,hasPayoutPreparation,sameEscrowLocks} from "../trade/lifecycle";
import {type FinancialJournal} from "./financial";
import {validatePayment} from "./payment";
import {MAX_RECOVERY_BYTES} from "./recovery";
import {timings} from "./timings";

const installedContracts = new WeakMap<Wallet, Set<string>>();
function rememberInstalledContract(wallet: Wallet, key: string) {
  let set = installedContracts.get(wallet);
  if (!set) {
    set = new Set();
    installedContracts.set(wallet, set);
  }
  set.add(key);
}
export async function newTradeMember(wallet:Wallet,keys:WalletKeys,id:string,generation:string,authority:string):Promise<TradeMember>{
  if(!/^[0-9a-f]{64}$/.test(authority))throw new Error("The original trade platform is unavailable.");
  timings.tradeMemberAllocations++;
  const [allocated]=await wallet.getNewAddresses({forceNew:true}),contract=allocated?.contract;
  if(!allocated||!contract||!["default","delegate"].includes(contract.type)||typeof allocated.signingDescriptor!=="string"||contract.metadata?.signingDescriptor!==allocated.signingDescriptor)throw new Error("Financial trade payout needs an allocated HD descriptor.");
  rememberInstalledContract(wallet,`${contract.type}:${contract.script}:${allocated.address}:${allocated.signingDescriptor}`);
  return {protocol:"arket.market.v1",coordinator:{network:NETWORK,authority},id,generation,actor:tradeActor(keys,id),address:allocated.address,type:contract.type as "default"|"delegate",descriptor:allocated.signingDescriptor,params:contract.params};
}
export async function installTradeMember(wallet:Wallet,keys:WalletKeys,member:TradeMember){
  if(member.protocol!=="arket.market.v1"||member.coordinator.network!==NETWORK||member.actor!==tradeActor(keys,member.id))
    throw new Error("Financial trade identity or protocol differs. Saved records and reservations are retained.");
  const previous=member.params.serverPubKey?.slice(-64),active=hex(wallet.operatorPubkey);
  if(active===CHAIN.signer.slice(2)&&signerSuccessor(previous,active)){
    const delegate=member.type==="delegate"?member.params.delegatePubKey:undefined;
    if(member.address!==receivingAddress(member.params.pubKey,previous,delegate))
      throw new Error("The original trade receiving contract differs from this wallet.");
    // The signed trade and its HD locator remain unchanged. Watch the exact
    // successor contract so the SDK can find and spend a migrated payout.
    await installOwnedContract(wallet,{...member,address:receivingAddress(member.params.pubKey,active,delegate),
      params:{...member.params,serverPubKey:active}});
    return;
  }
  await installOwnedContract(wallet,member);
}
// Update only the verified signing metadata through the wallet's manager. The
// pinned SDK replaces the metadata object, so start from the current row.
export async function restoreSigningDescriptor(wallet:Wallet,script:string,descriptor:string,
  matches:(contract:Contract)=>boolean,guard:()=>void=()=>{}){
  const manager=await wallet.getContractManager();
  const [current]=await collectContracts(wallet.contractRepository,{script});
  guard();
  if(!current||!matches(current))throw new Error("Financial recovered contract differs from the wallet's exact output.");
  if(current.metadata?.signingDescriptor!==descriptor)
    await manager.updateContract(script,{metadata:{...current.metadata,signingDescriptor:descriptor}});
}
export async function installOwnedContract(wallet:Wallet,contract:Pick<TradeMember,"descriptor"|"params"|"address">&{type?:OwnedContractType},force=false){
  const handler=ownedContractHandler(contract.type??"default",contract.params);
  if(!handler)throw new Error("Financial saved output contract is unsupported.");
  const signer=await contractSigner(wallet,contract.descriptor),script=handler.createScript(contract.params);
  const scriptHex=hex(script.pkScript),type=contract.type??"default",cacheKey=`${type}:${scriptHex}:${contract.address}:${contract.descriptor}`;
  if(hex(await signer.xOnlyPublicKey())!==ownedContractKey(contract.type??"default",contract.params)||contract.params.serverPubKey?.slice(-64)!==hex(wallet.operatorPubkey)||
    scriptHex!==hex(ArkAddress.decode(contract.address).pkScript))throw new Error("Financial saved HD output is not owned by this wallet.");
  if(!force&&installedContracts.get(wallet)?.has(cacheKey)){
    const [existing]=await collectContracts(wallet.contractRepository,{script:scriptHex});
    if(existing?.type===type&&existing.address===contract.address&&existing.metadata?.signingDescriptor===contract.descriptor)return;
  }
  if(parseHDDescriptor(contract.descriptor))await wallet.advanceSigningDescriptorWatermark(contract.descriptor);
  const installed=await (await wallet.getContractManager()).createContract({type,params:contract.params,script:scriptHex,address:contract.address,metadata:{signingDescriptor:contract.descriptor}});
  // SDK upsert keeps the existing row for the same script. A recovered
  // locator must also reach the signer when discovery already created that row.
  if(installed.metadata?.signingDescriptor!==contract.descriptor){
    await restoreSigningDescriptor(wallet,scriptHex,contract.descriptor,current=>
      current.type===type&&current.address===contract.address);
  }
  rememberInstalledContract(wallet,cacheKey);
}
export function escrowSigner(keys:WalletKeys,member:TradeMember){const raw=escrowKey(keys,member.id,member.generation);return {raw,signer:SingleKey.fromPrivateKey(raw)};}
export function tradeConversationKey(keys:WalletKeys,trade:Trade){
  const own=tradeKeys(keys,trade.id);
  try{
    const d=details(trade),peer=d.maker.actor===own.actor?d.taker:d.taker?.actor===own.actor?d.maker:undefined;
    if(!peer)throw new Error("Financial trade needs its matched peer.");
    return getConversationKey(own.chat,peer.chat);
  }finally{own.persona.fill(0);own.chat.fill(0);}
}

export function encryptTradeMessage(keys:WalletKeys,trade:Trade,value:{text:string;salt:string}){
  const conversation=tradeConversationKey(keys,trade);
  try{
    return encrypt(JSON.stringify(value),conversation);
  }finally{conversation.fill(0);}
}

export function decryptTradeMessage(cipher:string,conversation:Uint8Array){
  const packed=decrypt(cipher,conversation);
  if(packed.startsWith("gz:")){
    const compressed=fromBase64(packed.slice(3));
    const out=new Uint8Array(MAX_RECOVERY_BYTES);
    return JSON.parse(new TextDecoder().decode(gunzipSync(compressed,{out})));
  }
  return JSON.parse(packed);
}
export async function signPayout(wallet:Wallet,keys:WalletKeys,member:TradeMember,value:TradeInput,previous?:Payout):Promise<Payout>{
  const plan=settlementPlan(value),d=plan.details,withdrawal=d.outcome==="withdrawal",role=roleOf(plan,member.actor);
  if(d.renewedRelease&&(d.outcome||plan.state!=="releasing"||role!=="seller"||!previous))
    throw new Error("Renewed settlement requires the seller and the co-signed payout.");
  if(d.outcome==="early_refund"&&(role!==d.executor||!previous))throw new Error("Financial early return requires its owner and exact approval.");
  if(d.outcome==="dispute"){
    if(!role||!rulingSigner(plan,role,d))throw new Error("Financial ruling designates the other trader to settle.");
    if(!rulingConsent(plan,member.actor,d)||rulingUsesBitcoin(plan,d))throw new Error("Financial ruling requires your explicit exact consent before signing.");
    previous??=rulingBundle(plan,d);
    verifyRuling(plan,previous,d);
  }else if(previous&&(d.outcome==="refund"||withdrawal||d.outcome==="pairing"||role===payoutExecutor(plan,d))){
    verifyReleaseConsent(plan,previous,d);
  }
  const started=performance.now();
  const template=payoutTemplate(wallet,plan),identity=escrowSigner(keys,member);
  try{
    // The buyer can sign the exact return proposal with their cancellation
    // consent. Execution still requires both signed consents and the seller.
    if(d.outcome==="refund"&&!previous&&role!=="buyer")verifyRefundConsent(plan,{signedArkTx:psbtString(template.arkTx),checkpointTxs:template.checkpoints.map(psbtString),pendingProof:psbtString(template.proof)},true,d);
    const payout=previous?validatePayoutBundle(plan,previous,template,
      [withdrawal||d.renewedRelease||["dispute","early_refund","pairing"].includes(d.outcome??"")?d.arbiter:participant(plan,"buyer",d).key]):template;
    return {signedArkTx:psbtString(await identity.signer.sign(payout.arkTx)),
      checkpointTxs:await Promise.all(payout.checkpoints.map(async cp=>psbtString(await identity.signer.sign(cp)))),
      pendingProof:psbtString(await identity.signer.sign(payout.proof))};
  }finally{identity.raw.fill(0);timings.sdkPreparationMs+=performance.now()-started;}
}

// A quiet renewal can leave earlier approvals in the journal at the same
// generation. A retry must disclose the exact approval for the new inputs.
export async function prepareBuyerApproval(wallet:Wallet,keys:WalletKeys,member:TradeMember,value:TradeInput,
  journal:FinancialJournal,destination:()=>Promise<string>,current:()=>void,preSigned?:Payout){
  const plan=settlementPlan(value),d=plan.details;
  if(d.outcome||roleOf(plan,member.actor)!=="buyer"||member.id!==plan.trade.id||member.generation!==d.generation)
    throw new Error("Financial payout needs the current buyer's approval.");
  const template=d.readinessProof?payoutTemplate(wallet,plan):undefined;
  const id=template?.arkTx.id??[...journal.operations.values()].find(op=>{
    const saved=op.stages.get("submit"),payment=saved?.stage==="submit"?saved.payment?.trade:undefined;
    return payment?.purpose==="recipient-approval"&&payment.member.id===member.id&&payment.member.generation===d.generation;
  })?.id;
  const saved=id?await journal.saved(id,"submit"):undefined;
  current();
  if(saved){
    if(saved.stage!=="submit"||saved.protocol!=="arket.market.v1"||saved.payment?.trade?.purpose!=="recipient-approval")
      throw new Error("Financial trade buyer authorization is missing.");
    const retained=saved.payment.trade;
    if(retained.member.actor!==member.actor||retained.member.id!==member.id||retained.member.generation!==d.generation||
      retained.member.address!==member.address||!sameEscrowLocks(details(retained.snapshot).locks,d.locks))
      throw new Error("Financial saved buyer approval differs from the exact secured contributions.");
    if(!retained.checkpointTxs)throw new Error("Financial trade exact buyer checkpoint shares are missing.");
    const payout={...saved.request,checkpointTxs:retained.checkpointTxs,pendingProof:retained.pendingProof};
    validatePayoutBundle(plan,payout,template??payoutTemplate(wallet,plan),[participant(plan,"buyer",d).key]);
    return {payout,record:await journal.preparePayment(saved.request,saved.payment,current)};
  }
  if(id&&journal.operations.has(id))throw new Error("Financial trade buyer authorization is missing.");
  const payout=preSigned??await signPayout(wallet,keys,member,plan);
  const record=await journal.preparePayment(withholdCheckpoints({signedArkTx:payout.signedArkTx,checkpointTxs:payout.checkpointTxs}),
    {destination:await destination(),owned:ownedPayouts(plan,"buyer",d),trade:{member,snapshot:checkpointTrade(plan),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,purpose:"recipient-approval"}},current);
  return {payout,record};
}

export async function signTakeReturn(wallet:Wallet,keys:WalletKeys,member:TradeMember,candidate:Trade,locks:LockedOutput[]):Promise<Payout>{
  const terms=details(candidate);
  if(member.id!==candidate.id||member.generation!==terms.generation||member.actor!==terms.taker?.actor||
    member.actor!==tradeActor(keys,candidate.id)||member.address!==terms.taker.address||member.coordinator.authority!==terms.arbiter)
    throw new Error("The saved trade identity differs from the take return.");
  const payout=takeReturnTemplate(wallet,candidate,member.actor,locks);
  const {signer,raw}=escrowSigner(keys,member);
  try{
    if(hex(await signer.xOnlyPublicKey())!==terms.taker.key)throw new Error("The payer's escrow key differs from the approved take.");
    return {signedArkTx:psbtString(await signer.sign(payout.arkTx)),
      checkpointTxs:await Promise.all(payout.checkpoints.map(async cp=>psbtString(await signer.sign(cp)))),
      pendingProof:psbtString(await signer.sign(payout.proof))};
  }finally{raw.fill(0);}
}
// The SDK indexes deprecated keys by x-only key. Reject duplicate
// announcements before two clients can choose different cutoffs.
export function verifySignerMigration(previous:string,info:OperatorInfo){
  const records=info.deprecatedSigners?.filter(k=>k.pubkey?.slice(-64).toLowerCase()===previous);
  if(info.network===CHAIN.sdk&&info.signerPubkey===CHAIN.signer&&signerSuccessor(previous,CHAIN.signer.slice(2))&&
      info.sessionDuration>0n&&records?.length===1&&[previous,"02"+previous,"03"+previous].includes(records[0].pubkey)){
    const prior=classifyContractSigner(previous,info);
    if(prior.status==="DUE_NOW"||prior.status==="MIGRATABLE"&&prior.secondsUntilCutoff!>Number(info.sessionDuration))return;
  }
  throw new Error("Financial Ark could not confirm that the original escrow key can still be renewed.");
}

export async function signDisputeRefresh(keys:WalletKeys,member:TradeMember,value:TradeInput,sponsor?:EscrowRenewalSponsor&{signer:Identity},escrowExpiresAt?:number):Promise<DisputeRefresh>{
  const plan=settlementPlan(value),d=plan.details;
  if(member.id!==plan.trade.id||member.generation!==d.generation)throw new Error("Financial dispute refresh generation differs.");
  const nextSigner=rotationTarget(d);
  const template=disputeRefreshTemplate(plan.trade,member.actor,d,undefined,undefined,sponsor,nextSigner),identity=escrowSigner(keys,member);
  try{
    const proof=await identity.signer.sign(template.proof,sponsor?Array.from({length:d.locks.length+1},(_,i)=>i):undefined);
    const refresh:DisputeRefresh={
      proof:psbtString(sponsor?await sponsor.signer.sign(proof,[d.locks.length+1]):proof),
      message:template.message,
      forfeits:await Promise.all(template.forfeits.map(async (f,i)=>psbtString(await (sponsor&&i===d.locks.length?sponsor.signer:identity.signer).sign(f)))),
      ...(sponsor?{feeSats:sponsor.feeSats}:{}),
      ...(nextSigner?{nextSigner}:{}),
      ...(d.locks.length===2?{queue:await signRenewalQueue(template.proof,identity.signer,escrowExpiresAt)}:{}),
    };
    validateDisputeRefresh(plan.trade,d,d.locks,member.actor,refresh,undefined,
      sponsor?{...sponsor,ownerKey:hex(await sponsor.signer.xOnlyPublicKey())}:undefined);
    return refresh;
  }finally{identity.raw.fill(0);}
}
export async function preparePeerPayout(wallet:Wallet,member:TradeMember,value:TradeInput,destination:string,journal:FinancialJournal,current:()=>void=()=>{}){
  const plan=settlementPlan(value),trade=plan.trade,d=plan.details;
  if(!d.preparation||!d.released)throw new Error("Financial payout response is not yet available.");
  const role=roleOf(plan,member.actor);
  if(!role||role===payoutExecutor(plan,d)||member.id!==trade.id||member.generation!==d.generation||member.address!==participant(plan,role,d).address||member.coordinator.authority!==d.arbiter||member.coordinator.network!==NETWORK)
    throw new Error("Financial payout recovery belongs to another recipient or generation.");
  verifyPayoutPreparation(wallet,plan,d.preparation);current();
  const id=financialPSBT(d.released.signedArkTx).id;
  let submit=await journal.saved(id,"submit");current();
  if(!submit){
    // After renewal the buyer approved the distribution, not these new inputs.
    // Import only after the complete signed preparation was verified above.
    if(!d.renewedRelease&&!["refund","dispute","early_refund"].includes(d.outcome??""))throw new Error("Financial trade needs the exact saved buyer authorization.");
    await journal.preparePayment(withholdCheckpoints({signedArkTx:d.released.signedArkTx,checkpointTxs:d.released.checkpointTxs}),{destination,owned:ownedPayouts(plan,role,d),trade:{member,snapshot:checkpointTrade(plan),pendingProof:d.released.pendingProof,checkpointTxs:d.released.checkpointTxs,purpose:"recipient-approval"}},current);
    submit=await journal.saved(id,"submit");current();
  }
  if(submit?.stage!=="submit"||submit.protocol!=="arket.market.v1"||!submit.payment?.trade||submit.payment.trade.purpose!=="recipient-approval"||
    submit.payment.trade.member.id!==member.id||submit.payment.trade.member.actor!==member.actor||submit.payment.trade.member.generation!==d.generation||
    submit.payment.trade.snapshot.id!==trade.id||details(submit.payment.trade.snapshot).generation!==d.generation)
    throw new Error("Financial trade needs its exact saved recipient authorization.");
  validatePayment(submit.request,submit.payment);
  validatePayoutBundle(plan,{...submit.request,checkpointTxs:submit.payment.trade.checkpointTxs??submit.request.checkpointTxs,pendingProof:submit.payment.trade.pendingProof},payoutTemplate(wallet,plan),[]);
  verifySubmissionResponse(submit.request,d.preparation.response,escrowOperator(d));
  const final=await journal.finalRecord(submit,{arkTxid:id,finalCheckpointTxs:d.preparation.checkpoints},d.preparation.response);current();
  const record=await journal.prepare(id,final,current);await journal.checkpoint(record);current();return id;
}
// A summary discovers exact missing material; it never acknowledges a save or
// authorizes an effect. Only authenticated canonical journal phases satisfy it.
export async function recipientRecoveryRequired(member:TradeMember,summary:Trade,journal:FinancialJournal,current:()=>void=()=>{}){
  const recovery=summary.recipient_recovery;
  if(!recovery||member.id!==summary.id||member.generation!==recovery.generation||!roleOf(summary,member.actor))
    throw new Error("Financial recipient recovery summary belongs to another membership or generation.");
  const operations=recovery.recipients[member.actor]??[];
  if(operations.length>2||new Set(operations).size!==operations.length||operations.some(id=>!/^[0-9a-f]{64}$/.test(id)))
    throw new Error("Financial recipient recovery locators are invalid.");
  for(const id of operations)if(!await retainsRecipientPayout(journal,member,id,current))return true;
  return false;
}

async function retainsRecipientPayout(journal:FinancialJournal,member:TradeMember,id:string,current:()=>void):Promise<boolean> {
  const [submit,final]=await Promise.all([journal.saved(id,"submit"),journal.saved(id,"finalize")]);
  current();
  if(!submit||!final)return false;
  const terms=submit.stage==="submit"?submit.payment?.trade:undefined;
  if(submit.stage!=="submit"||submit.protocol!=="arket.market.v1"||!terms||terms.purpose!=="recipient-approval"||
    terms.member.id!==member.id||terms.member.actor!==member.actor||terms.member.generation!==member.generation||terms.member.address!==member.address||
    financialPSBT(submit.request.signedArkTx).id!==id||final.stage!=="finalize"||final.protocol!=="arket.market.v1"||final.request.arkTxid!==id||final.response.arkTxid!==id)
    throw new Error("Financial saved recipient recovery differs from its exact operation.");
  return true;
}

export async function recoverRecipientPayouts(wallet:Wallet,trade:Trade,actor:string,journal:FinancialJournal,options:{
  member:()=>Promise<TradeMember>;
  destination:()=>Promise<string>;
  observe:(id:string)=>Promise<void>;
  current:()=>void;
}) {
  const {current}=options;
  current();
  const d=details(trade);
  if(d.bitcoin||!hasPayoutPreparation(d))return;
  const plans=d.earlyCancellation
    ? Object.keys(d.earlyCancellation.returns).map(actor=>settlementPlan(trade,{outcome:"early_refund",actor,parsed:d}))
    : [settlementPlan(trade,{parsed:d})];
  const recipientPlans=plans.filter(plan=>{
    const terms=plan.details,role=roleOf(plan,actor);
    return !!terms.released&&!!terms.preparation&&!!role&&role!==payoutExecutor(plan,terms)&&ownedPayouts(plan,role,terms).length>0;
  });
  if(!recipientPlans.length)return;
  const member=await options.member();
  current();
  for(const plan of recipientPlans){
    const id=financialPSBT(plan.details.released!.signedArkTx).id;
    if(journal.operations.get(id)?.status==="observed")continue;
    const done=await journal.phase(id,"observed");
    current();
    if(done.value?.stage==="observed"&&done.value.arkTxid===id&&await retainsRecipientPayout(journal,member,id,current))continue;
    const destination=await options.destination();
    current();
    await preparePeerPayout(wallet,member,plan,destination,journal,current);
    current();
    await options.observe(id);
    current();
  }
}
export function tradeMembers(journal:FinancialJournal){
  const found=new Map<string,TradeMember>();
  for(const operation of journal.operations.values()){
    const submit=operation.stages.get("submit");if(submit?.stage!=="submit")continue;
    const member=submit.funding?.trade?.member??submit.payment?.trade?.member;if(member)found.set(member.id,member);
  }return found;
}
