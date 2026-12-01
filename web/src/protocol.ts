import {currencyInfo} from "./trade/catalog";
import type { components } from "./api.gen";
export type Trade = components["schemas"]["Trade"];
export type Receipt = components["schemas"]["Receipt"];
export type Snapshot = components["schemas"]["Snapshot"];
export type Session = components["schemas"]["Session"];
export type Change = components["schemas"]["Change"];
export const NETWORK = "mutinynet";
export const COORDINATOR = "arket-local-v1";
export const POLICY = "arket-market-v4";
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
  Array.from(new Uint8Array(bytes instanceof Uint8Array ? bytes : bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
export const unhex = (value: string): Uint8Array => {
  const count = value.length >> 1;
  const out = new Uint8Array(count);
  for (let i = 0; i < count; i++)
    out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
};
export const toBase64 = (bytes: Uint8Array): string => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192)
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
};
export const fromBase64 = (value: string): Uint8Array => {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};
export const sats = (value: string) => BigInt(value).toLocaleString("en-US");
export class PaymentAmountError extends Error {}
// Shared by review and dispatch; neither a click nor URI parsing can bypass it.
export function paymentAmount(amount:string){
  if(!/^[1-9][0-9]{0,15}$/.test(amount)||BigInt(amount)<330n||BigInt(amount)>2_100_000_000_000_000n)
    throw new PaymentAmountError("Enter a whole number of at least 330 sats.");
  return Number(amount);
}
// Fiat rendering uses integer minor units; it never converts money through a float.
export const fiat = (minor: string,currency="USD") => {
  const digits=currencyInfo(currency)?.decimals;
  if(digits===undefined)throw new Error("Unsupported currency.");
  const n=BigInt(minor),unit=10n**BigInt(digits);
  const symbol=({USD:"$",EUR:"€",GBP:"£",JPY:"¥",BTC:"₿"} as Record<string,string>)[currency]??"";
  return `${symbol}${(n/unit).toLocaleString("en-US")}${digits?"."+(n%unit).toString().padStart(digits,"0"):""}`;
};
