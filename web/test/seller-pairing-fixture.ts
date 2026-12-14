import {DefaultVtxo,SingleKey,type ExtendedVirtualCoin} from "@arkade-os/sdk";
import {signDirectFixture,tradeCryptoFixture} from "./trade-fixture";
import {settlementPlan,tradeCommandBytes,type TradeCommand,type SignedTradeCommand} from "../src/trade/model";
import {COORDINATOR,NETWORK,hex,type Trade} from "../src/protocol";
import {signTrade,type WalletKeys} from "../src/wallet/keys";
import {escrowSigner} from "../src/wallet/trade";
import {buildSellerPairing} from "../src/wallet/mixed-pairing";
import {psbtString,financialPSBT} from "../src/wallet/psbt";

export function sellerPairingConsent(trade:Trade,keys:WalletKeys,operation:string):SignedTradeCommand{
  const plan=settlementPlan(trade,{outcome:"pairing"});
  const command:TradeCommand={command_id:crypto.randomUUID(),actor:trade.maker,trade_id:trade.id,expected_revision:trade.revision,
    action:"pair_bond",network:NETWORK,coordinator:COORDINATOR,payload:JSON.stringify({generation:plan.details.generation,locks:plan.locks,operation,securePrincipal:trade.principal_sats})};
  return {command,signature:signTrade(tradeCommandBytes(command),keys,trade.id)};
}

export async function sellerPairingFixture(authority?:string,values=[60000,50000]){
  const f=await tradeCryptoFixture("seller",authority,undefined,undefined,false,undefined,true);
  const {trade,data,seller,sellerMember,arbiter,operator}=f;
  trade.state="matched";
  delete data.paymentReadyAt;delete data.deadline;delete data.timingProof;delete data.releaseConsent;
  data.fundingDeadline=data.matchedAt!+data.directFunding!.fundingWindow;
  trade.details=JSON.stringify(data);
  if(!authority)await signDirectFixture(f);
  const plan=settlementPlan(trade,{outcome:"pairing"});
  const signers=values.map(()=>SingleKey.fromRandomBytes());
  const coins=await Promise.all(signers.map(async(signer,i)=>{
    const script=new DefaultVtxo.Script({pubKey:await signer.xOnlyPublicKey(),serverPubKey:await operator.xOnlyPublicKey(),
      csvTimelock:{type:"seconds",value:BigInt(data.delay)}});
    return {txid:hex(crypto.getRandomValues(new Uint8Array(32))),vout:i,script:hex(script.pkScript),
      value:values[i],tapTree:script.encode(),forfeitTapLeafScript:script.forfeit()} as ExtendedVirtualCoin;
  }));
  const maker=escrowSigner(seller,sellerMember);
  try{
    const payout=await buildSellerPairing(f.wallet,plan,maker.signer,coins,signers);
    const operation=financialPSBT(payout.signedArkTx).id;
    const pairingConsent=sellerPairingConsent(trade,seller,operation);
    const released=authority?payout:{
      signedArkTx:psbtString(await arbiter.sign(financialPSBT(payout.signedArkTx),[0])),
      checkpointTxs:[psbtString(await arbiter.sign(financialPSBT(payout.checkpointTxs[0]),[0])),...payout.checkpointTxs.slice(1)],
      pendingProof:psbtString(await arbiter.sign(financialPSBT(payout.pendingProof),[0,1]))};
    return {...f,payout,operation,coins,plan,pairingConsent,released};
  }finally{maker.raw.fill(0);}
}
