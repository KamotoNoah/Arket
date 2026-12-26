import {
  Transaction,
  assertSubmittedArkTxid,
  matchServerCheckpoints,
  verifyTapscriptSignatures,
  type OperatorProvider,
} from "@arkade-os/sdk";
import {TradeValidationError,fromBase64,hex,toBase64,unhex} from "../protocol";

export type Submit = { signedArkTx: string; checkpointTxs: string[] };
export type PendingTx = Awaited<ReturnType<OperatorProvider["submitTx"]>>;
// Keep in sync with Ark's coordinator transport and observation bounds.
export const MAX_ARK_PSBT_CHARS = 128_000;
export const MAX_ARK_INPUTS = 100;

// SDK maintenance proofs and public tree ancestors have their own limits.
export const readPSBT=(value:string)=>Transaction.fromPSBT(fromBase64(value));

// Pure bounded decoding shared by command verification and the financial owner.
// Importing signed display terms must not import recovery storage or journals.
export function financialPSBT(value:string){
  if(typeof value!=="string"||value.length>MAX_ARK_PSBT_CHARS||!/^[A-Za-z0-9+/]+={0,2}$/.test(value))
    throw new TradeValidationError("Invalid financial transaction encoding.");
  return readPSBT(value);
}

// Saved transaction bytes are compared verbatim across signing, journal and exit.
export function rawTx(value:string){
  if(!/^[0-9a-f]+$/.test(value))throw new TradeValidationError("Invalid recovery transaction encoding.");
  return Transaction.fromRaw(unhex(value));
}

export const psbtString=(tx:Transaction)=>toBase64(tx.toPSBT());

// A fully signed checkpoint lets Ark accept at submit without a finalize call.
// Retain participant shares in the encrypted submit record, never that request.
export function withholdCheckpoints({signedArkTx,checkpointTxs}:Submit):Submit {
  // Emit only the two signed wire fields. The pending proof stays in the journal.
  return {signedArkTx,checkpointTxs:checkpointTxs.map(encoded=>{
    const tx=financialPSBT(encoded);
    tx.updateInput(0,{tapScriptSig:undefined,tapKeySig:undefined,finalScriptWitness:undefined,finalScriptSig:undefined},true);
    return psbtString(tx);
  })};
}

export function parseSubmit(request: Submit, ordered=false) {
  if (
    !Array.isArray(request?.checkpointTxs) ||
    !request.checkpointTxs.length ||
    request.checkpointTxs.length > MAX_ARK_INPUTS
  )
    throw new TradeValidationError("Invalid financial checkpoint set.");
  const tx = financialPSBT(request.signedArkTx);
  if (!tx.inputsLength || !tx.outputsLength)
    throw new TradeValidationError("Invalid financial transaction.");
  const checkpoints=new Map<string,{tx:Transaction;index:number}>();
  for(const [index,encoded] of request.checkpointTxs.entries()){
    const checkpoint=financialPSBT(encoded),id=checkpoint.id;
    if(checkpoints.has(id))throw new TradeValidationError("Duplicate financial checkpoints.");
    checkpoints.set(id,{tx:checkpoint,index});
  }
  // Match each Ark input to one checkpoint and its original witness UTXO.
  if (tx.inputsLength!==checkpoints.size) throw new Error("Financial inputs do not match their checkpoints.");
  const seen=new Set<string>();
  const inputs=Array.from({length:tx.inputsLength},(_,i)=>{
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
    if (seen.has(point)) throw new TradeValidationError("Duplicate financial input.");
    seen.add(point);
    return {txid:hex(input.txid),vout:input.index,script:hex(input.witnessUtxo.script),
      value:input.witnessUtxo.amount,input,checkpoint:cp};
  });
  return {tx,inputs};
}

export function matchCheckpoints({inputs}:ReturnType<typeof parseSubmit>,checkpoints:string[]){
  return matchServerCheckpoints(checkpoints,inputs.map(input=>input.checkpoint),"financial recovery");
}

export function validateSubmissionResponse(parsed:ReturnType<typeof parseSubmit>,response:PendingTx){
  assertSubmittedArkTxid(response,parsed.tx,"financial recovery");
  return matchCheckpoints(parsed,response.signedCheckpointTxs);
}

export function verifySubmissionResponse(parsed:ReturnType<typeof parseSubmit>,response:PendingTx,operator:string){
  const pairs=validateSubmissionResponse(parsed,response),signed=financialPSBT(response.finalArkTx);
  for(let i=0;i<signed.inputsLength;i++) verifyTapscriptSignatures(signed,i,[operator]);
  for(const {server} of pairs) verifyTapscriptSignatures(server,0,[operator]);
  return {signed,pairs};
}
