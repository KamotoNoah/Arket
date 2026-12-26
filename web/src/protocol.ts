import {bytesToHex} from "@noble/hashes/utils.js";
import type { components } from "./api.gen";
export type Trade = components["schemas"]["Trade"];
export type Receipt = components["schemas"]["Receipt"];
export type Snapshot = components["schemas"]["Snapshot"];
export type Session = components["schemas"]["Session"];
export type Change = components["schemas"]["Change"];
import { NETWORK, COORDINATOR } from "./deployment";
export { NETWORK, COORDINATOR };
export const POLICY = "arket-market-v5";
const encode = (items: string[]) =>
  new TextEncoder().encode(JSON.stringify(items));
export const sessionActorBytes = (
  nonce: string,
  session: string,
  actor: string,
) =>
  encode([
    "arket.session-actor.v1",
    NETWORK,
    COORDINATOR,
    nonce,
    session,
    actor,
  ]);
export const hex = (bytes: ArrayBuffer | Uint8Array) =>
  bytesToHex(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
export {hexToBytes as unhex} from "@noble/hashes/utils.js";
export const toBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
};
export const fromBase64 = (value: string) => {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};
export const sats = (value: string) => BigInt(value).toLocaleString("en-US");

// Local, trader-facing checks only. This carries no provider text and does
// not grant retry authority or mark a wallet read as blocked.
export class TradeValidationError extends Error {}

export class PaymentAmountError extends Error {}
// Shared by review and dispatch; neither a click nor URI parsing can bypass it.
export function paymentAmount(amount:string){
  if(!/^[1-9][0-9]{0,15}$/.test(amount)||BigInt(amount)<330n||BigInt(amount)>2_100_000_000_000_000n)
    throw new PaymentAmountError("Enter a whole number of at least 330 sats.");
  return Number(amount);
}
