import {Intent, verifyTapscriptSignatures, type Identity, type Transaction} from "@arkade-os/sdk";
import {fromBase64, hex, toBase64} from "../protocol";

// Only the two escrow coins identify the queued renewal. Never grant access to
// other requests by including an optional wallet fee input in these proofs.
export type RenewalQueue = {expiresAt:number; inspect:string; cancel:string};

function queueProof(registration:Transaction,type:"get-intent"|"delete",expiresAt:number){
  const inputs=[1,2].map(i=>{
    const {txid,index,sequence,witnessUtxo,tapLeafScript,unknown}=registration.getInput(i);
    return {txid,index,sequence,witnessUtxo,tapLeafScript,unknown};
  });
  return Intent.create(JSON.stringify({type,expire_at:expiresAt}),inputs);
}

export async function signRenewalQueue(registration:Transaction,signer:Identity,escrowExpiresAt?:number):Promise<RenewalQueue>{
  const now=Math.floor(Date.now()/1000);
  // The fast pairing path can sign before the indexer reports an expiry.
  // Bound that case too, without another provider round trip.
  const expiresAt=escrowExpiresAt?Math.max(now,escrowExpiresAt)+48*3600:now+45*86400;
  async function sign(type:"get-intent"|"delete"){
    const proof=await signer.sign(queueProof(registration,type,expiresAt));
    const signatures=new Uint8Array(3*64);
    for(let i=0;i<3;i++){
      const sigs=proof.getInput(i).tapScriptSig;
      if(sigs?.length!==1||sigs[0][1].length!==65||sigs[0][1][64]!==1)
        throw new Error("Financial renewal needs an exact queue signature.");
      signatures.set(sigs[0][1].subarray(0,64),64*i);
    }
    return toBase64(signatures);
  }
  const [inspect,cancel]=await Promise.all([sign("get-intent"),sign("delete")]);
  return {expiresAt,inspect,cancel};
}

// Reconstruct fixed, zero-value proofs. No additional PSBTs or arbitrary
// provider messages are stored in a trade or its recovery history.
export function verifyRenewalQueue(registration:Transaction,actorKey:string,queue?:RenewalQueue){
  if(!queue||!Number.isSafeInteger(queue.expiresAt)||queue.expiresAt<=0)
    throw new Error("Financial renewal needs a bounded queue authorization.");
  for(const type of ["get-intent","delete"] as const){
    const encoded=type==="get-intent"?queue.inspect:queue.cancel;
    if(typeof encoded!=="string"||!/^[a-zA-Z0-9+/]{256}$/.test(encoded))
      throw new Error("Financial renewal queue authorization is incomplete.");
    const sigs=fromBase64(encoded),proof=queueProof(registration,type,queue.expiresAt);
    for(let i=0;i<3;i++){
      const key=registration.getInput(i).tapScriptSig?.find(([k])=>hex(k.pubKey)===actorKey)?.[0];
      if(!key)throw new Error("Financial renewal queue signer differs.");
      const signature=new Uint8Array(65);
      signature.set(sigs.subarray(i*64,(i+1)*64));
      signature[64]=1;
      proof.updateInput(i,{tapScriptSig:[[key,signature]]});
    }
    for(let i=0;i<3;i++)verifyTapscriptSignatures(proof,i,[actorKey],[],[1]);
  }
}
