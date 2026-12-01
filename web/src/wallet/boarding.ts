import { ArkAddress, Transaction,P2A, VtxoScript, TxTree,validateConnectorsTxGraph, verifyTapscriptSignatures,
  type Contract,type SignedIntent, type Intent, type IndexerProvider,type OnchainProvider } from "@arkade-os/sdk";
import {hex, unhex, fromBase64 } from "../protocol";
import { readExitPackage, type ExitMaterial } from "./exit";
import type { FinancialRecord } from "./financial";
import {decodeRecovery} from "./recovery";
import {localRecovery,recoveryRecordKeys} from "./recovery-store";
import {read} from "../trade/storage";
import {tradeCommandSlot,type SignedTradeCommand} from "../trade/model";

// SDK 0.4.79 documented default; getExpiringVtxos takes milliseconds.
export const RENEWAL_WINDOW_MS=3*24*60*60*1000;

export type BatchRequest = {kind:string;intent?:SignedIntent<Intent.Message>;intentId?:string;sweptRecovery?:boolean;
  batchId?:string;pubkey?:string;values?:Record<string,string>;signedCommitmentTx?:string;renewal?:boolean;withdrawal?:boolean;commitmentTx?:string;forfeits?:string[]};

// Decode only the input locators of an authenticated retired registration.
// Do not recover its signing state or infer a successful provider outcome.
export function retainedEscrowInputs(entity:string,value:Record<string,unknown>) {
  if(entity.startsWith("renewal-sponsor:")){
    const signed=value.signed as import("../trade/model").SignedTradeCommand|undefined;
    const command=signed?.command;
    if(value.kind!=="trade-command"||command?.action!=="renew_escrow"||entity!==`renewal-sponsor:${command.trade_id}:${command.command_id}`)
      throw new Error("Invalid retained escrow renewal authorization.");
    const {refresh}=JSON.parse(command.payload);
    if(!Number.isSafeInteger(refresh?.feeSats)||refresh.feeSats<=0)
      throw new Error("Missing exact escrow renewal fee.");
    const proof=psbt(refresh.proof);
    if(proof.inputsLength!==5||proof.outputsLength!==4)
      throw new Error("Invalid retained escrow renewal input scope.");
    const input=proof.getInput(4);
    if(!input.txid||input.index===undefined)throw new Error("Missing escrow renewal sponsor.");
    return [{txid:hex(input.txid),vout:input.index}];
  }
  if(entity.startsWith("trade-bitcoin-payout:")){
    const intent=value.intent as {registerProof:string;intentTxId:string;intentVtxos:{txid:string;vout:number}[]}|undefined;
    if(value.kind!=="trade-bitcoin-payout"||!intent||intent.intentTxId!==value.id||intent.intentVtxos?.length!==1)
      throw new Error("Invalid retained Bitcoin payout binding.");
    const proof=psbt(intent.registerProof),point=intent.intentVtxos[0],input=proof.getInput(1);
    if(proof.id!==intent.intentTxId||proof.inputsLength!==2||!input.txid||hex(input.txid)!==point.txid||input.index!==point.vout)
      throw new Error("The retained Bitcoin payout has changed inputs.");
    return [{txid:point.txid,vout:point.vout}];
  }
  if(value.kind!=="escrow-boarding-phase"&&value.kind!=="escrow-offboarding-phase")return [];
  const match=/^eb:([^:]+):([0-9a-f]{64}):submit$/.exec(entity);
  if(!match)return [];
  const request=value.request as {kind?:string;intent?:{proof:string;message?:{type:string}}}|undefined;
  const count=value.kind==="escrow-offboarding-phase"?3:1;
  if(request?.kind!==value.kind.replace(/phase$/,"register")||request.intent?.message?.type!=="register")
    throw new Error("The retained escrow registration has no exact intent.");
  const proof=psbt(request.intent.proof);
  if(proof.id!==match[2]||proof.inputsLength!==count+1)throw new Error("The retained escrow registration has changed inputs.");
  return Array.from({length:count},(_,index)=>{
    const input=proof.getInput(index+1);
    if(!input.txid||input.index===undefined)throw new Error("The retained escrow input is missing.");
    return {txid:hex(input.txid),vout:input.index};
  });
}
// A refusal releases only the input bound to this exact signed command.
async function renewalSponsorRefused(signed:SignedTradeCommand){
  const saved=await read<{signed?:SignedTradeCommand;status?:string;sponsorRefused?:boolean}>("commands",tradeCommandSlot(signed.command));
  return saved?.status==="rejected"&&saved.sponsorRefused===true&&saved.signed?.signature===signed.signature;
}
export async function activeEscrowInputs(entity:string,payload:Record<string,unknown>){
  const points=retainedEscrowInputs(entity,payload);
  if(entity.startsWith("renewal-sponsor:")&&await renewalSponsorRefused(payload.signed as SignedTradeCommand))return [];
  return points;
}
export async function loadRetainedEscrowInputs(account:string,key:Uint8Array){
  const [phases,withdrawals,sponsors]=await Promise.all([
    recoveryRecordKeys(account,"eb:"),recoveryRecordKeys(account,"trade-bitcoin-payout:"),
    recoveryRecordKeys(account,"renewal-sponsor:"),
  ]);
  const entities=[...phases.filter(entity=>entity.endsWith(":submit")),...withdrawals,...sponsors];
  const records=await localRecovery(account,entities);
  if(records.length!==entities.length)throw new Error("Retained escrow input bindings are incomplete.");
  return (await Promise.all(records.map(async saved=>{
    const record=decodeRecovery(key,saved.event,saved.parts);
    if(record.entity!==saved.entity||record.revision!==1||record.parent!==null||record.payload.protocol!=="arket.market.v1")
      throw new Error("Invalid retained escrow registration.");
    const points=await activeEscrowInputs(record.entity,record.payload);
    if(!points.length&&!record.entity.startsWith("renewal-sponsor:"))throw new Error("Retained escrow input bindings are missing.");
    return points;
  }))).flat();
}
export const isEscrowBoarding=(contract:Contract)=>contract.type==="boarding"&&contract.metadata?.escrowBoarding!==undefined;

export type BoardingRecord = {
  stage:"boarding";
  forfeitScript?:string;recipient?:{address:string;descriptor:string;params:Record<string,string>};
  request:BatchRequest & {intent:SignedIntent<Intent.RegisterMessage>};
  cancel:BatchRequest & {intent:SignedIntent<Intent.DeleteMessage>};
  // Intent already binds outpoints/amounts. Preserve only otherwise-lost
  // public exit leaves and HD key locators, not contract display/watch state.
  deposits:{tapTree:string;signingDescriptor?:string}[];
  destination:string;
} | {stage:"boarding-recovery";request:BatchRequest;transactions:string[];target:{txid:string;vout:number;script:string;value:number}}
  | {stage:"boarding-finalize";request:BatchRequest;exits:ExitMaterial[];connectors?:{txid:string;tx:string;children:Record<number,string>}[]}
  | {stage:"boarding-aborted";arkTxid:string};
export type BoardingObserver = (initial:Extract<BoardingRecord,{stage:"boarding"}>,final:Extract<BoardingRecord,{stage:"boarding-finalize"}>)=>Promise<boolean>;
const psbt=(value:string)=>Transaction.fromPSBT(fromBase64(value));
// Provider roots can contain Bitcoin witnesses; compare the same unsigned
// commitment that the SDK validated, retaining the complete saved root bytes.
const sameRoot=(root:string|undefined,commitment:Transaction)=>!!root&&
  hex(Transaction.fromRaw(unhex(root)).unsignedTx)===hex(commitment.unsignedTx);

export function validateBoarding(id:string,stages:Map<string,FinancialRecord>) {
  const initial=stages.get("boarding");
  if(initial?.stage!=="boarding" || initial.request.kind!=="boarding-register" ||
    psbt(initial.request.intent.proof).id!==id || initial.request.intent.message.type!=="register" ||
    (initial.request.withdrawal ? initial.request.intent.message.onchain_output_indexes.length!==1 : initial.request.intent.message.onchain_output_indexes.length!==0) ||
    initial.request.intent.message.cosigners_public_keys.length>1 || initial.request.renewal&&initial.request.withdrawal ||
    initial.cancel.kind!=="boarding-abort" || initial.cancel.intent.message.type!=="delete" ||
    !initial.destination || initial.request.sweptRecovery&&(!initial.request.renewal||initial.request.withdrawal))
    throw new Error("Financial boarding recovery needs its exact intent and cancellation proof.");
  const proof=psbt(initial.request.intent.proof),deletion=psbt(initial.cancel.intent.proof);
  if(proof.inputsLength<2 || proof.inputsLength>101 || initial.deposits.length!==proof.inputsLength-1 || deletion.inputsLength!==proof.inputsLength)
    throw new Error("Financial boarding input scope differs.");
  const inputs=Array.from({length:proof.inputsLength-1},(_,i)=>proof.getInput(i+1));
  const native=initial.request.withdrawal?initial.request.intent.message.onchain_output_indexes[0]:undefined;
  const outputs=Array.from({length:proof.outputsLength},(_,i)=>({index:i,...proof.getOutput(i)})).filter(out=>out.amount && out.amount>0n);
  const recipients=outputs.filter(out=>out.index!==native),virtual=initial.request.renewal||initial.request.withdrawal;
  if(initial.request.sweptRecovery&&(!initial.recipient||hex(ArkAddress.decode(initial.recipient.address).pkScript)!==hex(recipients[0]?.script??new Uint8Array())))
    throw new Error("Financial swept recovery needs its exact same-wallet HD recipient.");
  if(recipients.length&&initial.request.intent.message.cosigners_public_keys.length!==1)
    throw new Error("Financial batch needs its exact Ark tree cosigner.");
  const value=inputs.reduce((sum,input)=>sum+(input.witnessUtxo?.amount??0n),0n);
  if(initial.request.withdrawal){
    if(!Number.isInteger(native)||!outputs.some(out=>out.index===native&&out.amount!>=330n)||!proof.getOutputAddress(native!)||
      recipients.length>1||recipients.some(out=>!out.script||out.amount!<330n)||outputs.reduce((sum,out)=>sum+out.amount!,0n)>value)
      throw new Error("Financial withdrawal intent outputs or fees differ.");
  }else if(recipients.length!==1 || !recipients[0].script || recipients[0].amount!==value)
    throw new Error("Financial boarding needs one exact zero-fee Ark recipient.");
  inputs.forEach((input,i)=>{
    const cancel=deletion.getInput(i+1),tree=VtxoScript.decode(unhex(initial.deposits[i].tapTree));
    if(!input.txid || input.index===undefined || !input.witnessUtxo || input.witnessUtxo.amount<=0n || hex(tree.pkScript)!==hex(input.witnessUtxo.script) ||
      hex(cancel.txid!)!==hex(input.txid) || cancel.index!==input.index ||
      cancel.witnessUtxo?.amount!==input.witnessUtxo.amount || hex(cancel.witnessUtxo.script)!==hex(input.witnessUtxo.script) ||
      !input.tapScriptSig?.length)
      throw new Error("Financial boarding input binding differs.");
  });
  const recovery=stages.get("boarding-recovery");
  if(recovery){
    if(recovery.stage!=="boarding-recovery"||!initial.request.sweptRecovery||recovery.request.kind!=="boarding-signatures"||
      !recovery.request.sweptRecovery||!recovery.request.commitmentTx||!recovery.transactions.length||recovery.transactions.length>100||
      recovery.target.script!==hex(recipients[0].script!)||BigInt(recovery.target.value)!==recipients[0].amount||
      recovery.request.pubkey!==initial.request.intent.message.cosigners_public_keys[0])
      throw new Error("Financial swept recovery plan differs from its exact ordinary recipient.");
    const nodes=recovery.transactions.map(psbt),ids=new Set(nodes.map(tx=>tx.id));
    const target=nodes.find(tx=>tx.id===recovery.target.txid)?.getOutput(recovery.target.vout);
    if(ids.size!==nodes.length||!target||hex(target.script!)!==recovery.target.script||target.amount!==BigInt(recovery.target.value)||
      JSON.stringify(Object.keys(recovery.request.values??{}).sort())!==JSON.stringify([...ids].sort()))
      throw new Error("Financial swept recovery signing scope differs.");
  }
  const final=stages.get("boarding-finalize");
  if(final?.stage==="boarding-finalize") {
    const commitment=psbt(final.request.signedCommitmentTx??final.request.commitmentTx??"");
    if(final.request.kind!=="boarding-finalize" || final.exits.length!==recipients.length)
      throw new Error("Financial boarding recovery is missing its signed output closure.");
    for(const [i,recipient]of recipients.entries()){
      const exit=final.exits[i],pkg=readExitPackage(exit);
      if(exit.kind!=="exit" || pkg.sweepAddress!==initial.destination || exit.script!==hex(recipient.script!) ||
        BigInt(exit.value)!==recipient.amount || Object.keys(exit.roots).length!==1 ||
        (initial.request.sweptRecovery
          ? !sameRoot(exit.roots[commitment.id],commitment)
          : exit.roots[commitment.id]!==hex(commitment.unsignedTx)))
        throw new Error("Financial boarding exit differs from the exact commitment and recipient.");
    }
    if(native!==undefined)validateWithdrawalCommitment(initial,commitment);
    if(initial.request.sweptRecovery){
      if(recovery?.stage!=="boarding-recovery"||final.request.commitmentTx!==recovery.request.commitmentTx||final.request.forfeits?.length!==0||
        final.exits.length!==1||final.exits[0].outpoint!==`${recovery.target.txid}:${recovery.target.vout}`)
        throw new Error("Financial swept recovery graph differs from its saved signing plan.");
    }else if(virtual){
      if(!initial.forfeitScript||recipients.length&&(!initial.recipient||hex(ArkAddress.decode(initial.recipient.address).pkScript)!==hex(recipients[0].script!))||!recipients.length&&initial.recipient||!final.connectors||final.request.signedCommitmentTx||final.request.forfeits?.length!==inputs.length)throw new Error("Financial batch is missing its exact forfeits and connector graph.");
      const connectors=TxTree.create(final.connectors);validateConnectorsTxGraph(final.request.commitmentTx!,connectors);
      const leaves=new Map(connectors.leaves().map(tx=>[tx.id,tx]));
      for(const [i,encoded]of final.request.forfeits.entries()){
        const forfeit=psbt(encoded),original=inputs[i],first=forfeit.getInput(0),connector=forfeit.getInput(1),leaf=connector.txid&&leaves.get(hex(connector.txid));
        if(forfeit.inputsLength!==2||forfeit.outputsLength!==2||forfeit.getOutput(1).amount!==0n||hex(forfeit.getOutput(1).script!)!==hex(P2A.script)||hex(first.txid!)!==hex(original.txid!)||first.index!==original.index||
          first.witnessUtxo?.amount!==original.witnessUtxo!.amount||hex(first.witnessUtxo.script)!==hex(original.witnessUtxo!.script)||!leaf||connector.index!==0||
          connector.witnessUtxo?.amount!==leaf.getOutput(0).amount||hex(connector.witnessUtxo!.script)!==hex(leaf.getOutput(0).script!)||hex(forfeit.getOutput(0).script!)!==initial.forfeitScript||
          forfeit.getOutput(0).amount!==first.witnessUtxo.amount+connector.witnessUtxo!.amount)throw new Error("Financial renewal forfeit input, connector or destination differs.");
        leaves.delete(leaf.id);verifyTapscriptSignatures(forfeit,0,original.tapScriptSig!.map(([key])=>hex(key.pubKey)));
      }
    }else for(const input of inputs) {
      const index=Array.from({length:commitment.inputsLength},(_,i)=>i).find(i=>{
        const signed=commitment.getInput(i);
        return hex(signed.txid!)===hex(input.txid!) && signed.index===input.index &&
          signed.witnessUtxo?.amount===input.witnessUtxo!.amount && hex(signed.witnessUtxo.script)===hex(input.witnessUtxo!.script);
      });
      if(index===undefined) throw new Error("Financial boarding commitment omits an exact input.");
      // The registration proof identifies the wallet signers. Verify their
      // commitment signatures with the public SDK before backing up/disclosing.
      // Match the SDK identity's output-committing sighash policy (DEFAULT,
      // ALL, ALL|ANYONECANPAY). The signed tree binds the exact commitment ID.
      verifyTapscriptSignatures(commitment,index,input.tapScriptSig!.map(([key])=>hex(key.pubKey)),[],[0,1,0x81]);
    }
  }
  const aborted=stages.get("boarding-aborted"),observed=stages.get("observed");
  if(aborted && (aborted.stage!=="boarding-aborted" || aborted.arkTxid!==id || observed || final) ||
    observed && (observed.stage!=="observed" || observed.arkTxid!==id || !final))
    throw new Error("Financial boarding terminal evidence differs.");
  return final?.stage==="boarding-finalize" ? final.exits.map(exit=>{
    const [txid,vout]=exit.outpoint.split(":");return {txid,vout:Number(vout)};
  }):[];
}

export function validateWithdrawalCommitment(initial:Extract<BoardingRecord,{stage:"boarding"}>,commitment:Transaction){
  const proof=psbt(initial.request.intent.proof),indices=initial.request.intent.message.onchain_output_indexes;
  if(!initial.request.withdrawal||indices.length!==1)throw new Error("Financial withdrawal needs its exact native output.");
  const native=proof.getOutput(indices[0]);
  if(!native.script||!native.amount||!Array.from({length:commitment.outputsLength},(_,i)=>commitment.getOutput(i))
    .some(output=>output.amount===native.amount&&output.script&&hex(output.script)===hex(native.script!)))
    throw new Error("Financial withdrawal commitment changes its exact Bitcoin recipient or amount.");
}

export async function observeWithdrawalBitcoin(initial:Extract<BoardingRecord,{stage:"boarding"}>,final:Extract<BoardingRecord,{stage:"boarding-finalize"}>,
  bitcoin:Pick<OnchainProvider,"getRawTransaction"|"getTxStatus">,observed?:(id:string,status:{txid:string;confirmed:boolean;checkedAt:number})=>void){
  const commitment=psbt(final.request.commitmentTx!).id,checkedAt=Date.now();
  let result:Awaited<ReturnType<typeof bitcoin.getTxStatus>>,raw:Uint8Array;
  try{[raw,result]=await Promise.all([bitcoin.getRawTransaction(commitment),bitcoin.getTxStatus(commitment)]);}catch{return false;}
  const transaction=Transaction.fromRaw(raw);
  if(transaction.id!==commitment)throw new Error("Financial withdrawal Bitcoin observation differs.");
  validateWithdrawalCommitment(initial,transaction);
  observed?.(psbt(initial.request.intent.proof).id,{txid:commitment,confirmed:result.confirmed,checkedAt});
  return true;
}

export const observeBoarding = (indexer:Pick<IndexerProvider,"getVtxos">,bitcoin?:Pick<OnchainProvider,"getRawTransaction"|"getTxStatus">,
  observed?:(id:string,status:{txid:string;confirmed:boolean;checkedAt:number})=>void):BoardingObserver => async (initial,final)=>{
  const commitment=psbt(final.request.signedCommitmentTx??final.request.commitmentTx??"").id;
  const expected=final.exits.map(exit=>{const [txid,vout]=exit.outpoint.split(":");return {...exit,txid,vout:Number(vout)};});
  const {vtxos,page}=expected.length?await indexer.getVtxos({outpoints:expected.map(({txid,vout})=>({txid,vout}))}):{vtxos:[],page:undefined};
  if(page && page.current<page.total || vtxos.length>expected.length) throw new Error("Financial boarding observation exceeds its exact outputs.");
  const seen=new Set<string>();
  for(const coin of vtxos) {
    const point=`${coin.txid}:${coin.vout}`,exit=expected.find(exit=>exit.outpoint===point);
    if(!exit || seen.has(point) || coin.script!==exit.script || coin.value!==exit.value ||
      !coin.commitmentTxIds?.includes(commitment)) throw new Error("Financial boarding observation differs from the saved outputs.");
    seen.add(point);
  }
  if(seen.size!==expected.length)return false;
  if(initial.request.withdrawal||initial.request.sweptRecovery){
    if(initial.request.withdrawal&&!bitcoin)throw new Error("Financial withdrawal needs its bounded Bitcoin observer.");
    const proof=psbt(initial.request.intent.proof),inputs=Array.from({length:proof.inputsLength-1},(_,i)=>proof.getInput(i+1));
    const [native,retired]=await Promise.all([initial.request.withdrawal?observeWithdrawalBitcoin(initial,final,bitcoin!,observed):true,indexer.getVtxos({outpoints:inputs.map(input=>({txid:hex(input.txid!),vout:input.index!}))})]);
    if(retired.page&&retired.page.current<retired.page.total||retired.vtxos.length>inputs.length)throw new Error("Financial withdrawal input observation exceeds its scope.");
    const seen=new Set<string>();let settled=0;
    for(const coin of retired.vtxos){
      const input=inputs.find(input=>hex(input.txid!)===coin.txid&&input.index===coin.vout),point=`${coin.txid}:${coin.vout}`;
      if(!input||seen.has(point)||coin.script!==hex(input.witnessUtxo!.script)||BigInt(coin.value)!==input.witnessUtxo!.amount)
        throw new Error("Financial withdrawal input observation differs.");
      seen.add(point);if(coin.settledBy===commitment)settled++;
    }
    return native&&settled===inputs.length;
  }
  return true;
};
