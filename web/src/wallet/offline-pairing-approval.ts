import {buildOffchainTx,contractSigner,Proof,type Wallet} from "@arkade-os/sdk";
import type {components} from "../api.gen";
import {COORDINATOR,NETWORK,TradeValidationError,hex,toBase64} from "../protocol";
import {binding,details,tradeCommandBytes,type TradeCommand,type LockedOutput} from "../trade/model";
import {spendableSaleSats} from "../trade/terms";
import {escrowContract} from "./contracts";
import {checkSharedSale} from "./sale-coin";
import type {SharedSale,SubmitRecord} from "./financial";
import {signTrade,type WalletKeys} from "./keys";
import {permissionHash,pairingInputs,pairingTree} from "./offline-pairing-contract";
import {financialPSBT,psbtString} from "./psbt";
import {escrowSigner} from "./trade";

// This is the only moment an owner authorizes a future match. No secret or
// general signing capability leaves the wallet. The separate lookup proof
// permits recovery after submission even if the maker stays offline.
export async function approveOfflinePairing(wallet:Wallet,keys:WalletKeys,record:SubmitRecord,locks:LockedOutput[],activation?:{signedArkTx:string;shared?:SharedSale;spentBy?:string}){
  const funding=record.funding;
  if(!funding?.offlinePairing||(!activation?.spentBy&&!!funding.deferSale!==!!activation)||activation&&funding.snapshot.maker_role!=="seller")
    throw new TradeValidationError("The sale transfer differs from the approved funding method.");
  const {snapshot,member}=funding,d=details(snapshot);
  const bound=binding(snapshot,"maker_bond",d),terms=bound.pairing!;
  const bond=escrowContract(bound),tx=financialPSBT(record.request.signedArkTx);
  const deposit=pairingTree(terms.owner,d.arbiter,d.operator,d.delay,terms.joint,snapshot.maker_role==="seller");
  const selected=activation?activation.shared:funding.sharedSale;
  const coin=selected&&checkSharedSale(snapshot,selected);
  const transfer=coin?.parent??(activation&&financialPSBT(activation.signedArkTx));
  const shared=coin&&{owner:coin.owner,value:coin.value,vout:selected!.vout,joint:coin.joint};
  const output=terms.maximum==="0"?undefined:transfer?transfer.getOutput(selected?.vout??0):tx.getOutput(1);
  if(funding.offlinePairing.limitSats!==terms.maximum||!!funding.offlinePairing.joint!==!!terms.joint||member.actor!==snapshot.maker||
    tx.id!==locks[0]?.txid||locks.length!==1||locks[0].role!=="maker_bond"||locks[0].vout!==0||
    locks[0].value!==Number(terms.bond)||hex(bond.pkScript)!==locks[0].script||
    tx.getOutput(0).amount!==BigInt(terms.bond)||hex(tx.getOutput(0).script!)!==locks[0].script||
    terms.maximum!=="0"&&!coin&&(output?.amount!==spendableSaleSats(terms.maximum)||!output.script||hex(output.script)!==hex(deposit.pkScript)))
    throw new TradeValidationError("The approval differs from the saved deposit.");
  const {inputs,lookup}=pairingInputs(terms,deposit,bond,tx.id,{saleTxid:transfer?.id,shared},coin?.tree);
  const {checkpoints}=buildOffchainTx(inputs,[{script:bond.pkScript,amount:inputs.reduce((n,i)=>n+BigInt(i.value),0n)}],wallet.serverUnrollScript);
  const owner=await contractSigner(wallet,member.descriptor);
  if(hex(await owner.xOnlyPublicKey())!==terms.owner)throw new TradeValidationError("This offer belongs to another wallet.");
  const signer=selected?await contractSigner(wallet,selected.descriptor):owner;
  if(shared&&hex(await signer.xOnlyPublicKey())!==shared.owner)
    throw new TradeValidationError("The sale funds belong to another wallet.");
  const digest=permissionHash(terms,checkpoints);
  const permit=hex(await owner.signMessage(digest,"schnorr"));
  const source=shared&&{...shared,permit:hex(await signer.signMessage(digest,"schnorr"))};
  const proof=Proof.create({type:"get-pending-tx",expire_at:0},lookup,[]);
  const maker=escrowSigner(keys,member);
  try{
    const signed=await maker.signer.sign(proof,[0,1]);
    const pendingProof=psbtString(inputs.length===1?signed:await signer.sign(signed,[2]));
    const command:TradeCommand={command_id:crypto.randomUUID(),actor:member.actor,trade_id:snapshot.id,
      expected_revision:snapshot.revision,action:"pair_bond",network:NETWORK,coordinator:COORDINATOR,
      payload:JSON.stringify({generation:d.generation,locks,limitSats:terms.maximum,permit,saleTxid:transfer?.id,shared:source})};
    return {consent:{command,signature:signTrade(tradeCommandBytes(command),keys,snapshot.id)},
      pendingProof,publication:toBase64(tx.toBytes()),
      ...(transfer&&{salePublication:toBase64(transfer.toBytes())})} satisfies components["schemas"]["OfflineGrant"];
  }finally{maker.raw.fill(0);}
}
