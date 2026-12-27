import {ed25519} from "@noble/curves/ed25519.js";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {hex,unhex} from "../protocol";

function validEncoding(key:string,signature:string){
  return typeof key==="string" && /^[0-9a-f]{64}$/.test(key) &&
    typeof signature==="string" && /^[0-9a-f]{128}$/.test(signature);
}

// One trade reuses its signed terms across revisions, recovery and chat.
// Remember only successful signature checks, never the surrounding decision
// about identity, freshness, spendability or terms. Fixed-width key and
// signature plus a scheme tag bind the digest to exactly the bytes verified.
const verified=new Set<string>();
function check(scheme:"actor"|"authority",key:string,signature:string,message:Uint8Array){
  if(!validEncoding(key,signature))return false;
  const signer=unhex(key),sig=unhex(signature);
  const bytes=scheme==="actor"?message:sha256(message);
  const proof=scheme+hex(sha256.create().update(signer).update(sig).update(bytes).digest());
  if(verified.has(proof))return true;
  if(!(scheme==="actor"?ed25519.verify(sig,bytes,signer):schnorr.verify(sig,bytes,signer)))return false;
  if(verified.size===64)verified.delete(verified.values().next().value!);
  verified.add(proof);
  return true;
}

// Account and trade personas sign the original bytes.
export function verifyActorMessage(actor:string,signature:string,message:Uint8Array){
  return check("actor",actor,signature,message);
}

// The authority signs the hash of each domain's canonical message.
export function verifyAuthorityMessage(authority:string,signature:string,message:Uint8Array){
  return check("authority",authority,signature,message);
}
