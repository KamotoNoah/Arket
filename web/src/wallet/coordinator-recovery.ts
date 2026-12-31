import { ed25519 } from "@noble/curves/ed25519.js";
import {verifyActorMessage,verifyAuthorityMessage} from "../trade/signatures";
import { sha256 } from "@noble/hashes/sha2.js";
import type { components } from "../api.gen";
import { COORDINATOR, NETWORK, TradeValidationError, hex } from "../protocol";
import { signTrade, tradeActor, type WalletKeys } from "./keys";
import { recoveryDigest, decodeRecovery, recoveryBundle, reservesWalletInputs, type RecoveryBundle, type RecoveryHead } from "./recovery";
import {takeAccountBinding,verifiedTraderCommandBytes,tradeCommandSlot,type SignedTradeCommand} from "../trade/model";
import {retainMatchReceipt,verifyMatchReceipt,type VerifiedMatch} from "./match-receipts";
import {pendingCommands,retainRestoredCommand,retainMatchReceipts} from "../trade/storage";
import type {ServiceResponse} from "../service";
import {recoveryImportProgress,commitRecoveryImport,nextRecoveryImport,importedPhase,localRecovery,sameRecoveryValue,type SavedRecord} from "./recovery-store";
import {financialOperations,type FinancialOperation,type FinancialRecord} from "./financial";
import type {TradeMember} from "../trade/model";
import {RecoveryFailure} from "./types";
import {reservationEntity,type EscrowReservations} from "./escrow-reservations";
import {validStandingEnvelope,type StandingWindowState} from "./standing-window";

type CoordinatorRecovery = components["schemas"]["CoordinatorRecovery"];
export type StoredCoordinatorRecovery = components["schemas"]["StoredCoordinatorRecovery"];
type TradeDetailRequest = components["schemas"]["TradeDetailRequest"];

// A read needs both signatures over the exact digest, without re-uploading
// the ciphertext. Keep the saved command intact for admission and returns.
export function takeStatusRequest(signed:SignedTradeCommand):components["schemas"]["TakeRequest"] {
  const recovery=signed.recovery;
  return {phase:"status",signed:{...signed,recovery:recovery&&{...recovery,payload:""}}};
}

export async function readTradeWithMatchReceipt(
  id:string,actor:string,read:(payload:TradeDetailRequest)=>Promise<ServiceResponse>,current:()=>void,
  retained?:(row:VerifiedMatch)=>void,
){
  const pending=new Map<string,{id:string;signed:SignedTradeCommand}>();
  try{
    let scanned=0;
    for await(const row of pendingCommands<{id:string;signed:SignedTradeCommand}>({trade:id,actor,action:"match",limit:4})){
      current();
      if(row.signed.recovery)pending.set(row.signed.command.command_id,row);
      if(++scanned===4)break;
    }
  }catch{pending.clear();} // The ordinary authenticated read can still succeed.
  current();
  const response=await read(pending.size?{id,match_receipts:[...pending.keys()]}:{id});
  current();
  if(!response.matchReceipt)return response;
  const {matchReceipt:receipt,...tradeResponse}=response;
  const row=pending.get(receipt.command_id);
  if(response.status===200&&row){
    try{
      await retainMatchReceipt(row,receipt,current,retained);
    }catch{/* Retain the pending command for its direct receipt lookup. */}
  }
  current();
  return tradeResponse;
}

const encode = (value: string) => new TextEncoder().encode(value);
export const coordinatorRecoveryBytes = (record: CoordinatorRecovery) => encode(JSON.stringify([
  "arket.market-recovery.v1", record.network, record.coordinator, record.authority,
  record.account, record.actor, record.trade_id, record.generation, record.operation_id,
  record.phase, record.request_digest, record.recipient, record.digest,
]));

function payloadDigest(payload:string){
  const bytes=encode(payload);
  if(bytes.length>256*1024) throw new TradeValidationError("Trade recovery exceeds the essential-record limit.");
  return hex(sha256(bytes));
}

// The existing recovery bundle is encrypted and signed once, then reused by the
// local journal, coordinator command and background relay outbox. This envelope
// binds its exact ciphertext to a phase without copying transaction construction.
export function coordinatorRecovery(keys: WalletKeys, authority: string,
  binding: Pick<CoordinatorRecovery, "trade_id" | "generation" | "operation_id" | "phase" | "request_digest">,
  bundle: RecoveryBundle): CoordinatorRecovery {
  const payload = JSON.stringify({ event: bundle.event, ...(bundle.parts?.length ? { parts: bundle.parts } : {}) });
  const record: CoordinatorRecovery = {
    network: NETWORK, coordinator: COORDINATOR, authority,
    account: keys.coordinationPublicKey, actor: tradeActor(keys, binding.trade_id),
    ...binding, recipient: keys.recoveryPublicKey, payload, digest: payloadDigest(payload),
    signature: "", actor_signature: "",
  };
  const message = coordinatorRecoveryBytes(record);
  record.signature = hex(ed25519.sign(message, keys.coordination));
  record.actor_signature = signTrade(message, keys, binding.trade_id);
  return record;
}

export function verifyCoordinatorReceipt(record: CoordinatorRecovery, signature: string | null) {
  const message = coordinatorRecoveryBytes(record);
  if (!signature || !verifyAuthorityMessage(record.authority, signature, message))
    throw new TradeValidationError("The platform's exact recovery-storage receipt is missing or invalid. Retain the saved operation.");
  return message;
}

// Both an archived command and an interrupted local reservation must still
// match the exact signed bytes, even when another command used the same trade.
function matchesCommand(record:CoordinatorRecovery,signed:SignedTradeCommand){
  const command=signed?.command;
  const bytes=command&&verifiedTraderCommandBytes(record.trade_id,signed);
  return !!bytes&&command.command_id===record.operation_id&&command.actor===record.actor&&
    command.action===record.phase&&(command.action!=="draft"||JSON.parse(command.payload).generation===record.generation)&&
    hex(sha256(bytes))===record.request_digest;
}

export function matchesPendingRecovery(member:TradeMember,signed:SignedTradeCommand){
  const record=signed.recovery;
  return !!record&&record.network===NETWORK&&record.coordinator===COORDINATOR&&record.authority===member.coordinator.authority&&
    record.trade_id===member.id&&record.generation===member.generation&&record.actor===member.actor&&
    matchesCommand(record,signed)&&record.digest===payloadDigest(record.payload)&&
    verifyActorMessage(member.actor,record.actor_signature,coordinatorRecoveryBytes(record));
}

export function openCoordinatorRecovery(keys: WalletKeys, authority: string, stored: StoredCoordinatorRecovery) {
  const record = stored.recovery;
  if (record.network !== NETWORK || record.coordinator !== COORDINATOR || record.authority !== authority ||
    record.account !== keys.coordinationPublicKey || record.recipient !== keys.recoveryPublicKey ||
    record.actor !== tradeActor(keys, record.trade_id) || record.digest !== payloadDigest(record.payload))
    throw new Error("The saved trade recovery binding is invalid.");
  const message = verifyCoordinatorReceipt(record, stored.signature);
  if (!verifyActorMessage(record.account, record.signature, message) ||
      !verifyActorMessage(record.actor, record.actor_signature, message))
    throw new Error("The saved trade recovery binding is invalid.");
  const bundle = JSON.parse(record.payload) as RecoveryBundle;
  const decoded = decodeRecovery(keys.recovery, bundle.event, bundle.parts);
  if(decoded.payload.protocol!=="arket.market.v1")throw new Error("This recovery record uses an unsupported trade protocol.");
  const member=decoded.payload.member as {id?:string;generation?:string;actor?:string;coordinator?:{network:string;authority:string}}|undefined;
  const saved=decoded.payload as {stage?:string;funding?:{member?:typeof member};payment?:{member?:typeof member}};
  const owner=member??saved.funding?.member??saved.payment?.member;
  if(owner&&(owner.id!==record.trade_id||owner.generation!==record.generation||owner.actor!==record.actor))
    throw new Error("The encrypted trade terms differ from their storage binding.");
  if(owner&&(owner.coordinator?.network!==NETWORK||owner.coordinator.authority!==record.authority))
    throw new Error("The encrypted trade belongs to another original platform.");
  if(saved.stage&&decoded.entity!==`financial:${record.operation_id}:${saved.stage}`)
    throw new Error("The encrypted phase differs from its storage binding.");
  if(saved.stage&&(saved.stage!==record.phase||recoveryDigest(decoded.payload.request as Record<string,unknown>)!==record.request_digest))
    throw new Error("The encrypted request differs from its authorized phase.");
  if(decoded.payload.kind==="trade-command"){
    const signed=decoded.payload.signed as SignedTradeCommand;
    if(!matchesCommand(record,signed))
      throw new Error("The encrypted consent differs from its storage binding.");
    const {command}=signed;
    if(command.action==="match"){
      const take=JSON.parse(command.payload).take;
      if(take!==undefined&&take?.accountBinding!==takeAccountBinding(record.account,record.trade_id,record.generation))
        throw new Error("The encrypted take belongs to a different payer account.");
    }
  }
  return { ...bundle, record: decoded, binding: record };
}

function validateArchivePage(page:components["schemas"]["CoordinatorArchive"],keys:WalletKeys,authority:string,after:string){
  if(page.account!==keys.coordinationPublicKey||page.network!==NETWORK||page.coordinator!==COORDINATOR||page.authority!==authority||
    !Array.isArray(page.records)||page.records.length>32||typeof page.complete!=="boolean"||
    page.head!==""&&!/^[0-9a-f]{64}$/.test(page.head)||page.cursor!==""&&!/^[0-9a-f]{64}$/.test(page.cursor)||page.cursor>page.head||
    (page.records.length?page.cursor<=after:page.cursor!==after)||page.next!==undefined&&(!page.records.length||page.next!==page.cursor)||
    page.complete&&(page.next!==undefined||page.cursor!==page.head))throw new RecoveryFailure("invalid");
}

// A refused funding request also has an archive record. Walk newest first
// and accept a checkpoint only when the coordinator confirms its membership.
export async function findStandingCheckpoint(
  keys:WalletKeys,authority:string,archive:(cursor:string)=>Promise<components["schemas"]["CoordinatorArchive"]>,
  confirm:(binding:CoordinatorRecovery,state:StandingWindowState)=>Promise<boolean|undefined>,guard:()=>void,
){
  let cursor="";
  const earlier:string[]=[];
  async function read(after:string){
    const page=await archive(after);guard();
    validateArchivePage(page,keys,authority,after);
    return page;
  }
  let page=await read(cursor);
  while(page.next!==undefined){
    earlier.push(cursor);cursor=page.next;page=await read(cursor);
  }
  for(;;){
    for(const stored of [...page.records].reverse()){
      if(!["funding","publish","match","standing"].includes(stored.recovery.phase))continue;
      const head=openCoordinatorRecovery(keys,authority,stored);
      const state=head.record.payload.standingState as StandingWindowState|undefined;
      if(!state?.window)continue;
      const recovered=await confirm(head.binding,state);
      if(recovered!==undefined)return recovered;
    }
    const previous=earlier.pop();
    if(previous===undefined)return false;
    page=await read(previous);
  }
}

// Restore owns only bounded import work. SDK installation and the existing
// financial journal retain their normal ownership; this never dispatches funds.
export async function restoreCoordinatorHistory(keys:WalletKeys,authority:string,
  archive:(after:string)=>Promise<components["schemas"]["CoordinatorArchive"]>,
  guard:()=>void,install:(member:TradeMember)=>Promise<void>,admit:(operation:FinancialOperation)=>Promise<void>,
  reservations?:EscrowReservations,
  restoreStanding?:(state:StandingWindowState)=>Promise<void>){
  const entity=`coordinator-restore:${authority}`;
  const previous=await recoveryImportProgress(keys.accountID,authority);
  guard();
  type Progress={kind:"coordinator-restore";authority:string;cursor:string;phase:"download"|"admit"};
  let progress:Progress={kind:"coordinator-restore",authority,cursor:"",phase:"download"};
  if(previous){
    const record=decodeRecovery(keys.recovery,previous.event,previous.parts),saved=record.payload as Progress;
    if(record.entity!==entity||saved.kind!=="coordinator-restore"||saved.authority!==authority||
      saved.cursor!==""&&!/^[0-9a-f]{64}$/.test(saved.cursor)||!["download","admit"].includes(saved.phase))
      throw new RecoveryFailure("invalid");
    progress=saved;
  }
  async function commit(records:SavedRecord[],next:Progress,admission=false){
    guard();
    const bundle=recoveryBundle(keys.recovery,{domain:"arket.recovery.v2",network:NETWORK,entity,revision:1,parent:null,payload:next});
    const marker:SavedRecord={entity,...bundle,digest:recoveryDigest(next),pending:0};
    await commitRecoveryImport(keys.accountID,authority,records,marker,admission);
    guard();progress=next;
  }
  async function ingest(page:components["schemas"]["CoordinatorArchive"]){
  const records=new Map<string,SavedRecord>(),members=new Map<string,TradeMember>();
  const restoredTakes:SignedTradeCommand[]=[],acceptedTakes:VerifiedMatch[]=[];
  const standingRecords:{state:StandingWindowState;claim?:SignedTradeCommand}[]=[];
  for(const stored of page.records){
    guard();
    const head=openCoordinatorRecovery(keys,authority,stored);
    const member=head.record.payload.member as TradeMember|undefined;
    if(member)members.set(member.id,member);
    const signed=head.record.payload.kind==="trade-command"?head.record.payload.signed as SignedTradeCommand:undefined;
    if(reservesWalletInputs(head.record.entity)||signed&&reservationEntity(signed.command)){
      if(!reservations||!member||!signed||head.record.revision!==1||head.record.parent!==null)throw new RecoveryFailure("invalid");
      await reservations.save({entity:head.record.entity,event:head.event,parts:head.parts,
        digest:recoveryDigest(head.record.payload),pending:0},{...signed,recovery:stored.recovery},guard);
    }
    if(head.record.payload.standingState!==undefined){
      const c=signed?.command;
      if(!signed||!c||!["funding","publish","match","standing"].includes(c.action))throw new RecoveryFailure("invalid");
      const payload=JSON.parse(c.payload);
      if(!validStandingEnvelope(payload?.standing))
        throw new RecoveryFailure("invalid");
      const state=head.record.payload.standingState as StandingWindowState;
      let claim:SignedTradeCommand|undefined;
      if(c.action==="standing"){
        const closing=state?.window?.closing;
        if(!closing||closing.trade!==c.trade_id||!sameRecoveryValue(closing.payload,payload))throw new RecoveryFailure("invalid");
        claim={...signed,recovery:stored.recovery};
      }
      standingRecords.push({state,claim});
    }
    const command=signed?.command.action==="match"?JSON.parse(signed.command.payload):undefined;
    const take=command?.take!==undefined;
    let takeSubmit=false;
    const phases=head.record.payload.phases;
    if(phases!==undefined&&(!Array.isArray(phases)||phases.length>2))throw new RecoveryFailure("invalid");
    // Only a seller's prepared payout can refer to an earlier acknowledged
    // submission. The signed event ID binds its ciphertext and all part IDs.
    const ref=head.record.payload.submitEvent;
    let prepared:{operation:string;preparation:unknown}|undefined;
    if(ref!==undefined){
      if(typeof ref!=="string"||!/^[0-9a-f]{64}$/.test(ref)||!member||signed?.command.action!=="prepared"||
        !Array.isArray(phases)||phases.length!==1)throw new RecoveryFailure("invalid");
      const {operation,generation,preparation}=JSON.parse(signed.command.payload);
      if(typeof operation!=="string"||!/^[0-9a-f]{64}$/.test(operation)||generation!==member.generation)
        throw new RecoveryFailure("invalid");
      const entity=`financial:${operation}:submit`;
      const saved=records.get(entity)??await importedPhase(keys.accountID,authority,entity);
      guard();
      if(!saved)throw new RecoveryFailure("incomplete");
      if(saved.event.id!==ref)throw new RecoveryFailure("invalid");
      const original=decodeRecovery(keys.recovery,saved.event,saved.parts);
      const submit=original.payload as FinancialRecord;
      const payment=submit.stage==="submit"?submit.payment:undefined;
      if(original.entity!==entity||original.revision!==1||original.parent!==null||original.payload.protocol!=="arket.market.v1"||
        !payment||payment.purpose||payment.takeFunding||payment.snapshot.id!==member.id||
        payment.member.coordinator.authority!==authority||payment.member.coordinator.network!==NETWORK||
        payment.member.id!==member.id||payment.member.generation!==generation||payment.member.actor!==member.actor||
        payment.snapshot.state!=="releasing"||member.actor!==(payment.snapshot.maker_role==="seller"?payment.snapshot.maker:payment.snapshot.taker))
        throw new RecoveryFailure("invalid");
      prepared={operation,preparation};
    }
    for(const bundle of [head,...(phases as RecoveryBundle[]??[])]){
      const record=bundle===head?head.record:decodeRecovery(keys.recovery,bundle.event,bundle.parts);
      if(record.payload.protocol!=="arket.market.v1")throw new RecoveryFailure("invalid");
      if(prepared&&bundle!==head){
        const final=record.payload as FinancialRecord;
        if(record.entity!==`financial:${prepared.operation}:finalize`||final.stage!=="finalize"||
          final.request.arkTxid!==prepared.operation||
          !sameRecoveryValue(prepared.preparation,{response:final.response,checkpoints:final.request.finalCheckpointTxs}))
          throw new RecoveryFailure("invalid");
      }
      if(!record.entity.startsWith("financial:"))continue;
      const match=/^financial:([0-9a-f]{64}):(submit|finalize)$/.exec(record.entity);
      if(!match||record.revision!==1||record.parent!==null||record.payload.stage!==match[2])throw new RecoveryFailure("invalid");
      if(take&&match[1]===command.operation&&match[2]==="submit"){
        const funding=(record.payload as Extract<FinancialRecord,{stage:"submit"}>).funding;
        takeSubmit=funding?.snapshot?.state==="listed"&&!!member&&funding.member.id===member.id&&
          funding.member.actor===member.actor&&funding.member.generation===member.generation;
      }
      const existing=records.get(record.entity);
      if(existing&&existing.event.id!==bundle.event.id)throw new RecoveryFailure("invalid");
      records.set(record.entity,{entity:record.entity,event:bundle.event,parts:bundle.parts,
        digest:recoveryDigest(record.payload),pending:1,background:1});
    }
    if(take&&signed){
      if(!takeSubmit)throw new RecoveryFailure("invalid");
      const exact={...signed,recovery:stored.recovery};
      if(stored.matchReceipt){
        acceptedTakes.push(verifyMatchReceipt({id:tradeCommandSlot(signed.command),signed:exact},stored.matchReceipt));
      }else restoredTakes.push(exact);
    }
  }
  for(const member of members.values()){guard();await install(member);guard();}
  await retainMatchReceipts(acceptedTakes,guard);guard();
  for(const signed of restoredTakes){
    await retainRestoredCommand(tradeCommandSlot(signed.command),signed,guard);
    guard();
  }
  for(const {state,claim} of standingRecords){
    guard();
    if(!restoreStanding)throw new RecoveryFailure("incomplete");
    if(claim)await retainRestoredCommand(tradeCommandSlot(claim.command),claim,guard);
    guard();await restoreStanding(state);guard();
  }
  await commit([...records.values()],{...progress,cursor:page.cursor,phase:page.next?"download":"admit"});
  }
  async function read(){
    const page=await archive(progress.cursor).catch(()=>{throw new RecoveryFailure("unavailable");});
    guard();
    validateArchivePage(page,keys,authority,progress.cursor);
    return page;
  }
  while(true){
    guard();
    if(progress.phase==="download"){
      await ingest(await read());
      continue;
    }
    const staged=await nextRecoveryImport(keys.accountID,authority);
    guard();
    if(staged){
      if(staged.length>2)throw new RecoveryFailure("invalid");
      const id=staged[0].entity.split(":")[1];
      const local=await localRecovery(keys.accountID,`financial:${id}:`);
      guard();
      const heads=new Map<string,RecoveryHead>();
      for(const saved of [...local,...staged]){
        const record=decodeRecovery(keys.recovery,saved.event,saved.parts),previous=heads.get(saved.entity);
        if(record.entity!==saved.entity||previous&&previous.event.id!==saved.event.id)throw new RecoveryFailure("invalid");
        heads.set(saved.entity,{...saved,record});
      }
      const [operation]=financialOperations(heads),submit=operation?.stages.get("submit");
      if(submit?.stage!=="submit"||submit.protocol!=="arket.market.v1")throw new RecoveryFailure("invalid");
      const member=submit.funding?.member??submit.payment?.member;
      if(member){await install(member);guard();}
      await commit(staged,progress,true);
      await admit(operation);guard();
      continue;
    }
    // Catch up appends after validation or an interrupted admission. Account
    // sequence/commit ordering prevents new records sorting behind our cursor.
    const tail=await read();
    if(!Array.isArray(tail.records)||tail.records.length>32)throw new RecoveryFailure("invalid");
    if(!tail.records.length){
      if(tail.cursor!==progress.cursor||tail.next!==undefined)throw new RecoveryFailure("invalid");
      if(!tail.complete||tail.cursor!==tail.head)throw new RecoveryFailure("incomplete");
      return {empty:tail.head===""};
    }
    await ingest(tail);
  }
}
