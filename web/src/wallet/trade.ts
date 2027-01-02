import {signRenewalQueue} from "../trade/renewal-queue";
import {
  walletContractScript, walletContractKey, type WalletContractType,
  ArkAddress,
  SingleKey,
  classifyContractSigner,
  type OperatorInfo,
  collectContracts,
  type ExtendedVirtualCoin,
  contractSigner,
  identityDescriptor,
  parseHDDescriptor,
  type Contract,
  type Identity,
  type Wallet,
} from "@arkade-os/sdk";
import {encrypt,decrypt,getConversationKey} from "nostr-tools/nip44";
import type {components} from "../api.gen";
import {TradeValidationError,hex,NETWORK,COORDINATOR,type Trade} from "../protocol";
import {CHAIN,signerSuccessor} from "../deployment";
import {
  checkpointTrade,
  receivingAddress,
  details,
  disputeRefreshTemplate,
  payouts,
  participant,
  payoutExecutor,
  payoutTemplate,
  payoutTransactions,
  sellerPairingOutputs,
  tradeInputs,
  type SettlementPlan,
  roleOf,
  rulingBundle,
  rulingConsent,
  rulingSigner,
  rulingUsesBitcoin,
  settlementPlan,
  pairedDeposit,
  pairedPenaltyTemplate,
  jointMakerBond,
  jointRefundTemplate,
  takeReturnTemplate,
  takeTimeoutPayload,
  tradeCommandBytes,
  tradeCommandPayload,
  validateDisputeRefresh,
  validatePayoutBundle,
  verifyPayoutPreparation,
  verifyRefundConsent,
  verifyReleaseConsent,
  verifyRuling,
  type DisputeRefresh,
  type EscrowRenewalSponsor,
  type Payout,
  type TradeCommand,
  type LockedOutput,
  type TradeInput,
  type TradeMember,
  verifyTradePayment,
} from "../trade/model";
import {walletContractSigner} from "./contract-signing";
import {isOwnedContract} from "./sale-coin";
import {MAX_ARK_INPUTS, MAX_ARK_PSBT_CHARS, psbtString, withholdCheckpoints, financialPSBT} from "./psbt";
import {escrowKey,signTrade,tradeKeys,tradeActor,type WalletKeys} from "./keys";
import {rotationTarget,hasPayoutPreparation,jointPaymentReady,sameEscrowLocks} from "../trade/lifecycle";
import {finalRecord,type FinancialJournal,type FundingApproval} from "./financial";
import {timings} from "./timings";

// SDK allocation alone doesn't prove ownership. Remember only the public
// leaf after checking the descriptor against this wallet's fixed identity.
const installedContracts = new WeakMap<Wallet, Map<string, {owner?:string}>>();
function rememberInstalledContract(wallet: Wallet, key: string, owner?:string) {
  let contracts = installedContracts.get(wallet);
  if (!contracts) {
    contracts = new Map();
    installedContracts.set(wallet, contracts);
  }
  contracts.set(key,{owner});
}
export async function newTradeMember(wallet:Wallet,keys:WalletKeys,id:string,generation:string,authority:string):Promise<TradeMember>{
  if(!/^[0-9a-f]{64}$/.test(authority))throw new TradeValidationError("The original trade platform is unavailable.");
  timings.tradeMemberAllocations++;
  const [allocated]=await wallet.getNewAddresses({forceNew:true}),contract=allocated?.contract;
  if(!allocated||!contract||contract.type!=="default"||typeof allocated.signingDescriptor!=="string"||contract.metadata?.signingDescriptor!==allocated.signingDescriptor)throw new Error("Financial trade payout needs an allocated HD descriptor.");
  rememberInstalledContract(wallet,`${contract.type}:${contract.script}:${allocated.address}:${allocated.signingDescriptor}`);
  return {protocol:"arket.market.v1",coordinator:{network:NETWORK,authority},id,generation,actor:tradeActor(keys,id),address:allocated.address,descriptor:allocated.signingDescriptor,params:contract.params};
}
export async function installTradeMember(wallet:Wallet,keys:WalletKeys,member:TradeMember){
  if(member.protocol!=="arket.market.v1"||member.coordinator.network!==NETWORK||member.actor!==tradeActor(keys,member.id))
    throw new Error("Financial trade identity or protocol differs. Saved records and reservations are retained.");
  const previous=member.params.serverPubKey?.slice(-64),active=hex(wallet.operatorPubkey);
  if(active===CHAIN.signer.slice(2)&&signerSuccessor(previous,active)){
    if(member.address!==receivingAddress(member.params.pubKey,previous))
      throw new TradeValidationError("The original trade receiving contract differs from this wallet.");
    // The signed trade and its HD locator remain unchanged. Watch the exact
    // successor contract so the SDK can find and spend a migrated payout.
    await installOwnedContract(wallet,{...member,type:"default",address:receivingAddress(member.params.pubKey,active),
      params:{...member.params,serverPubKey:active}});
    return;
  }
  await installOwnedContract(wallet,{...member,type:"default"});
}
export async function installOwnedContract(wallet:Wallet,contract:Pick<TradeMember,"descriptor"|"params"|"address">&{type:WalletContractType},force=false){
  const {type}=contract;
  const script=walletContractScript(contract);
  if(!script)throw new Error("Financial saved output contract is unsupported.");
  const scriptHex=hex(script.pkScript),cacheKey=`${type}:${scriptHex}:${contract.address}:${contract.descriptor}`;
  const cached=force?undefined:installedContracts.get(wallet)?.get(cacheKey);
  const owner=cached?.owner??hex(await (await contractSigner(wallet,contract.descriptor)).xOnlyPublicKey());
  if(owner!==walletContractKey(contract)||contract.params.serverPubKey?.slice(-64)!==hex(wallet.operatorPubkey)||
    scriptHex!==hex(ArkAddress.decode(contract.address).pkScript))throw new Error("Financial saved HD output is not owned by this wallet.");
  // The SDK intentionally leaves its own receive key implicit. Writing that
  // same key back as metadata resubscribes every watched script. A child
  // descriptor, on the other hand, must be installed for exact recovery.
  const matches=(row:Contract)=>row.type===type&&row.address===contract.address;
  const ready=async (row:Contract)=>matches(row)&&
    (row.metadata?.signingDescriptor??await identityDescriptor(wallet.identity))===contract.descriptor;
  if(cached){
    const [existing]=await collectContracts(wallet.contractRepository,{script:scriptHex});
    if(existing&&await ready(existing)){
      cached.owner=owner;
      return;
    }
  }
  if(parseHDDescriptor(contract.descriptor))await wallet.advanceSigningDescriptorWatermark(contract.descriptor);
  const manager=await wallet.getContractManager();
  const installed=await manager.createContract({type,params:contract.params,script:scriptHex,address:contract.address,metadata:{signingDescriptor:contract.descriptor}});
  // SDK upsert keeps the existing row for the same script. A recovered
  // locator must also reach the signer when discovery already created that row.
  if(!await ready(installed)){
    const [current]=await collectContracts(wallet.contractRepository,{script:scriptHex});
    if(!current||!matches(current))throw new Error("Financial recovered contract differs from the wallet's exact output.");
    if(!await ready(current))
      await manager.updateContract(scriptHex,{metadata:{...current.metadata,signingDescriptor:contract.descriptor}});
  }
  rememberInstalledContract(wallet,cacheKey,owner);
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
  return JSON.parse(decrypt(cipher,conversation));
}

export async function signSellerPairing(wallet:Wallet,plan:SettlementPlan,maker:Identity,coins:ExtendedVirtualCoin[]):Promise<Payout>{
  if(!coins.length||coins.length>=MAX_ARK_INPUTS)throw new TradeValidationError("Too many inputs to fund this sale. Renew your wallet funds first.");
  const scripts=[...new Set(coins.map(c=>c.script))];
  const contracts=await collectContracts(wallet.contractRepository,{script:scripts});
  const byScript=new Map(await Promise.all(contracts.map(async contract=>
    [contract.script,isOwnedContract(contract)?await walletContractSigner(wallet,contract):undefined] as const)));
  const funding=coins.map(coin=>{
    const signer=byScript.get(coin.script);
    if(!signer||coin.assets?.length)
      throw new TradeValidationError("The selected sale input does not belong to an available wallet contract.");
    return {coin,signer};
  });
  return buildSellerPairing(wallet,plan,maker,funding);
}

export async function buildSellerPairing(wallet:Pick<Wallet,"serverUnrollScript">,plan:SettlementPlan,maker:Identity,funding:{coin:ExtendedVirtualCoin;signer:Identity}[]){
  const inputs=tradeInputs(plan),keys=[maker];
  let total=0n;
  for(const {coin,signer} of funding){
    inputs.push({txid:coin.txid,vout:coin.vout,value:coin.value,script:coin.script,
      tapTree:coin.tapTree,tapLeafScript:coin.forfeitTapLeafScript,...(coin.operatorKeyTweaks?{operatorKeyTweaks:coin.operatorKeyTweaks}:{})});
    keys.push(signer);
    total+=BigInt(coin.value);
  }
  const template=payoutTransactions(wallet,inputs,sellerPairingOutputs(plan,total));
  let tx=template.arkTx,proof=template.proof;
  // The SDK intent proof also signs the synthetic message with input zero.
  for(const [i,key] of keys.entries()){
    tx=await key.sign(tx,[i]);
    proof=await key.sign(proof,i===0?[0,1]:[i+1]);
  }
  const bundle={signedArkTx:psbtString(tx),pendingProof:psbtString(proof),
    checkpointTxs:await Promise.all(template.checkpoints.map(async(cp,i)=>psbtString(await keys[i].sign(cp,[0]))))};
  if(bundle.signedArkTx.length+(keys.length+1)*176>MAX_ARK_PSBT_CHARS||bundle.pendingProof.length+352>MAX_ARK_PSBT_CHARS)
    throw new TradeValidationError("The selected inputs exceed the provider transaction limit. Renew your wallet funds first.");
  return bundle;
}

export async function signPayout(wallet:Wallet,keys:WalletKeys,member:TradeMember,value:TradeInput,previous?:Payout):Promise<Payout>{
  return signPlannedPayout(wallet,keys,member,settlementPlan(value),previous);
}

async function signPlannedPayout(wallet:Wallet,keys:WalletKeys,member:TradeMember,plan:SettlementPlan,
  previous?:Payout,prepared?:ReturnType<typeof payoutTemplate>):Promise<Payout>{
  const d=plan.details,withdrawal=d.outcome==="withdrawal",role=roleOf(plan,member.actor);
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
  const template=prepared??payoutTemplate(wallet,plan),identity=escrowSigner(keys,member);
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

export async function prepareBuyerApproval(wallet:Wallet,keys:WalletKeys,member:TradeMember,value:TradeInput,
  journal:FinancialJournal,{observe,destination,current,preSigned}:{
    observe:()=>Promise<number|undefined>;destination:()=>Promise<string>;current:()=>void;preSigned?:Promise<Payout|undefined>;
  }){
  const plan=settlementPlan(value),d=plan.details;
  if(d.outcome||roleOf(plan,member.actor)!=="buyer"||member.id!==plan.trade.id||member.generation!==d.generation)
    throw new Error("Financial payout needs the current buyer's approval.");
  // Sign locally while checking both outputs. Only a current, verified
  // observation may let the approval reach the journal or the coordinator.
  const [locks,candidate]=await Promise.allSettled([
    observe(),buyerApprovalCandidate(wallet,keys,member,plan,journal,destination,current,preSigned),
  ]);
  current();
  if(locks.status==="rejected")throw locks.reason;
  if(candidate.status==="rejected")throw candidate.reason;
  const {payout,request,payment}=candidate.value;
  await journal.preparePayment(request,payment,current);
  return {payout,expiry:locks.value};
}

// A quiet renewal can leave earlier approvals in the journal at the same
// generation. A retry must disclose the exact approval for the new inputs.
async function buyerApprovalCandidate(wallet:Wallet,keys:WalletKeys,member:TradeMember,plan:SettlementPlan,
  journal:FinancialJournal,destination:()=>Promise<string>,current:()=>void,preSigned?:Promise<Payout|undefined>){
  const d=plan.details;
  const template=d.readinessProof||jointPaymentReady(d)?payoutTemplate(wallet,plan):undefined;
  const id=template?.arkTx.id??[...journal.operations.values()].find(op=>{
    const saved=op.stages.get("submit"),payment=saved?.stage==="submit"?saved.payment:undefined;
    return payment?.purpose==="recipient-approval"&&payment.member.id===member.id&&payment.member.generation===d.generation;
  })?.id;
  const saved=id?await journal.saved(id,"submit"):undefined;
  current();
  if(saved){
    if(saved.stage!=="submit"||saved.protocol!=="arket.market.v1"||saved.payment?.purpose!=="recipient-approval")
      throw new Error("Financial trade buyer authorization is missing.");
    const retained=saved.payment;
    if(retained.member.actor!==member.actor||retained.member.id!==member.id||retained.member.generation!==d.generation||
      retained.member.address!==member.address||!sameEscrowLocks(details(retained.snapshot).locks,d.locks))
      throw new Error("Financial saved buyer approval differs from the exact secured contributions.");
    const payout={...saved.request,checkpointTxs:retained.checkpointTxs,pendingProof:retained.pendingProof};
    validatePayoutBundle(plan,payout,template??payoutTemplate(wallet,plan),[participant(plan,"buyer",d).key]);
    return {payout,request:saved.request,payment:retained};
  }
  if(id&&journal.operations.has(id))throw new Error("Financial trade buyer authorization is missing.");
  const preview=preSigned&&await preSigned;
  current();
  const payout=preview??await signPlannedPayout(wallet,keys,member,plan,undefined,template);
  return {payout,request:withholdCheckpoints(payout),payment:{destination:await destination(),member,
    snapshot:checkpointTrade(plan),pendingProof:payout.pendingProof,checkpointTxs:payout.checkpointTxs,purpose:"recipient-approval" as const}};
}

export async function signTakeReturn(wallet:Wallet,keys:WalletKeys,member:TradeMember,candidate:Trade,locks:LockedOutput[]):Promise<Payout>{
  return signTakeTemplate(keys,member,candidate,takeReturnTemplate(wallet,candidate,member.actor,locks));
}

export async function signJointRefund(wallet:Wallet,keys:WalletKeys,member:TradeMember,candidate:Trade,locks:LockedOutput[]):Promise<Payout>{
  return signTakeTemplate(keys,member,candidate,jointRefundTemplate(wallet,candidate,locks));
}

// The saved funding transaction determines which permissions the taker signs.
// A joint-capable offer may still use a split transaction with its own timeout.
export async function signTakePermissions(wallet:Wallet,keys:WalletKeys,{snapshot:candidate,member,joint}:Pick<FundingApproval,"snapshot"|"member"|"joint">,
  locks:LockedOutput[],expiry?:number){
  const d=details(candidate),ready=!!joint&&d.directFunding.readyOnJoint===true;
  const [payout,refund,paired]=await Promise.all([
    signTakeReturn(wallet,keys,member,candidate,locks),
    joint?signJointRefund(wallet,keys,member,candidate,locks):undefined,
    !ready&&candidate.maker_role==="buyer"&&d.offlinePairing?signPairedPenalty(wallet,keys,member,candidate,locks):undefined,
  ]);
  const common={command_id:crypto.randomUUID(),actor:member.actor,trade_id:candidate.id,network:NETWORK,coordinator:COORDINATOR};
  let permissions:components["schemas"]["TakeReturnPermissions"];
  if(ready){
    const plan=settlementPlan(candidate,{parsed:{...d,makerBondPaired:true},locks:[jointMakerBond(candidate,locks[0]),...locks]});
    if(!d.offlinePairing?.joint||!(candidate.maker_role==="seller"?d.salePermit:d.buyerPermit)||rotationTarget(plan.details))
      throw new TradeValidationError("The joint deposit needs a current automatic offer.");
    const refresh=await signDisputeRefresh(keys,member,plan,undefined,expiry);
    const command:TradeCommand={...common,action:"renew_escrow",expected_revision:candidate.revision,
      payload:tradeCommandPayload({generation:d.generation,locks:plan.locks,refresh})};
    permissions={returnIfCancelled:true,jointRenewal:{command,signature:signTrade(tradeCommandBytes(command),keys,candidate.id)}};
  }else{
    if(joint&&!paired)throw new TradeValidationError("The joint deposit needs its exact timeout approval.");
    // Joint funding already pairs the buyer deposit at the match revision.
    // Separate pairing or a conflict advances an ordinary match once more.
    const timeoutPayload=(bonds:LockedOutput[])=>takeTimeoutPayload(d.generation,[...bonds,...locks],payout);
    const timeout:TradeCommand={...common,action:"cancel_early",expected_revision:String(BigInt(candidate.revision)+1n),
      payload:timeoutPayload(joint&&paired?[paired.bond]:d.locks)};
    const advanced={...timeout,expected_revision:String(BigInt(candidate.revision)+2n)};
    permissions={returnIfOutbid:joint?undefined:true,returnIfCancelled:true,pairedPenalty:paired?.penalty,
      timeoutReturn:{id:timeout.command_id,signature:signTrade(tradeCommandBytes(timeout),keys,candidate.id),
        conflictSignature:d.offlinePairing&&!joint?signTrade(tradeCommandBytes(advanced),keys,candidate.id):undefined,
        pairedSignature:paired&&!joint?signTrade(tradeCommandBytes({...advanced,payload:timeoutPayload([paired.bond])}),keys,candidate.id):undefined}};
  }
  return {payout,joint:joint&&refund?{...joint,refund}:undefined,permissions};
}

// The seller's timeout signature covers only the prospective buyer deposit.
// The seller's own return spends a different output.
export async function signPairedPenalty(wallet:Wallet,keys:WalletKeys,member:TradeMember,candidate:Trade,locks:LockedOutput[]){
  const d=details(candidate);
  if(candidate.state!=="listed"||candidate.maker_role!=="buyer"||candidate.taker!==member.actor||
    !d.buyerPermit||d.offlinePairing?.operation||d.makerBondPaired||d.locks.length!==1)
    throw new TradeValidationError("The buyer’s deposit approval is missing.");
  const bond=locks[0]?.vout===1?jointMakerBond(candidate,locks[0]):pairedDeposit(wallet,candidate,d,d.locks[0],d.buyerPermit);
  if(bond.script!==locks[0]?.script)throw new TradeValidationError("The paired deposit differs from the approved escrow.");
  const {template}=pairedPenaltyTemplate(wallet,candidate,d,bond);
  return {bond,penalty:await signTakeTemplate(keys,member,candidate,template)};
}

async function signTakeTemplate(keys:WalletKeys,member:TradeMember,candidate:Trade,payout:ReturnType<typeof takeReturnTemplate>):Promise<Payout>{
  const terms=details(candidate);
  if(member.id!==candidate.id||member.generation!==terms.generation||member.actor!==terms.taker?.actor||
    member.actor!==tradeActor(keys,candidate.id)||member.address!==terms.taker.address||member.coordinator.authority!==terms.arbiter)
    throw new TradeValidationError("The saved trade identity differs from the take return.");
  const {signer,raw}=escrowSigner(keys,member);
  try{
    if(hex(await signer.xOnlyPublicKey())!==terms.taker.key)throw new TradeValidationError("The payer's escrow key differs from the approved take.");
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
  const template=verifyPayoutPreparation(wallet,plan,d.preparation);current();
  const id=template.arkTx.id;
  let submit=await journal.saved(id,"submit");current();
  if(!submit){
    // After renewal the buyer approved the distribution, not these new inputs.
    // Import only after the complete signed preparation was verified above.
    if(!d.renewedRelease&&!["refund","dispute","early_refund"].includes(d.outcome??""))throw new Error("Financial trade needs the exact saved buyer authorization.");
    await journal.preparePayment(withholdCheckpoints(d.released),{destination,member,snapshot:checkpointTrade(plan),pendingProof:d.released.pendingProof,checkpointTxs:d.released.checkpointTxs,purpose:"recipient-approval"},current);
    submit=await journal.saved(id,"submit");current();
  }
  if(submit?.stage!=="submit"||submit.protocol!=="arket.market.v1"||!submit.payment||submit.payment.purpose!=="recipient-approval"||
    submit.payment.member.id!==member.id||submit.payment.member.actor!==member.actor||submit.payment.member.generation!==d.generation||
    submit.payment.snapshot.id!==trade.id||details(submit.payment.snapshot).generation!==d.generation)
    throw new Error("Financial trade needs its exact saved recipient authorization.");
  const {bundle:approved}=verifyTradePayment(submit.request,submit.payment);
  // Verify the saved approval against the same template as the signed reply.
  validatePayoutBundle(plan,approved,template,[]);
  const final=finalRecord({arkTxid:id,finalCheckpointTxs:d.preparation.checkpoints},d.preparation.response);
  await journal.prepare(id,final,current);current();return id;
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
  const terms=submit.stage==="submit"?submit.payment:undefined;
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
    return !!terms.released&&!!terms.preparation&&!!role&&role!==payoutExecutor(plan,terms)&&payouts(plan,terms).some(out=>out.owner===role);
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
    const member=submit.funding?.member??submit.payment?.member;if(member)found.set(member.id,member);
  }return found;
}
