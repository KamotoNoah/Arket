import {ed25519} from "@noble/curves/ed25519.js";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {unhex} from "../protocol";

function validEncoding(key:string,signature:string){
  return typeof key==="string" && /^[0-9a-f]{64}$/.test(key) &&
    typeof signature==="string" && /^[0-9a-f]{128}$/.test(signature);
}

// Account and trade personas sign the original bytes.
export function verifyActorMessage(actor:string,signature:string,message:Uint8Array){
  return validEncoding(actor,signature) && ed25519.verify(unhex(signature),message,unhex(actor));
}

// The authority signs the hash of each domain's canonical message.
export function verifyAuthorityMessage(authority:string,signature:string,message:Uint8Array){
  return validEncoding(authority,signature) && schnorr.verify(unhex(signature),sha256(message),unhex(authority));
}
