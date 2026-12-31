import { canSpendOffchain, type VirtualCoin, type Wallet } from "@arkade-os/sdk";
import type {SettlementPlan,TradePayment} from "../trade/model";
import { parseSubmit, type Submit } from "./psbt";

export type SelectedEligibility = { until:number; coins:VirtualCoin[] };

// Start only after a verified seller receipt and an empty submission journal.
// This is a single in-memory observation, never an eligibility decision. Even
// if signing fails before it is consumed, the read cannot reject unhandled.
export function prefetchReleaseInputs(wallet:Wallet,plan:SettlementPlan,operation:string) {
  const {trade,details:d,locks}=plan;
  if(plan.state!=="releasing"||plan.outcome!==undefined||!d.makerBondPaired||!d.released||
    d.preparation||d.renewedRelease||d.renewalHistory?.length||d.readinessProof||d.dispute||locks.length!==2)return;
  const {id,revision}=trade,{generation}=d,reader=wallet.indexerProvider;
  const seller=trade.maker_role==="seller"?trade.maker:trade.taker;
  const outpoints=locks.map(({txid,vout})=>({txid,vout}));
  let received:number|undefined,used=false;
  const read=reader.getVtxos({outpoints});
  const settled=()=>{received=Date.now();};
  void read.then(settled,settled);
  return (current:Wallet,payment:TradePayment,parsed:ReturnType<typeof parseSubmit>)=>{
    if(used)return;
    used=true;
    const {snapshot,member}=payment;
    if(current!==wallet||current.indexerProvider!==reader||payment.purpose||payment.takeFunding||
      snapshot.state!=="releasing"||snapshot.id!==id||snapshot.revision!==revision||
      member.id!==id||member.generation!==generation||member.actor!==seller||
      parsed.tx.id!==operation||parsed.inputs.length!==outpoints.length||
      !parsed.inputs.every(input=>outpoints.some(o=>o.txid===input.txid&&o.vout===input.vout)))return;
    // Never start another request while this one is in flight. A slow local
    // commit or a suspended wallet must obtain a new observation.
    if(received!==undefined){
      const age=Date.now()-received;
      if(age<0||age>=2_000)return;
    }
    return read;
  };
}

export type ReleaseInputs=ReturnType<typeof prefetchReleaseInputs>;

export async function requireFreshInputs(wallet:Wallet,request:Submit,selection?:SelectedEligibility,
  release?:ReleaseInputs,payment?:TradePayment) {
  // Wallet.send holds selected inputs out of getSpendableVtxos until it returns.
  // Use the fresh SDK snapshot taken before that hold; a slow checkpoint expires
  // it. Exact resumption observes those specific inputs through the public
  // indexer and SDK eligibility predicate: generic selection intentionally
  // excludes this operation's own reservation. This never selects other coins.
  const parsed=parseSubmit(request),{inputs}=parsed;
  if(selection&&Date.now()>selection.until)throw new Error("Input eligibility expired. Continue the saved payment to check again.");
  const {vtxos,page}=selection?{vtxos:selection.coins,page:undefined}:
    await ((payment&&release?.(wallet,payment,parsed))??
      wallet.indexerProvider.getVtxos({outpoints:inputs.map(({txid,vout})=>({txid,vout}))}));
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
