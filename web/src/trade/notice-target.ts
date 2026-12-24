import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex,randomBytes} from "@noble/hashes/utils.js";

// Native alerts and Telegram buttons carry a freshly salted tag. Resolve
// it only against the unlocked wallet’s own rows, never a public listing.
export function noticeTag(id:string,salt=bytesToHex(randomBytes(16))){
  return salt+bytesToHex(sha256(new TextEncoder().encode(salt+id)).subarray(0,16));
}
export function noticeTarget(tag:string,ownedIDs:Iterable<string>){
  if(!/^[0-9a-f]{64}$/.test(tag))return;
  const salt=tag.slice(0,32);
  for(const id of ownedIDs)if(noticeTag(id,salt)===tag)return id;
}
