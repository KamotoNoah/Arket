import {buildOffchainTx,contractSigner,Proof,type Wallet} from "@arkade-os/sdk";
import type {components} from "../api.gen";
import {COORDINATOR,NETWORK,TradeValidationError,hex,toBase64} from "../protocol";
import {binding,details,tradeCommandBytes,type TradeCommand,type LockedOutput} from "../trade/model";
import {spendableSaleSats} from "../trade/terms";
import {escrowContract} from "./contracts";
import type {SubmitRecord} from "./financial";
import {signTrade,type WalletKeys} from "./keys";
import {permissionHash,pairingInputs,pairingTree} from "./offline-pairing-contract";
import {financialPSBT,psbtString} from "./psbt";
import {escrowSigner} from "./trade";

// This is the only moment an owner authorizes a future match. No secret or
// general signing capability leaves the wallet. The separate lookup proof
// permits recovery after submission even if the maker stays offline.
export async function approveOfflinePairing(wallet:Wallet,keys:WalletKeys,record:SubmitRecord,locks:LockedOutput[],saleTx?:string){
  const funding=record.funding;
  if(!funding?.offlinePairing||!!funding.deferSale!==(saleTx!==undefined))
    throw new TradeValidationError("The sale transfer differs from the approved funding method.");
  const {snapshot,member}=funding,d=details(snapshot);
  const bound=binding(snapshot,"maker_bond",d),terms=bound.pairing!;
  const bond=escrowContract(bound),tx=financialPSBT(record.request.signedArkTx);
  const sale=pairingTree(terms,bound.keys,d.delay,bound.penaltyAt!);
  const transfer=saleTx===undefined?undefined:financialPSBT(saleTx);
  const output=terms.maximum==="0"?undefined:transfer?transfer.getOutput(0):tx.getOutput(1);
  if(funding.offlinePairing.limitSats!==terms.maximum||member.actor!==snapshot.maker||
    tx.id!==locks[0]?.txid||locks.length!==1||locks[0].role!=="maker_bond"||locks[0].vout!==0||
    locks[0].value!==Number(terms.bond)||hex(bond.pkScript)!==locks[0].script||
    tx.getOutput(0).amount!==BigInt(terms.bond)||hex(tx.getOutput(0).script!)!==locks[0].script||
    terms.maximum!=="0"&&(output?.amount!==spendableSaleSats(terms.maximum)||!output.script||hex(output.script)!==hex(sale.pkScript)))
    throw new TradeValidationError("The approval differs from the saved deposit.");
  const {inputs,lookup}=pairingInputs(terms,sale,bond,tx.id,transfer?.id);
  const {checkpoints}=buildOffchainTx(inputs,[{script:bond.pkScript,amount:inputs.reduce((n,i)=>n+BigInt(i.value),0n)}],wallet.serverUnrollScript);
  const owner=await contractSigner(wallet,member.descriptor);
  if(hex(await owner.xOnlyPublicKey())!==terms.owner)throw new TradeValidationError("This offer belongs to another wallet.");
  const permit=hex(await owner.signMessage(permissionHash(terms.scope,checkpoints),"schnorr"));
  const proof=Proof.create({type:"get-pending-tx",expire_at:0},lookup,[]);
  const maker=escrowSigner(keys,member);
  try{
    const signed=await maker.signer.sign(proof,[0,1]);
    const pendingProof=psbtString(inputs.length===1?signed:await owner.sign(signed,[2]));
    const command:TradeCommand={command_id:crypto.randomUUID(),actor:member.actor,trade_id:snapshot.id,
      expected_revision:snapshot.revision,action:"pair_bond",network:NETWORK,coordinator:COORDINATOR,
      payload:JSON.stringify({generation:d.generation,locks,limitSats:terms.maximum,permit,saleTxid:transfer?.id})};
    return {consent:{command,signature:signTrade(tradeCommandBytes(command),keys,snapshot.id)},
      pendingProof,publication:toBase64(tx.toBytes()),
      ...(transfer&&{salePublication:toBase64(transfer.toBytes())})} satisfies components["schemas"]["OfflineGrant"];
  }finally{maker.raw.fill(0);}
}
