import {
  generateMnemonic,
  mnemonicToSeedSync,
  validateMnemonic,
} from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import { MnemonicIdentity } from "@arkade-os/sdk";
import { DEPLOYMENT, NETWORK, isBitcoinMainnet } from "../deployment";
import { TradeValidationError, hex } from "../protocol";

const encode = (s: string) => new TextEncoder().encode(s);
export const newPhrase = () => generateMnemonic(wordlist, 128);
export function normalizePhrase(value: string): string {
  const phrase = value
    .normalize("NFKD")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .join(" ");
  if (!validateMnemonic(phrase, wordlist))
    throw new Error("Check the recovery phrase and word order.");
  return phrase;
}
// One BIP39 master seed; Bitcoin uses the SDK's standard network-specific BIP86
// path. Labelled HKDF children cannot be confused with wallet signing keys.
// This follows Fleet's domain separation without importing its data or tokens.
export function deriveKeys(value: string) {
  const phrase = normalizePhrase(value);
  const master = mnemonicToSeedSync(phrase);
  const child = (domain: string) =>
    hkdf(
      sha256,
      master,
      encode("arket.keys.v1"),
      encode(`${DEPLOYMENT}:${domain}`),
      32,
    );
  try {
    const recovery = child("recovery:0");
    const coordination = child("coordination:0");
    schnorr.getPublicKey(recovery);
    return {
      bitcoin: MnemonicIdentity.fromMnemonic(phrase, { isMainnet: isBitcoinMainnet(NETWORK) }),
      accountID: hex(child("account:0")),
      lifecycles: child("lifecycles:0"),
      coordination,
      coordinationPublicKey: hex(ed25519.getPublicKey(coordination)),
      recovery,
      recoveryPublicKey: hex(schnorr.getPublicKey(recovery)),
    };
  } finally {
    master.fill(0);
  }
}
export type WalletKeys = ReturnType<typeof deriveKeys>;
export function deviceKey(keys:WalletKeys,scope:string){
  return hkdf(sha256,keys.coordination,encode("arket.device.v1"),encode(scope),32);
}
function lifecycleChild(keys: WalletKeys, tradeID: string, purpose: string) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(tradeID))
    throw new TradeValidationError("Invalid trade identity scope.");
  return hkdf(
    sha256,
    keys.lifecycles,
    encode("arket.lifecycle.v1"),
    encode(`${tradeID}:${purpose}`),
    32,
  );
}
// Funding generations never reuse the Bitcoin contract identity. The caller
// keeps this child in the worker and clears it after SDK signing/derivation.
export function escrowKey(keys: WalletKeys, tradeID: string, generation: string) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(generation))
    throw new TradeValidationError("Invalid funding generation.");
  return lifecycleChild(keys, tradeID, `escrow:${generation}`);
}
export function tradeActor(keys: WalletKeys, tradeID: string) {
  const persona = lifecycleChild(keys, tradeID, "persona");
  try {
    return hex(ed25519.getPublicKey(persona));
  } finally {
    persona.fill(0);
  }
}
export function tradeChatKey(keys: WalletKeys, tradeID: string) {
  return lifecycleChild(keys, tradeID, "chat");
}
export function tradeChatPublicKey(keys: WalletKeys, tradeID: string) {
  const chat = tradeChatKey(keys, tradeID);
  try {
    return hex(schnorr.getPublicKey(chat));
  } finally {
    chat.fill(0);
  }
}
export function tradeKeys(keys: WalletKeys, tradeID: string) {
  const persona = lifecycleChild(keys, tradeID, "persona");
  const chat = tradeChatKey(keys, tradeID);
  return {
    persona,
    chat,
    actor: hex(ed25519.getPublicKey(persona)),
    chatPublicKey: hex(schnorr.getPublicKey(chat)),
  };
}
export function tradeIdentity(keys: WalletKeys, tradeID: string) {
  return { actor: tradeActor(keys, tradeID), chatPublicKey: tradeChatPublicKey(keys, tradeID) };
}
export function signTrade(
  bytes: Uint8Array,
  keys: WalletKeys,
  tradeID: string,
) {
  const persona = lifecycleChild(keys, tradeID, "persona");
  try {
    return hex(ed25519.sign(bytes, persona));
  } finally {
    persona.fill(0);
  }
}
