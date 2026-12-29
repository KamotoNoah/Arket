import {buildOffchainTx,contractSigner,Proof,type Wallet} from "@arkade-os/sdk";
import type {components} from "../api.gen";
import {COORDINATOR,NETWORK,TradeValidationError,hex,toBase64} from "../protocol";
import {binding,details,tradeCommandBytes,type TradeCommand,type LockedOutput} from "../trade/model";
import {escrowContract} from "./contracts";
import type {SubmitRecord} from "./financial";
import {signTrade,type WalletKeys} from "./keys";
import {permissionHash,saleInputs,saleTree} from "./offline-sale-contract";
import {financialPSBT,psbtString} from "./psbt";
import {escrowSigner} from "./trade";

// This is the only moment an owner authorizes a future buyer. No secret or
// general signing capability leaves the wallet. The separate lookup proof
// permits recovery after submission even if the seller stays offline.
export async function approveOfflineSale(wallet:Wallet,keys:WalletKeys,record:SubmitRecord,locks:LockedOutput[]){
  const funding=record.funding!;
  const {snapshot,member}=funding,d=details(snapshot);
  const bound=binding(snapshot,"maker_bond",d),terms=bound.sale!;
  const bond=escrowContract(bound),tx=financialPSBT(record.request.signedArkTx);
  const sale=saleTree(terms,bound.keys,d.delay,bound.penaltyAt!);
  if(!funding.automaticSale||funding.automaticSale.limitSats!==terms.maximum||member.actor!==snapshot.maker||
    tx.id!==locks[0]?.txid||locks.length!==1||hex(bond.pkScript)!==locks[0].script||
    tx.getOutput(0).amount!==BigInt(terms.bond)||hex(tx.getOutput(0).script!)!==locks[0].script||
    tx.getOutput(1).amount!==BigInt(terms.maximum)+330n||hex(tx.getOutput(1).script!)!==hex(sale.pkScript))
    throw new TradeValidationError("The sale approval differs from the saved deposit.");
  const {inputs,lookup}=saleInputs(terms,sale,bond,tx.id);
  const {checkpoints}=buildOffchainTx(inputs,[{script:bond.pkScript,amount:inputs.reduce((n,i)=>n+BigInt(i.value),0n)}],wallet.serverUnrollScript);
  const owner=await contractSigner(wallet,member.descriptor);
  if(hex(await owner.xOnlyPublicKey())!==terms.owner)throw new TradeValidationError("This sale belongs to another wallet.");
  const permit=hex(await owner.signMessage(permissionHash(terms.scope,checkpoints),"schnorr"));
  const proof=Proof.create({type:"get-pending-tx",expire_at:0},lookup,[]);
  const maker=escrowSigner(keys,member);
  try{
    const pendingProof=psbtString(await owner.sign(await maker.signer.sign(proof,[0,1]),[2]));
    const command:TradeCommand={command_id:crypto.randomUUID(),actor:member.actor,trade_id:snapshot.id,
      expected_revision:snapshot.revision,action:"pair_bond",network:NETWORK,coordinator:COORDINATOR,
      payload:JSON.stringify({generation:d.generation,locks,limitSats:terms.maximum,permit})};
    return {consent:{command,signature:signTrade(tradeCommandBytes(command),keys,snapshot.id)},
      pendingProof,publication:toBase64(tx.toBytes())} satisfies components["schemas"]["OfflineGrant"];
  }finally{maker.raw.fill(0);}
}
