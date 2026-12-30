import {buildOffchainTx,EmulatorPacket,Extension,type VtxoScript,type Transaction,ArkAddress,arkade,type Wallet} from "@arkade-os/sdk";
import {RawWitness,ScriptNum} from "@scure/btc-signer";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR,NETWORK,TradeValidationError,hex,unhex,type Trade} from "../protocol";
import type {TradeDetails,TradeMember} from "../trade/model";
import {makerBondMaturity} from "../trade/lifecycle";
import {publishedSaleLimit,spendableSaleSats} from "../trade/terms";
import {offlinePairing} from "./offline-pairing.gen";

let program:arkade.Program|undefined;
export function offlinePairingProgram(){
  return program??=arkade.parseProgram(offlinePairing);
}

export type PairingBinding={owner:string;change:string;maker:string;cutoff:number;bond:string;maximum:string};
export type SharedInput={owner:string;value:number;vout:0|1;permit:string};
export type SaleSource={saleTxid?:string;shared?:SharedInput};
type UnsignedSource={saleTxid?:string;shared?:Omit<SharedInput,"permit">};

export function pairingBinding(trade:Trade,d:TradeDetails):PairingBinding{
  const cutoff=makerBondMaturity(d),limit=d.offlinePairing?.limitSats;
  const buyer=trade.maker_role==="buyer";
  if(!cutoff||!limit||d.directFunding.autoPairSellerMaxSats||!!d.directFunding.autoPairBuyer!==buyer||
    !buyer&&(!trade.maximum_sats||trade.minimum_sats!==trade.maximum_sats||
      d.minimumFiat!==trade.fiat_minor||trade.maximum_fiat_minor!==trade.fiat_minor))
    throw new TradeValidationError("This offer does not support automatic funding.");
  if(limit!==(buyer?"0":publishedSaleLimit(trade)))throw new TradeValidationError("The automatic funding limit differs from the offer.");
  return {owner:d.maker.payoutKey,change:hex(ArkAddress.decode(d.maker.address).pkScript.slice(2)),maker:d.maker.key,
    cutoff,bond:trade.maker_bond_sats,maximum:limit};
}

const scope=()=>sha256(new TextEncoder().encode(["arket.offline-pairing.v2",NETWORK,COORDINATOR].join("|")));
export function pairingTree(owner:string,arbiter:string,operator:string,delaySeconds:number){
  const operatorKey=unhex(operator),delay=BigInt(4194304+delaySeconds/512);
  return new arkade.ArkadeProgramScript(offlinePairingProgram(),{
    owner:unhex(owner),arbiter:unhex(arbiter),provider:operatorKey,scope:scope(),delay,
    operatorKey,OPERATOR_EXIT_DELAY:delay
  },{operatorKey,emulatorKey:operatorKey});
}

export function saleCoinContract(snapshot:Trade,member:TradeMember){
  const d:TradeDetails=JSON.parse(snapshot.details!);
  if(snapshot.maker_role!=="seller"||member.id!==snapshot.id||member.generation!==d.generation||member.actor!==snapshot.maker||
    member.params.pubKey!==d.maker.payoutKey||member.address!==d.maker.address)
    throw new TradeValidationError("The sale belongs to another wallet.");
  return pairingTree(pairingBinding(snapshot,d).owner,d.arbiter,d.operator,d.delay);
}

type Tree=ReturnType<typeof pairingTree>;
// Each input may have its own HD key. Only the private grant reveals the
// shared source. A public listing still has its own independent deposit key.
export function pairingInputs(bound:PairingBinding,deposit:Tree,bond:VtxoScript,id:string,
  {saleTxid,shared}:UnsignedSource={},sale:Tree=deposit){
  if(saleTxid!==undefined&&(bound.maximum==="0"||saleTxid===id||typeof saleTxid!=="string"||!/^[0-9a-f]{64}$/.test(saleTxid))||
    shared!==undefined&&(!shared||!saleTxid||shared.vout!==0&&shared.vout!==1||!Number.isSafeInteger(shared.value)||
      shared.value>21e14||BigInt(shared.value)<spendableSaleSats(bound.maximum)||shared.owner===bound.owner||
      shared.owner===bound.maker||!/^[0-9a-f]{64}$/.test(shared.owner)))
    throw new TradeValidationError("The sale input differs from the approved funds.");
  const trees=bound.maximum==="0"?[bond]:[bond,sale];
  const programs=trees.map((_,i)=>i?sale:deposit);
  const inputs=trees.map((tree,i)=>({
    txid:i&&saleTxid?saleTxid:id,vout:i&&saleTxid?shared?.vout??0:i,
    value:i?shared?.value??Number(spendableSaleSats(bound.maximum)):Number(bound.bond),tapTree:tree.encode(),
    tapLeafScript:tree.findLeaf(hex(programs[i].functionByName("fill")!.leafScript)),
  }));
  const lookup=trees.map((tree,i)=>{
    const leaf=tree.findLeaf(hex(tree.scripts[0]));
    const tweaks=programs[i].operatorKeyTweaks(programs[i].functionByName("spend")!);
    return {...inputs[i],status:{confirmed:true},operatorKeyTweaks:tweaks,proofTapLeafScript:leaf,forfeitTapLeafScript:leaf};
  });
  return {inputs,lookup,scripts:programs.map(p=>p.functionByName("fill")!.arkadeScript!)};
}

const num=(value:string|number)=>ScriptNum().encode(BigInt(value));
export function permissionHash(bound:PairingBinding,checkpoints:Transaction[]){
  const hash=sha256.create().update(scope());
  for(const cp of checkpoints)hash.update(unhex(cp.id).reverse());
  if(bound.maximum!=="0")hash.update(unhex(bound.change));
  return hash.update(unhex(bound.maker)).update(num(bound.cutoff)).update(num(bound.maximum)).digest();
}

// Rebuild the exact transaction before trusting the coordinator's receipt.
export function offlineOperation(wallet:Pick<Wallet,"serverUnrollScript">,bound:PairingBinding,
  deposit:Tree,bond:VtxoScript,escrow:VtxoScript,publication:string,
  peer:string,principal:string,permit:string,source:SaleSource={},sale:Tree=deposit){
  const {inputs,scripts}=pairingInputs(bound,deposit,bond,publication,source,sale);
  const price=BigInt(principal);
  if((bound.maximum==="0"?price!==0n:price<990n||price>BigInt(bound.maximum))||!/^[0-9a-f]{128}$/.test(permit)||
    source.shared&&(peer===source.shared.owner||!/^[0-9a-f]{128}$/.test(source.shared.permit)))
    throw new TradeValidationError("The match differs from the approved limit.");
  const point=Uint8Array.of(2+(escrow.leaves[0][0].version&1),...escrow.pkScript.slice(2));
  const packet=EmulatorPacket.create(scripts.map((script,vin)=>({vin,script,witness:RawWitness.encode([
    num(bound.maximum),num(bound.cutoff),unhex(bound.maker),point,
    unhex(vin&&source.shared?source.shared.permit:permit),num(principal),unhex(peer)
  ])})));
  const outputs=[{script:escrow.pkScript,amount:BigInt(bound.bond)+price}];
  if(price)outputs.push({script:Uint8Array.of(0x51,0x20,...unhex(bound.change)),amount:BigInt(inputs[1].value)-price});
  const {arkTx,checkpoints}=buildOffchainTx(inputs,[...outputs,Extension.create([packet]).txOut()],wallet.serverUnrollScript);
  const digest=permissionHash(bound,checkpoints);
  if(!schnorr.verify(unhex(permit),digest,unhex(bound.owner))||
    source.shared&&!schnorr.verify(unhex(source.shared.permit),digest,unhex(source.shared.owner)))
    throw new TradeValidationError("The approval belongs to another deposit.");
  return arkTx.id;
}
