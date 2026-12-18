import { canSpendOffchain, type VirtualCoin, type Wallet } from "@arkade-os/sdk";
import { parseSubmit, type Submit } from "./psbt";

export type SelectedEligibility = { until:number; coins:Awaited<ReturnType<Wallet["getSpendableVtxos"]>> };
const PAIRING_FRESH_MS=2_000;
export type PairingEligibility = { operation:string; started:number; tick:number; coins:VirtualCoin[] };

export async function requireFreshInputs(wallet:Wallet,request:Submit,selection?:SelectedEligibility|PairingEligibility) {
  // Wallet.send holds selected inputs out of getSpendableVtxos until it returns.
  // Use the fresh SDK snapshot taken before that hold; a slow checkpoint expires
  // it. Exact resumption observes those specific inputs through the public
  // indexer and SDK eligibility predicate: generic selection intentionally
  // excludes this operation's own reservation. This never selects other coins.
  const {tx,inputs}=parseSubmit(request);
  let coins:VirtualCoin[]|undefined;
  if(selection && "operation" in selection){
    // The coordinator checked the same inputs before co-signing. Reuse only
    // this uninterrupted seller observation, including time spent on admission.
    const elapsed=Date.now()-selection.started;
    if(selection.operation===tx.id&&elapsed>=0&&elapsed<PAIRING_FRESH_MS&&performance.now()-selection.tick<PAIRING_FRESH_MS)
      coins=selection.coins;
  }else if(selection){
    if(Date.now()>selection.until)throw new Error("Input eligibility expired. Continue the saved payment to check again.");
    coins=selection.coins;
  }
  const {vtxos,page}=coins?{vtxos:coins,page:undefined}:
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
