import { canSpendOffchain, type VirtualCoin, type Wallet } from "@arkade-os/sdk";
import { parseSubmit, type Submit } from "./psbt";

export type SelectedEligibility = { until:number; coins:VirtualCoin[] };

export async function requireFreshInputs(wallet:Wallet,request:Submit,selection?:SelectedEligibility) {
  // Wallet.send holds selected inputs out of getSpendableVtxos until it returns.
  // Use the fresh SDK snapshot taken before that hold; a slow checkpoint expires
  // it. Exact resumption observes those specific inputs through the public
  // indexer and SDK eligibility predicate: generic selection intentionally
  // excludes this operation's own reservation. This never selects other coins.
  const {inputs}=parseSubmit(request);
  if(selection&&Date.now()>selection.until)throw new Error("Input eligibility expired. Continue the saved payment to check again.");
  const {vtxos,page}=selection?{vtxos:selection.coins,page:undefined}:
    await wallet.indexerProvider.getVtxos({outpoints:inputs.map(({txid,vout})=>({txid,vout}))});
  const byPoint=new Map(vtxos.map(coin=>[`${coin.txid}:${coin.vout}`,coin]));
  if(page&&page.current<page.total||vtxos.length!==inputs.length||byPoint.size!==inputs.length)
    throw new Error("Financial input observation is incomplete or duplicated.");
  const now={timestamp:new Date()};
  for(const input of inputs){
    const coin=byPoint.get(`${input.txid}:${input.vout}`);
    if(!coin||coin.script!==input.script||BigInt(coin.value)!==input.value||coin.assets?.length||!canSpendOffchain(coin,now))
      throw new Error("Financial input is not currently eligible in the SDK wallet.");
  }
}
