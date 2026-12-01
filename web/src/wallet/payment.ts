import { ArkAddress, P2A, canSpendOffchain, type VirtualCoin, type Wallet } from "@arkade-os/sdk";
import { hex, unhex } from "../protocol";
import { financialPSBT, selectedInputs, withholdCheckpoints, type Submit } from "./psbt";
import { verifyTradePayment, type TradeMember } from "../trade/model";
import type {Trade} from "../protocol";
export { withholdCheckpoints } from "./psbt";

// Recipient/amount are already committed by output zero of the exact signed
// request. Store only the owned-output indices and independent exit destination.
export type Payment = { destination: string; owned: number[]; lightning?:string;
  lightningSend?:string;lightningRefund?:string;
  trade?:{member:TradeMember;snapshot:Trade;pendingProof:string;checkpointTxs?:string[];purpose?:"recipient-approval";takeFunding?:string} };
export type SelectedEligibility = { until:number; coins:Awaited<ReturnType<Wallet["getSpendableVtxos"]>> };
export async function requireFreshInputs(wallet:Wallet,request:Submit,selection?:SelectedEligibility) {
  // Wallet.send holds selected inputs out of getSpendableVtxos until it returns.
  // Use the fresh SDK snapshot taken before that hold; a slow checkpoint expires
  // it. Exact resumption observes those specific inputs through the public
  // indexer and SDK eligibility predicate: generic selection intentionally
  // excludes this operation's own reservation. This never selects other coins.
  if(selection && Date.now()>selection.until) throw new Error("Input eligibility expired. Continue the saved payment to check again.");
  const inputs=selectedInputs(request);
  let coins:VirtualCoin[]|undefined=selection?.coins;
  if(!coins){
    const {vtxos,page}=await wallet.indexerProvider.getVtxos({outpoints:inputs.map(({txid,vout})=>({txid,vout}))});
    if(page&&page.current<page.total||vtxos.length!==inputs.length||new Set(vtxos.map(coin=>`${coin.txid}:${coin.vout}`)).size!==inputs.length)
      throw new Error("Financial input observation is incomplete or duplicated.");
    coins=vtxos.filter(coin=>!coin.assets?.length&&canSpendOffchain(coin,{timestamp:new Date()}));
  }
  for(const input of inputs) if(!coins.some(coin=>coin.txid===input.txid && coin.vout===input.vout &&
    coin.script===input.script && BigInt(coin.value)===input.value))
    throw new Error("Financial input is not currently eligible in the SDK wallet.");
}
export function paymentOutput(request: Submit) {
  const output = financialPSBT(request.signedArkTx).getOutput(0);
  if (!output.script || !/^5120[0-9a-f]{64}$/.test(hex(output.script)) || !output.amount ||
    output.amount < 330n || output.amount > 2_100_000_000_000_000n)
    throw new Error("Payment needs a supported Bitcoin recipient output.");
  return {script:output.script,amount:output.amount};
}
export function paymentRecipient(request: Submit, operator: string, hrp = "tark") {
  const output=paymentOutput(request);
  return { address: new ArkAddress(unhex(operator),
    output.script.slice(2), hrp).encode(), amount: output.amount.toString() };
}
export function validatePayment(request: Submit, payment: Payment) {
  if(payment.trade){
    verifyTradePayment(request,payment);
    return;
  }
  const tx = financialPSBT(request.signedArkTx);
  if (!payment.destination || !Array.isArray(payment.owned) || new Set(payment.owned).size !== payment.owned.length ||
    payment.owned.some(vout => !Number.isInteger(vout) || vout < 0 || vout >= tx.outputsLength) || tx.outputsLength > 3)
    throw new Error("Payment recovery output bindings differ.");
  if(payment.lightning!==undefined && (!/^[0-9a-f]{64}$/.test(payment.lightning) ||
    payment.owned.length!==1 || payment.owned[0]!==0))
    throw new Error("Lightning claim must recover its exact owned payout.");
  if(payment.lightningSend!==undefined&&(!/^[0-9a-f]{64}$/.test(payment.lightningSend)||payment.lightning!==undefined||
    !payment.owned.includes(0)||payment.lightningRefund&&(payment.owned.length!==1||payment.owned[0]!==0)))
    throw new Error("Lightning send must preserve its exact refund recovery.");
  if(payment.lightningRefund&&!payment.lightningSend)throw new Error("Lightning refund needs its saved quote.");
  if(payment.lightningRefund&&!/^[0-9a-f]{64}$/.test(payment.lightningRefund))throw new Error("Lightning refund needs its exact funding outpoint.");
  let total = 0n;
  for (let vout = 0; vout < tx.outputsLength; vout++) {
    const output = tx.getOutput(vout);
    if (output.script && hex(output.script) === hex(P2A.script) && output.amount === P2A.amount) {
      if (payment.owned.includes(vout)) throw new Error("Payment recovery cannot include an anchor.");
      continue;
    }
    if (!output.script || !/^5120[0-9a-f]{64}$/.test(hex(output.script)) || !output.amount ||
      output.amount < 330n || vout !== 0 && !payment.owned.includes(vout))
      throw new Error("Payment contains an unsupported or unowned change output.");
    total += output.amount;
  }
  if (selectedInputs(request).reduce((sum,input) => sum + input.value,0n) !== total)
    throw new Error("Payment must preserve the exact recipient, change and zero Ark fee.");
}
