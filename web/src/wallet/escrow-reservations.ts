import type {Outpoint} from "@arkade-os/sdk";
import {sameEscrowLocks,sameSignedFields} from "../trade/lifecycle";
import {TradeValidationError,hex} from "../protocol";
import {tradeCommandSlot,type SignedTradeCommand,type TradeCommand,type TradeMember} from "../trade/model";
import {read,retainRestoredCommand,rejectReservedCommand} from "../trade/storage";
import {decodeRecovery,escrowCommandPrefixes as prefixes,reservesWalletInputs,type RecoveryHead} from "./recovery";
import {localRecovery,recoveryRecord,saveRecovery,type SavedRecord} from "./recovery-store";
import {financialPSBT,parseSubmit} from "./psbt";
import type {SavedCommand} from "./trade-runtime";
import {RecoveryFailure} from "./types";

type Action=keyof typeof prefixes;

function entityFor(action:Action,c:TradeCommand){
  return prefixes[action]+c.trade_id+":"+c.command_id;
}

export function reservationEntity(c:TradeCommand){
  if(c.action!=="pair_bond"&&c.action!=="renew_escrow")return;
  const payload=JSON.parse(c.payload);
  if(c.action==="pair_bond"?payload.securePrincipal:payload.refresh?.feeSats)
    return entityFor(c.action,c);
}

export type SellerPairingReplay={consent:SignedTradeCommand;ancestors:ReadonlySet<string>};
type Reservation={
  points:Outpoint[];
  pairing?:{consent:SignedTradeCommand;operation:string;checkpoints:string[]};
};

function escrowReservation(entity:string,value:Record<string,unknown>):Reservation {
  if(entity.startsWith(prefixes.pair_bond)){
    const command=(value.signed as SignedTradeCommand|undefined)?.command;
    if(value.kind!=="trade-command"||command?.action!=="pair_bond"||entity!==entityFor(command.action,command))
      throw new TradeValidationError("Invalid retained sale funding.");
    const {payout,securePrincipal,locks,generation,pairingConsent}=JSON.parse(command.payload);
    const {tx,inputs:[deposit,...coins]}=parseSubmit(payout);
    if(!securePrincipal||!coins.length||locks?.length!==1||deposit.txid!==locks[0].txid||deposit.vout!==locks[0].vout)
      throw new TradeValidationError("The sale funding inputs differ.");
    const points=coins.map(({txid,vout})=>({txid,vout}));
    const receipt=pairingConsent?.command;
    if(!receipt||receipt.action!==command.action||receipt.trade_id!==command.trade_id||receipt.actor!==command.actor||
       receipt.network!==command.network||receipt.coordinator!==command.coordinator||
       receipt.expected_revision!==command.expected_revision)return {points};
    // A missing or unreadable pairing receipt must still reserve the coins.
    let terms;
    try{terms=JSON.parse(receipt.payload);}catch{return {points};}
    if(terms?.operation!==tx.id||terms.generation!==generation||terms.securePrincipal!==securePrincipal||
       !sameEscrowLocks(terms.locks,locks))return {points};
    return {points,pairing:{consent:pairingConsent,operation:tx.id,checkpoints:coins.map(coin=>coin.checkpoint.id)}};
  }
  if(entity.startsWith(prefixes.renew_escrow)){
    const signed=value.signed as SignedTradeCommand|undefined;
    const command=signed?.command;
    if(value.kind!=="trade-command"||command?.action!=="renew_escrow"||entity!==entityFor(command.action,command))
      throw new Error("Invalid retained escrow renewal authorization.");
    const {refresh}=JSON.parse(command.payload);
    if(!Number.isSafeInteger(refresh?.feeSats)||refresh.feeSats<=0)
      throw new Error("Missing exact escrow renewal fee.");
    const proof=financialPSBT(refresh.proof);
    if(proof.inputsLength!==4||proof.outputsLength!==3)
      throw new Error("Invalid retained escrow renewal input scope.");
    const input=proof.getInput(3);
    if(!input.txid||input.index===undefined)throw new Error("Missing escrow renewal sponsor.");
    return {points:[{txid:hex(input.txid),vout:input.index}]};
  }
  return {points:[]};
}

export function retainedEscrowInputs(entity:string,value:Record<string,unknown>){
  return escrowReservation(entity,value).points;
}

function sameCommand(a:SignedTradeCommand|undefined,b:SignedTradeCommand){
  return a?.signature===b.signature&&sameSignedFields(a?.command,b.command);
}

// A refusal only releases the inputs of that exact signed command. A missing
// command slot can mean the tab closed after saving the recovery record.
async function refused(signed:SignedTradeCommand){
  const saved=await read<SavedCommand>("commands",tradeCommandSlot(signed.command));
  return saved?.status==="rejected"&&saved.inputsRefused&&sameCommand(saved.signed,signed);
}

// Exit conflict checks use a filtered view. The original archive stays intact.
export async function exitReservationView(records:ReadonlyMap<string,RecoveryHead>){
  const active=new Map(records);
  for(const [entity,{record}] of records){
    if(!reservesWalletInputs(entity))continue;
    retainedEscrowInputs(entity,record.payload);
    if(await refused(record.payload.signed as SignedTradeCommand))active.delete(entity);
  }
  return active;
}

// Keep provenance until the SDK needs the union. Replaying an archive entry is
// idempotent and removing one command can never release another's outpoint.
export class EscrowReservations {
  private readonly held=new Map<string,Reservation & {event:string}>();
  private exclusions?:readonly Outpoint[];

  constructor(private readonly account:string,private readonly key:Uint8Array){}

  get inputs():readonly Outpoint[]{
    if(!this.exclusions){
      const all=new Map<string,Outpoint>();
      for(const {points} of this.held.values())
        for(const point of points)all.set(point.txid+":"+point.vout,point);
      this.exclusions=[...all.values()];
    }
    return this.exclusions;
  }

  // Unrolling the seller's escrow replays the checkpoints that spent the sale
  // coins. Exempt those exact spends before merging claims from other owners.
  inputsForExit({consent,ancestors}:SellerPairingReplay):readonly Outpoint[]{
    const held=[...this.held.values()];
    const matches=held.filter(({pairing})=>pairing&&sameCommand(pairing.consent,consent)&&ancestors.has(pairing.operation));
    if(matches.length!==1)return this.inputs;
    return held.flatMap(entry=>entry!==matches[0]?entry.points:
      entry.points.filter((_,i)=>!ancestors.has(entry.pairing!.checkpoints[i])));
  }

  private retain(entity:string,event:string,reservation:Reservation){
    const prior=this.held.get(entity);
    if(prior&&prior.event!==event)throw new RecoveryFailure("invalid");
    this.held.set(entity,{event,...reservation});
    this.exclusions=undefined;
  }

  private decode(saved:SavedRecord){
    const record=decodeRecovery(this.key,saved.event,saved.parts);
    if(record.entity!==saved.entity||record.revision!==1||record.parent!==null||record.payload.protocol!=="arket.market.v1")throw new RecoveryFailure("invalid");
    return record;
  }

  static async open(account:string,key:Uint8Array){
    const reservations=new EscrowReservations(account,key);
    const rows=await Promise.all(Object.values(prefixes).map(prefix=>localRecovery(account,prefix)));
    await reservations.restore(rows.flat().map(saved=>({event:saved.event,record:reservations.decode(saved)})));
    return reservations;
  }

  // A failed audit must leave the current wallet's view untouched.
  async withArchive(records:Iterable<RecoveryHead>){
    const next=new EscrowReservations(this.account,this.key);
    for(const [entity,held] of this.held)next.held.set(entity,held);
    await next.restore(records);
    return next;
  }

  private async restore(records:Iterable<RecoveryHead>){
    for(const {record,event} of records){
      const {entity,payload}=record;
      const reservation=escrowReservation(entity,payload);
      if(!reservation.points.length)continue;
      if(record.revision!==1||record.parent!==null||payload.protocol!=="arket.market.v1")throw new RecoveryFailure("invalid");
      this.retain(entity,event.id,reservation);
      if(await refused(payload.signed as SignedTradeCommand))this.held.delete(entity);
    }
  }

  // Both freshly signed and imported commands must have durable recovery and
  // live exclusions before their command slot becomes visible to retries.
  async save(record:SavedRecord,signed:SignedTradeCommand,guard:()=>void){
    const {entity,event}=record;
    const {payload}=this.decode(record);
    if(!signed.recovery||!reservesWalletInputs(entity)||!sameCommand(payload.signed as SignedTradeCommand,signed))
      throw new RecoveryFailure("invalid");
    const reservation=escrowReservation(entity,payload);
    const existing=await recoveryRecord(this.account,entity);guard();
    if(existing&&existing.event.id!==event.id)throw new RecoveryFailure("invalid");
    if(!existing)await saveRecovery(this.account,record,guard,null);
    guard();
    this.retain(entity,event.id,reservation);
    const slot=tradeCommandSlot(signed.command);
    const retained=await retainRestoredCommand(slot,signed,guard);
    guard();
    if(retained?.status==="rejected"&&retained.inputsRefused)this.release(entity);
  }

  private release(entity:string){
    this.held.delete(entity);
    this.exclusions=undefined;
  }

  async refuse(saved:SavedCommand,error:unknown,guard:()=>void){
    const cause=error as {status?:number;code?:string}|undefined;
    if(cause?.status!==409||!cause.code)return false;
    const {command}=saved.signed;
    if(command.action==="renew_escrow"){
      if(cause.code!=="renewal_fee_changed"&&cause.code!=="revision_changed")return false;
    }else if(command.action==="pair_bond"){
      if(!["revision_changed","funding_expired","pairing_inputs","financial_inputs_reserved"].includes(cause.code))return false;
    }else return false;
    const entity=reservationEntity(command);
    if(!entity)return false;
    if(saved.id!==tradeCommandSlot(command))throw new RecoveryFailure("invalid");
    retainedEscrowInputs(entity,{kind:"trade-command",signed:saved.signed});
    await rejectReservedCommand({id:saved.id,signed:saved.signed},guard);
    guard();
    this.release(entity);
    return true;
  }

  // Reconstruct an interrupted slot from the original encrypted bytes. A
  // newer trade can trigger a receipt lookup, never a new authorization.
  async recover(action:Action,member:TradeMember,guard:()=>void,
    envelope:(command:TradeCommand,bundle:SavedRecord)=>NonNullable<SignedTradeCommand["recovery"]>,
    advanced?:{revision:string;reconcile:(saved:SavedCommand)=>Promise<void>}){
    const restored:string[]=[];
    for(const saved of await localRecovery(this.account,prefixes[action]+member.id+":")){
      guard();
      const {payload}=this.decode(saved);
      const signed=payload.signed as SignedTradeCommand,command=signed.command;
      if(command.trade_id!==member.id||command.actor!==member.actor||(payload.member as TradeMember).generation!==member.generation)continue;
      const id=tradeCommandSlot(command);
      let row=await read<SavedCommand>("commands",id);guard();
      if(!row){
        if(advanced&&BigInt(command.expected_revision)>=BigInt(advanced.revision))continue;
        const exact={...signed,recovery:envelope(command,saved)};
        await this.save(saved,exact,guard);
        row={id,signed:exact,status:"pending"};
        restored.push(id);
      }else if(!sameCommand(row.signed,signed))throw new RecoveryFailure("invalid");
      if(advanced)await advanced.reconcile(row);
    }
    guard();
    return restored;
  }
}
