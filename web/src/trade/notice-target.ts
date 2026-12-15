import {sha256} from "@noble/hashes/sha2.js";
import {bytesToHex,randomBytes} from "@noble/hashes/utils.js";
import type {Trade} from "../protocol";

// A fresh salt keeps two alerts for the same trade unlinkable. Android only
// gets this disposable tag. Resolve it against the unlocked wallet's own rows.
export function noticeTag(id:string,salt=bytesToHex(randomBytes(16))){
  return salt+bytesToHex(sha256(new TextEncoder().encode(salt+id)).subarray(0,16));
}
export function noticeTarget(tag:string,trades:readonly Pick<Trade,"id">[]){
  if(!/^[0-9a-f]{64}$/.test(tag))return;
  const salt=tag.slice(0,32);
  return trades.find(row=>noticeTag(row.id,salt)===tag)?.id;
}
