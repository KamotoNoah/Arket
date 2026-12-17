import { canSpendOffchain, type VirtualCoin, type Wallet } from "@arkade-os/sdk";
import { parseSubmit, type Submit } from "./psbt";

export type SelectedEligibility = { until:number; coins:Awaited<ReturnType<Wallet["getSpendableVtxos"]>> };
export async function requireFreshInputs(wallet:Wallet,request:Submit,selection?:SelectedEligibility) {
  // Wallet.send holds selected inputs out of getSpendableVtxos until it returns.
  // Use the fresh SDK snapshot taken before that hold; a slow checkpoint expires
  // it. Exact resumption observes those specific inputs through the public
  // indexer and SDK eligibility predicate: generic selection intentionally
  // excludes this operation's own reservation. This never selects other coins.
  if(selection && Date.now()>selection.until) throw new Error("Input eligibility expired. Continue the saved payment to check again.");
  const inputs=parseSubmit(request).inputs;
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
