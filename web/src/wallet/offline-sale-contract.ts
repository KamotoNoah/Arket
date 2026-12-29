import {buildOffchainTx,EmulatorPacket,Extension,type VtxoScript,type Transaction,ArkAddress,arkade,type Wallet} from "@arkade-os/sdk";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {COORDINATOR,NETWORK,TradeValidationError,hex,unhex,type Trade} from "../protocol";
import type {TradeDetails,TradeMember} from "../trade/model";
import {makerBondMaturity} from "../trade/lifecycle";
import {publishedSaleLimit} from "../trade/terms";
import {offlineSale} from "./offline-sale.gen";

let program:arkade.Program|undefined;
export function offlineSaleProgram(){
  return program??=arkade.parseProgram(offlineSale);
}

export type SaleBinding={owner:string;change:string;scope:string;bond:string;maximum:string};
export function saleBinding(trade:Trade,d:TradeDetails):SaleBinding{
  const cutoff=makerBondMaturity(d),limit=d.offlineSale?.limitSats;
  if(!cutoff||!limit||!trade.maximum_sats||trade.minimum_sats!==trade.maximum_sats||
    trade.maker_role!=="seller"||d.minimumFiat!==trade.fiat_minor||trade.maximum_fiat_minor!==trade.fiat_minor||
    d.directFunding?.autoPairBuyer||d.directFunding?.autoPairSellerMaxSats)
    throw new TradeValidationError("Automatic funding requires a fixed sale.");
  if(limit!==publishedSaleLimit(trade))throw new TradeValidationError("The automatic funding limit differs from the offer.");
  const scope=sha256(new TextEncoder().encode(["arket.offline-sale.v1",NETWORK,COORDINATOR,trade.id,d.generation,
    d.makerConsent.signature,cutoff,limit].join("|")));
  return {owner:d.maker.payoutKey,change:hex(ArkAddress.decode(d.maker.address).pkScript.slice(2)),scope:hex(scope),
    bond:trade.maker_bond_sats,maximum:limit};
}

export function saleTree(sale:SaleBinding,keys:{seller:string;operator:string;arbiter:string},delaySeconds:number,penaltyAt:number){
  const operatorKey=unhex(keys.operator),delay=BigInt(4194304+delaySeconds/512);
  const args={seller:unhex(keys.seller),owner:unhex(sale.owner),arbiter:unhex(keys.arbiter),provider:operatorKey,
    scope:unhex(sale.scope),cutoff:BigInt(penaltyAt),bond:BigInt(sale.bond),maximum:BigInt(sale.maximum),
    balance:BigInt(sale.maximum)+330n,"change.program":unhex(sale.change),"change.version":1n,delay,
    operatorKey,OPERATOR_EXIT_DELAY:delay};
  return new arkade.ArkadeProgramScript(offlineSaleProgram(),args,{operatorKey,emulatorKey:operatorKey});
}

export function offlineSaleContract(snapshot:Trade,member:TradeMember){
  const d:TradeDetails=JSON.parse(snapshot.details!);
  if(member.id!==snapshot.id||member.generation!==d.generation||member.actor!==snapshot.maker||
    member.params.pubKey!==d.maker.payoutKey||member.address!==d.maker.address)
    throw new TradeValidationError("The sale belongs to another wallet.");
  return saleTree(saleBinding(snapshot,d),{seller:d.maker.key,operator:d.operator,arbiter:d.arbiter},d.delay,makerBondMaturity(d)!);
}

// The future buyer changes the outputs but not the two checkpoint IDs.
// Signing those IDs fixes the publication, their order and the fill leaf.
// Copying either contract onto new coins never revives this permission.
export function saleInputs(bound:SaleBinding,sale:ReturnType<typeof saleTree>,bond:VtxoScript,id:string){
  const fill=sale.functionByName("fill")!;
  const inputs=[bond,sale].map((tree,vout)=>({
    txid:id,vout,value:vout?Number(bound.maximum)+330:Number(bound.bond),tapTree:tree.encode(),
    tapLeafScript:tree.findLeaf(hex(fill.leafScript)),
  }));
  const tweaks=sale.operatorKeyTweaks(sale.functionByName("spend")!);
  const lookup=[bond,sale].map((tree,i)=>{
    const leaf=tree.findLeaf(hex(tree.scripts[0]));
    return {...inputs[i],status:{confirmed:true},operatorKeyTweaks:tweaks,proofTapLeafScript:leaf,forfeitTapLeafScript:leaf};
  });
  return {inputs,lookup,script:fill.arkadeScript!};
}

export function permissionHash(scope:string,checkpoints:Transaction[]){
  return sha256(Uint8Array.of(...unhex(scope),...unhex(checkpoints[0].id).reverse(),...unhex(checkpoints[1].id).reverse()));
}

// Rebuild the exact two-input transaction locally before trusting the
// coordinator's pairing receipt, including the wallet's change.
export function offlineOperation(wallet:Pick<Wallet,"serverUnrollScript">,bound:SaleBinding,
  sale:ReturnType<typeof saleTree>,bond:VtxoScript,escrow:VtxoScript,publication:string,
  buyer:string,principal:string,permit:string){
  const {inputs,script}=saleInputs(bound,sale,bond,publication);
  const price=BigInt(principal);
  if(price<990n||price>BigInt(bound.maximum)||!/^[0-9a-f]{128}$/.test(permit))
    throw new TradeValidationError("The sale differs from the approved limit.");
  const point=Uint8Array.of(2+(escrow.leaves[0][0].version&1),...escrow.pkScript.slice(2));
  // The four witness items are 32, <=8, 64 and 33 bytes. Each length
  // fits in a single compact-size byte.
  const stack=[point,unhex(permit),arkade.BigNum.encode(price),unhex(buyer)];
  const witness=Uint8Array.of(stack.length,...stack.flatMap(item=>[item.length,...item]));
  const packet=EmulatorPacket.create([0,1].map(vin=>({vin,script,witness})));
  const {arkTx,checkpoints}=buildOffchainTx(inputs,[
    {script:escrow.pkScript,amount:BigInt(bound.bond)+price},
    {script:Uint8Array.of(0x51,0x20,...unhex(bound.change)),amount:BigInt(bound.maximum)+330n-price},
    Extension.create([packet]).txOut(),
  ],wallet.serverUnrollScript);
  if(!schnorr.verify(unhex(permit),permissionHash(bound.scope,checkpoints),unhex(bound.owner)))
    throw new TradeValidationError("The sale approval belongs to another deposit.");
  return arkTx.id;
}
