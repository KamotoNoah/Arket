import {
  ArkAddress, Intent, MultisigTapscript, P2A, collectContracts, contractSigner,
  identityDescriptor, verifyTapscriptSignatures, type ExtendedVirtualCoin,
  type Identity, type Wallet,
} from "@arkade-os/sdk";
import {hex} from "../protocol";
import {payouts,payoutTransactions,tradeInputs,type Payout,type SettlementPlan,type TradeMember} from "../trade/model";
import {financialPSBT,MAX_ARK_INPUTS,MAX_ARK_PSBT_CHARS,psbtString,selectedInputs} from "./psbt";
import {ownedContractHandler,ownedContractKey} from "./owned-contract";

// The buyer's deposit stays untouched. The seller changes the publication
// contract and supplies the full principal in the very same transaction.
function outputs(plan:SettlementPlan, walletSats:bigint) {
  const [escrow]=payouts(plan),change=walletSats-BigInt(plan.trade.principal_sats);
  if(plan.outcome!=="pairing"||plan.trade.maker_role!=="seller"||!plan.details.directFunding||
    change<0n||change>0n&&change<330n)throw new Error("The sale needs exact funding and spendable change.");
  return change===0n?[escrow]:[escrow,{script:ArkAddress.decode(plan.details.maker.address).pkScript,amount:change}];
}

export async function signSellerPairing(wallet:Wallet,plan:SettlementPlan,maker:Identity,coins:ExtendedVirtualCoin[]):Promise<Payout>{
  if(!coins.length||coins.length>=MAX_ARK_INPUTS)throw new Error("Too many inputs to fund this sale. Renew your wallet funds first.");
  const scripts=[...new Set(coins.map(c=>c.script))];
  const contracts=await collectContracts(wallet.contractRepository,{script:scripts});
  const byScript=new Map(contracts.map(c=>[c.script,c]));
  const signers=await Promise.all(coins.map(async coin=>{
    const contract=byScript.get(coin.script);
    if(!contract||!ownedContractHandler(contract.type,contract.params)||coin.assets?.length)
      throw new Error("The selected sale input does not belong to an available wallet contract.");
    const descriptor=contract.metadata?.signingDescriptor??await identityDescriptor(wallet.identity);
    if(typeof descriptor!=="string")throw new Error("Missing wallet input signing details.");
    const signer=await contractSigner(wallet,descriptor);
    if(hex(await signer.xOnlyPublicKey())!==ownedContractKey(contract.type,contract.params))
      throw new Error("The sale input signer differs from its wallet contract.");
    return signer;
  }));
  if(contracts.some(c=>c.type==="executor")){
    const manager=await wallet.getContractManager();
    if(manager.withOperatorKeyTweaks)coins=await manager.withOperatorKeyTweaks(coins);
  }
  return buildSellerPairing(wallet,plan,maker,coins,signers);
}

export async function buildSellerPairing(wallet:Pick<Wallet,"serverUnrollScript">,plan:SettlementPlan,maker:Identity,coins:ExtendedVirtualCoin[],signers:Identity[]){
  const inputs=tradeInputs(plan);
  for(const coin of coins)inputs.push({txid:coin.txid,vout:coin.vout,value:coin.value,script:coin.script,
    tapTree:coin.tapTree,tapLeafScript:coin.forfeitTapLeafScript,...(coin.operatorKeyTweaks?{operatorKeyTweaks:coin.operatorKeyTweaks}:{})});
  const amounts=outputs(plan,coins.reduce((sum,c)=>sum+BigInt(c.value),0n));
  const template=payoutTransactions(wallet,inputs,amounts);
  const keys=[maker,...signers];
  let tx=template.arkTx,proof=template.proof;
  // The SDK intent proof also signs the synthetic message with input zero.
  for(const [i,key] of keys.entries()){
    tx=await key.sign(tx,[i]);
    proof=await key.sign(proof,i===0?[0,1]:[i+1]);
  }
  const bundle={signedArkTx:psbtString(tx),pendingProof:psbtString(proof),
    checkpointTxs:await Promise.all(template.checkpoints.map(async(cp,i)=>psbtString(await keys[i].sign(cp,[0]))))};
  if(bundle.signedArkTx.length+(keys.length+1)*176>MAX_ARK_PSBT_CHARS||bundle.pendingProof.length+352>MAX_ARK_PSBT_CHARS)
    throw new Error("The selected inputs exceed the provider transaction limit. Renew your wallet funds first.");
  return bundle;
}

// Also runs on restored records, without querying a mutable wallet balance.
// The maker's signed operation ID binds the transaction and every checkpoint.
export function verifyMixedPayment(plan:SettlementPlan,bundle:Payout,member:TradeMember,owned:number[],cosigned=true){
  const d=plan.details,source=plan.locks[0],tx=financialPSBT(bundle.signedArkTx),proof=financialPSBT(bundle.pendingProof);
  const inputs=selectedInputs(bundle,true),[bond,...wallet]=inputs;
  if(member.actor!==plan.trade.maker||member.address!==d.maker.address||member.generation!==d.generation||member.id!==plan.id||
    !wallet.length||proof.inputsLength!==tx.inputsLength+1||bond.txid!==source.txid||bond.vout!==source.vout||
    bond.script!==source.script||bond.value!==BigInt(source.value))
    throw new Error("The seller's original deposit or wallet inputs differ.");
  const expected=outputs(plan,wallet.reduce((sum,input)=>sum+input.value,0n));
  if(tx.outputsLength!==expected.length+1||JSON.stringify(owned)!==(expected.length===2?"[1]":"[]")||
    expected.some(({script,amount},i)=>tx.getOutput(i).amount!==amount||hex(tx.getOutput(i).script!)!==hex(script))||
    tx.getOutput(expected.length).amount!==0n||hex(tx.getOutput(expected.length).script!)!==hex(P2A.script))
    throw new Error("The paired seller amount or wallet change differs.");
  const lookup=Intent.create({type:"get-pending-tx",expire_at:0},inputs.map(({input})=>({
    txid:input.txid,index:input.index,witnessUtxo:input.witnessUtxo,sequence:input.sequence,
  })));
  if(lookup.id!==proof.id)throw new Error("The seller funding proof is for a different request.");
  for(const [i,item] of inputs.entries()){
    const leaf=item.input.tapLeafScript?.[0]?.[1];
    if(!leaf||item.input.tapLeafScript?.length!==1)throw new Error("The pairing input script is missing.");
    const keys=MultisigTapscript.decode(leaf.slice(0,-1)).params.pubkeys.map(hex);
    const required=i===0?(cosigned?[d.maker.key,d.arbiter]:[d.maker.key]):[keys[0]];
    const pi=proof.getInput(i+1);
    const paths=[tx.getInput(i),pi];
    if(i===0)paths.push(proof.getInput(0));
    if((i===0?keys.join()!==[d.maker.key,d.arbiter,d.operator].join():
      keys.length!==2||keys[1]!==d.operator||[d.operator,d.arbiter,d.taker!.key].includes(keys[0]))||
      paths.some(input=>input.tapLeafScript?.length!==1||hex(input.tapLeafScript[0][1])!==hex(leaf))||
      !pi.txid||hex(pi.txid)!==item.txid||pi.index!==item.vout||pi.witnessUtxo?.amount!==item.value||
      hex(pi.witnessUtxo.script)!==item.script)
      throw new Error("The seller funding signer or proof differs.");
    verifyTapscriptSignatures(tx,i,required);
    verifyTapscriptSignatures(item.checkpoint,0,required);
    verifyTapscriptSignatures(proof,i+1,required,[],[1]);
    if(i===0)verifyTapscriptSignatures(proof,0,required,[],[1]);
  }
}
