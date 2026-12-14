import {
  Transaction,
  assertSubmittedArkTxid,
  matchServerCheckpoints,
  verifyTapscriptSignatures,
  type ArkProvider,
} from "@arkade-os/sdk";
import {fromBase64,hex} from "../protocol";

export type Submit = { signedArkTx: string; checkpointTxs: string[] };
export type PendingTx = Awaited<ReturnType<ArkProvider["submitTx"]>>;
// Keep in sync with Ark's coordinator transport and observation bounds.
export const MAX_ARK_PSBT_CHARS = 128_000;
export const MAX_ARK_INPUTS = 100;

// Pure bounded decoding shared by command verification and the financial owner.
// Importing signed display terms must not import recovery storage or journals.
export function financialPSBT(value:string){
  if(typeof value!=="string"||value.length>MAX_ARK_PSBT_CHARS||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    throw new Error("Invalid financial transaction encoding.");
  return Transaction.fromPSBT(fromBase64(value));
}

export const psbtString=(tx:Transaction)=>btoa(String.fromCharCode(...tx.toPSBT()));

// A fully signed checkpoint lets Ark accept at submit without a finalize call.
// Retain participant shares in the encrypted submit record, never that request.
export function withholdCheckpoints(request:Submit):Submit {
  return {...request,checkpointTxs:request.checkpointTxs.map(encoded=>{
    const tx=financialPSBT(encoded);
    tx.updateInput(0,{tapScriptSig:undefined,tapKeySig:undefined,finalScriptWitness:undefined,finalScriptSig:undefined},true);
    return psbtString(tx);
  })};
}

function parseSubmit(request: Submit) {
  if (
    !Array.isArray(request?.checkpointTxs) ||
    !request.checkpointTxs.length ||
    request.checkpointTxs.length > MAX_ARK_INPUTS
  )
    throw new Error("Invalid financial checkpoint set.");
  const tx = financialPSBT(request.signedArkTx);
  if (!tx.inputsLength || !tx.outputsLength)
    throw new Error("Invalid financial transaction.");
  const checkpoints=new Map<string,{tx:Transaction;index:number}>();
  for(const [index,encoded] of request.checkpointTxs.entries()){
    const checkpoint=financialPSBT(encoded),id=checkpoint.id;
    if(checkpoints.has(id))throw new Error("Duplicate financial checkpoints.");
    checkpoints.set(id,{tx:checkpoint,index});
  }
  return {tx,checkpoints};
}

export function submitID(request: Submit) {
  return parseSubmit(request).tx.id;
}

// Ark inputs spend checkpoint outputs, not the original coins. Follow each
// exact checkpoint once and bind its output to the signed Ark input. Coverage
// and pending proofs must use these original outpoints/witness UTXOs.
export function selectedInputs(request: Submit,ordered=false) {
  const {tx,checkpoints}=parseSubmit(request);
  if (tx.inputsLength!==checkpoints.size) throw new Error("Financial inputs do not match their checkpoints.");
  const seen=new Set<string>();
  return Array.from({length:tx.inputsLength},(_,i)=>{
    const arkInput=tx.getInput(i);
    const entry=checkpoints.get(hex(arkInput.txid!)),cp=entry?.tx;
    if (!cp || ordered&&entry.index!==i || cp.inputsLength!==1 || arkInput.index!==0)
      throw new Error("Financial inputs do not match their checkpoints.");
    const input=cp.getInput(0),output=cp.getOutput(0);
    if (!input.txid || input.index===undefined || !input.witnessUtxo?.script ||
      !arkInput.witnessUtxo || hex(arkInput.witnessUtxo.script)!==hex(output.script!) ||
      arkInput.witnessUtxo.amount!==output.amount || output.amount!==input.witnessUtxo.amount)
      throw new Error("Financial checkpoint binding differs.");
    const point=`${hex(input.txid)}:${input.index}`;
    if (seen.has(point)) throw new Error("Duplicate financial input.");
    seen.add(point);
    return {txid:hex(input.txid),vout:input.index,script:hex(input.witnessUtxo.script),
      value:input.witnessUtxo.amount,input,checkpoint:cp};
  });
}

export function validateSubmissionResponse(request: Submit, response: PendingTx) {
  assertSubmittedArkTxid(response, financialPSBT(request.signedArkTx), "financial recovery");
  return matchServerCheckpoints(response.signedCheckpointTxs, request.checkpointTxs.map(financialPSBT), "financial recovery");
}

export function verifySubmissionResponse(request: Submit, response: PendingTx, operator: string) {
  const pairs=validateSubmissionResponse(request,response),signed=financialPSBT(response.finalArkTx);
  for(let i=0;i<signed.inputsLength;i++) verifyTapscriptSignatures(signed,i,[operator]);
  for(const {server} of pairs) verifyTapscriptSignatures(server,0,[operator]);
  return pairs;
}
