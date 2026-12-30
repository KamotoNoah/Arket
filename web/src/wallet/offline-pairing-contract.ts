import {buildOffchainTx,EmulatorPacket,Extension,type VtxoScript,type Transaction,ArkAddress,arkade,type Wallet} from "@arkade-os/sdk";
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

export type PairingBinding={owner:string;change:string;scope:string;bond:string;maximum:string};
export function pairingBinding(trade:Trade,d:TradeDetails):PairingBinding{
  const cutoff=makerBondMaturity(d),limit=d.offlinePairing?.limitSats;
  const buyer=trade.maker_role==="buyer";
  if(!cutoff||!limit||d.directFunding.autoPairSellerMaxSats||!!d.directFunding.autoPairBuyer!==buyer||
    !buyer&&(!trade.maximum_sats||trade.minimum_sats!==trade.maximum_sats||
      d.minimumFiat!==trade.fiat_minor||trade.maximum_fiat_minor!==trade.fiat_minor))
    throw new TradeValidationError("This offer does not support automatic funding.");
  if(limit!==(buyer?"0":publishedSaleLimit(trade)))throw new TradeValidationError("The automatic funding limit differs from the offer.");
  const scope=sha256(new TextEncoder().encode(["arket.offline-pairing.v1",NETWORK,COORDINATOR,trade.id,d.generation,
    d.makerConsent.signature,cutoff,limit].join("|")));
  return {owner:d.maker.payoutKey,change:hex(ArkAddress.decode(d.maker.address).pkScript.slice(2)),scope:hex(scope),
    bond:trade.maker_bond_sats,maximum:limit};
}

export function pairingTree(sale:PairingBinding,keys:{buyer:string;seller:string;operator:string;arbiter:string},delaySeconds:number,penaltyAt:number){
  const operatorKey=unhex(keys.operator),delay=BigInt(4194304+delaySeconds/512);
  const maximum=BigInt(sale.maximum);
  const args={maker:unhex(maximum?keys.seller:keys.buyer),owner:unhex(sale.owner),arbiter:unhex(keys.arbiter),provider:operatorKey,
    scope:unhex(sale.scope),cutoff:BigInt(penaltyAt),bond:BigInt(sale.bond),maximum,
    balance:spendableSaleSats(sale.maximum),"change.program":unhex(sale.change),"change.version":1n,delay,
    operatorKey,OPERATOR_EXIT_DELAY:delay};
  return new arkade.ArkadeProgramScript(offlinePairingProgram(),args,{operatorKey,emulatorKey:operatorKey});
}

export function saleCoinContract(snapshot:Trade,member:TradeMember){
  const d:TradeDetails=JSON.parse(snapshot.details!);
  if(snapshot.maker_role!=="seller"||member.id!==snapshot.id||member.generation!==d.generation||member.actor!==snapshot.maker||
    member.params.pubKey!==d.maker.payoutKey||member.address!==d.maker.address)
    throw new TradeValidationError("The sale belongs to another wallet.");
  return pairingTree(pairingBinding(snapshot,d),{buyer:"",seller:d.maker.key,operator:d.operator,arbiter:d.arbiter},d.delay,makerBondMaturity(d)!);
}

// The future counterparty changes the outputs but not the checkpoint IDs.
// Signing those IDs fixes both outpoints, their order and the fill leaf.
// Copying either contract onto new coins never revives this permission.
export function pairingInputs(bound:PairingBinding,sale:ReturnType<typeof pairingTree>,bond:VtxoScript,id:string,saleTxid?:string){
  const fill=sale.functionByName("fill")!;
  if(saleTxid!==undefined&&(bound.maximum==="0"||saleTxid===id||!/^[0-9a-f]{64}$/.test(saleTxid)))
    throw new TradeValidationError("The sale must belong to a separate wallet transfer.");
  // A buyer authorizes only the existing bond. Never include its change.
  const trees=bound.maximum==="0"?[bond]:[bond,sale];
  const inputs=trees.map((tree,i)=>({
    txid:i&&saleTxid?saleTxid:id,vout:saleTxid?0:i,
    value:i?Number(spendableSaleSats(bound.maximum)):Number(bound.bond),tapTree:tree.encode(),
    tapLeafScript:tree.findLeaf(hex(fill.leafScript)),
  }));
  const tweaks=sale.operatorKeyTweaks(sale.functionByName("spend")!);
  const lookup=trees.map((tree,i)=>{
    const leaf=tree.findLeaf(hex(tree.scripts[0]));
    return {...inputs[i],status:{confirmed:true},operatorKeyTweaks:tweaks,proofTapLeafScript:leaf,forfeitTapLeafScript:leaf};
  });
  return {inputs,lookup,script:fill.arkadeScript!};
}

export function permissionHash(scope:string,checkpoints:Transaction[]){
  const hash=sha256.create().update(unhex(scope));
  for(const cp of checkpoints)hash.update(unhex(cp.id).reverse());
  return hash.digest();
}

// Rebuild the exact transaction before trusting the coordinator's receipt.
export function offlineOperation(wallet:Pick<Wallet,"serverUnrollScript">,bound:PairingBinding,
  sale:ReturnType<typeof pairingTree>,bond:VtxoScript,escrow:VtxoScript,publication:string,
  peer:string,principal:string,permit:string,saleTxid?:string){
  const {inputs,script}=pairingInputs(bound,sale,bond,publication,saleTxid);
  const price=BigInt(principal);
  if((bound.maximum==="0"?price!==0n:price<990n||price>BigInt(bound.maximum))||!/^[0-9a-f]{128}$/.test(permit))
    throw new TradeValidationError("The match differs from the approved limit.");
  const point=Uint8Array.of(2+(escrow.leaves[0][0].version&1),...escrow.pkScript.slice(2));
  // The four witness items are 32, <=8, 64 and 33 bytes. Each length
  // fits in a single compact-size byte.
  const stack=[point,unhex(permit),price?arkade.BigNum.encode(price):new Uint8Array(),unhex(peer)];
  const witness=Uint8Array.of(stack.length,...stack.flatMap(item=>[item.length,...item]));
  const packet=EmulatorPacket.create(inputs.map((_,vin)=>({vin,script,witness})));
  const outputs=[{script:escrow.pkScript,amount:BigInt(bound.bond)+price}];
  if(price)outputs.push({script:Uint8Array.of(0x51,0x20,...unhex(bound.change)),amount:spendableSaleSats(bound.maximum)-price});
  const {arkTx,checkpoints}=buildOffchainTx(inputs,[...outputs,Extension.create([packet]).txOut()],wallet.serverUnrollScript);
  if(!schnorr.verify(unhex(permit),permissionHash(bound.scope,checkpoints),unhex(bound.owner)))
    throw new TradeValidationError("The approval belongs to another deposit.");
  return arkTx.id;
}
