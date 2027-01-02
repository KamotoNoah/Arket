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

export type SubmissionSigners=string|{operator:string;maker:string[];makerInputs:number};

export function verifySubmissionResponse(parsed:ReturnType<typeof parseSubmit>,response:PendingTx,operator:SubmissionSigners,
  arkSigners?:(tx:Transaction,index:number)=>string[]){
  const pairs=validateSubmissionResponse(parsed,response),signed=financialPSBT(response.finalArkTx);
  // A transaction ID does not bind PSBT prevouts or signing leaves. A
  // checkpoint signed up front already identifies the approved spend path.
  function check(local:Transaction,server:Transaction,i:number,maker:boolean,signers?:string[]){
    const input=local.getInput(i),expected=input.witnessUtxo,received=server.getInput(i).witnessUtxo;
    if(!expected||!received||received.amount!==expected.amount||hex(received.script)!==hex(expected.script))
      throw new TradeValidationError("The Ark response differs from the approved input.");
    const leaf=input.tapScriptSig?.[0]?.[0];
    let required:string[];
    if(typeof operator==="string")required=signers?[operator,...signers]:[operator];
    else{
      const remote=server.getInput(i);
      if(!maker&&!leaf||remote.tapScriptSig?.length!==2||input.tapLeafScript?.length!==1||
        remote.tapLeafScript?.length!==1||hex(input.tapLeafScript[0][1])!==hex(remote.tapLeafScript[0][1]))
        throw new TradeValidationError("The joint funding response differs from the selected signing path.");
      required=maker?operator.maker:[operator.operator,hex(leaf!.pubKey)];
    }
    verifyTapscriptSignatures(server,i,required,[],undefined,leaf?.leafHash);
  }
  // The SDK verifies every signature in one pass. Only the final Ark inputs
  // need the participant shares here. Operator checkpoints are still partial.
  const makers=typeof operator==="string"?0:operator.makerInputs;
  for(let i=0;i<signed.inputsLength;i++)check(parsed.tx,signed,i,i<makers,arkSigners?.(signed,i));
  const delegated=parsed.inputs.slice(0,makers).map(input=>input.checkpoint);
  for(const {local,server} of pairs)check(local,server,0,delegated.includes(local));
  return {signed,pairs};
}
