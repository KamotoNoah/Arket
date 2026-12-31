import {
  ArkAddress, contractSigner, CSVMultisigTapscript, DefaultVtxo, getArkPsbtFields, MultisigTapscript,
  verifyTapscriptSignatures, VtxoScript, VtxoTaprootTree, type ExtendedVirtualCoin, type Transaction, type Wallet,
} from "@arkade-os/sdk";
import {hex,unhex,TradeValidationError} from "../protocol";
import {binding,details,fundingTarget,type TradeDetails} from "../trade/model";
import {escrowContract} from "./contracts";
import type {EscrowFunding,FundingApproval} from "./financial";
import {jointFunding,pairingTree} from "./offline-pairing-contract";
import {MAX_ARK_INPUTS,MAX_ARK_PSBT_CHARS,psbtString,type parseSubmit} from "./psbt";

type ContractMap=EscrowFunding["contracts"];
type Coin=Pick<ExtendedVirtualCoin,"txid"|"vout"|"value"|"script">;
type Target=ReturnType<typeof fundingTarget>;

function jointDeposit(d:TradeDetails){
  if(!d.offlinePairing?.joint||d.offlinePairing.operation||d.makerBondPaired)
    throw new TradeValidationError("The buyer did not approve this joint deposit.");
  return pairingTree(d.maker.payoutKey,d.arbiter,d.operator,d.delay,true);
}

// The maker's fill leaf names a different operator key from the seller's
// ordinary inputs. Always derive it from the approved program, never the reply.
export function jointSigners(d:TradeDetails){
  const leaf=jointDeposit(d).functionByName("fill")!.leafScript;
  const [arbiter,operator]=MultisigTapscript.decode(leaf).params.pubkeys;
  return {operator:d.operator,maker:[hex(arbiter),hex(operator)]};
}

// The only supported seller inputs are ordinary owner + operator leaves with
// the trade's CSV exit. Other SDK contracts keep their own funding path.
function ordinaryInput(coin:Coin,contracts:ContractMap,d:TradeDetails){
  const contract=contracts[coin.script];
  if(contract?.type!=="default"||!Number.isSafeInteger(coin.value)||coin.value<330)return;
  const owner=contract.params.pubKey;
  if(owner===d.operator||owner===d.arbiter)return;
  const tree=new DefaultVtxo.Script({pubKey:unhex(owner),serverPubKey:unhex(d.operator),
    csvTimelock:{type:"seconds",value:BigInt(d.delay)}});
  if(hex(tree.pkScript)!==coin.script)return;
  return {txid:coin.txid,vout:coin.vout,value:coin.value,tapTree:tree.encode(),tapLeafScript:tree.forfeit()};
}

function build(wallet:Pick<Wallet,"serverUnrollScript">,approval:FundingApproval,target:Target,d:TradeDetails,
  inputs:Parameters<typeof jointFunding>[8],change:number){
  const {snapshot,member}=approval,[lock]=d.locks;
  const maker=binding(snapshot,"maker_bond",d),bond=escrowContract(maker);
  if(snapshot.state!=="listed"||snapshot.maker_role!=="buyer"||snapshot.taker!==member.actor||target.binding.role!=="taker_bond"||
    !maker.pairing?.joint||!d.buyerPermit||d.locks.length!==1||lock.role!=="maker_bond"||lock.vout!==0||
    lock.value!==Number(snapshot.maker_bond_sats)||lock.script!==hex(bond.pkScript)||lock.signer!==undefined||
    !d.taker||d.taker.actor!==member.actor||d.taker.key===maker.pairing.owner||d.taker.address!==member.address||
    d.taker.payoutKey!==member.params.pubKey||member.coordinator.authority!==d.arbiter||
    approval.retryTag||approval.offlinePairing||approval.deferSale||approval.sharedSale)
    throw new TradeValidationError("The joint deposit differs from the approved offer.");
  return jointFunding(wallet,maker.pairing,jointDeposit(d),bond,escrowContract(target.binding),lock.txid,
    d.taker.key,d.buyerPermit,inputs,target.value,ArkAddress.decode(member.address).pkScript,change);
}

export async function signJointFunding(wallet:Wallet,approval:FundingApproval,target:Target,d:TradeDetails,
  coins:ExtendedVirtualCoin[],contracts:ContractMap){
  const change=coins.reduce((total,coin)=>total+coin.value,0)-target.value;
  if(!coins.length||coins.length>=MAX_ARK_INPUTS||change!==0&&change<330||
    coins.some(c=>c.assets?.length||c.operatorKeyTweaks?.length))return;
  const inputs=[];
  for(const coin of coins){
    const input=ordinaryInput(coin,contracts,d);
    if(!input||hex(input.tapTree)!==hex(coin.tapTree))return;
    inputs.push(input);
  }
  const {arkTx,checkpoints}=build(wallet,approval,target,d,inputs,change);
  // Reserve room for both signature shares on every input before signing.
  if(psbtString(arkTx).length+352*checkpoints.length>MAX_ARK_PSBT_CHARS)return;
  const signers=new Map(await Promise.all([...new Set(coins.map(c=>c.script))].map(async script=>
    [script,await contractSigner(wallet,contracts[script].descriptor)] as const)));
  let signed=arkTx;
  const checkpointTxs=[psbtString(checkpoints[0])];
  for(const [i,coin] of coins.entries()){
    const signer=signers.get(coin.script)!;
    signed=await signer.sign(signed,[i+1]);
    checkpointTxs.push(psbtString(await signer.sign(checkpoints[i+1],[0])));
  }
  return {request:{signedArkTx:psbtString(signed),checkpointTxs},joint:{checkpoints:checkpoints.slice(1).map(cp=>cp.id),change}};
}

// Rebuild from the journal on restore. The grant commits to the maker
// checkpoint, which pins the unroll script for every other checkpoint too.
export function validateJointFunding({tx,inputs}:ReturnType<typeof parseSubmit>,funding:EscrowFunding,target:Target){
  const joint=funding.joint,d=details(funding.snapshot),{contracts}=funding;
  const invalid=()=>new TradeValidationError("The saved joint funding differs from the approved contribution.");
  if(!joint||Object.keys(joint).length!==2||!Array.isArray(joint.checkpoints)||joint.checkpoints.length!==inputs.length-1||
    funding.subdust||joint.change&&contracts[hex(ArkAddress.decode(funding.member.address).pkScript)]?.descriptor!==funding.member.descriptor)
    throw invalid();
  const unroll=VtxoScript.decode(getArkPsbtFields(tx,0,VtxoTaprootTree)[0]).scripts[0];
  const coins=inputs.slice(1).map(({txid,vout,value,script,checkpoint},i)=>{
    const coin=ordinaryInput({txid,vout,value:Number(value),script},contracts,d);
    if(!coin||joint.checkpoints[i]!==checkpoint.id)throw invalid();
    return coin;
  });
  const expected=build({serverUnrollScript:CSVMultisigTapscript.decode(unroll)},funding,target,d,coins,joint.change);
  function attach(template:Transaction,actual:Transaction,index:number,owner:string){
    const {tapScriptSig}=actual.getInput(index);
    if(tapScriptSig?.length!==1)throw invalid();
    verifyTapscriptSignatures(actual,index,[owner]);
    template.updateInput(index,{tapScriptSig},true);
  }
  for(const [i,{script,checkpoint}] of inputs.entries()){
    if(i){
      const owner=contracts[script].params.pubKey;
      attach(expected.arkTx,tx,i,owner);
      attach(expected.checkpoints[i],checkpoint,0,owner);
    }
    if(psbtString(checkpoint)!==psbtString(expected.checkpoints[i]))throw invalid();
  }
  if(psbtString(tx)!==psbtString(expected.arkTx))throw invalid();
}
