import { RSABSSA } from "@cloudflare/blindrsa-ts";
import { hex, unhex } from "../protocol";

// The rolling standing pass. A pass is one blind RSA signature (RFC 9474,
// SHA384-PSS-Randomized) over the client's prepared message: a random prefix
// the suite adds plus a fresh serial. The count is proven by WHICH issuer
// key signed, never by message content the issuer could read. A pass is
// redeemed once when joining a trade; each terminal trade yields exactly one
// replacement with the outcome-determined count.
const suite = RSABSSA.SHA384.PSS.Randomized();

export type StandingPass = { count: number; serial: string; signature: string };
export type StandingKeys = Array<Record<string, unknown>>;
type StandingTier = "New" | "Established" | "Veteran";

export const veteranThreshold = 10;
export function standingTier(count: number): StandingTier {
  if (count >= veteranThreshold) return "Veteran";
  if (count >= 3) return "Established";
  return "New";
}

async function issuerKey(keys: StandingKeys, count: number): Promise<CryptoKey> {
  if (!keys || count < 1 || count > keys.length) throw new Error("Standing issuer keys are unavailable for this count.");
  return crypto.subtle.importKey("jwk", keys[count - 1], { name: "RSA-PSS", hash: "SHA-384" }, true, ["verify"]);
}

// The client state that must survive between the blind request and the
// grant: the prepared message and the blinding inverse. Losing it loses the
// grant; the coordinator's idempotent issuance record stays spent.
export type StandingBlind = { count: number; blinded: string; inv: string; serial: string };

// Prepare and blind a fresh pass request for the given count. The issuer
// sees only the blinded form; the prepared message (prefix + serial) is
// kept and presented together with the signature at redemption.
export async function blindStanding(keys: StandingKeys, count: number): Promise<StandingBlind> {
  const key = await issuerKey(keys, count);
  const serial = crypto.getRandomValues(new Uint8Array(32));
  const prepared = suite.prepare(serial);
  const { blindedMsg, inv } = await suite.blind(key, prepared);
  return { count, blinded: hex(blindedMsg), inv: hex(inv), serial: hex(prepared) };
}

// Finalize a blind-signature grant into a verifiable pass. The signature is
// checked against the issuer key and the full prepared message before it is
// kept; a mismatched grant is discarded, not stored.
export async function finalizeStanding(
  keys: StandingKeys,
  count: number,
  blind: StandingBlind,
  blindSignature: string,
): Promise<StandingPass> {
  const key = await issuerKey(keys, count);
  const signature = await suite.finalize(key, unhex(blind.serial), unhex(blindSignature), unhex(blind.inv));
  const valid = await suite.verify(key, signature, unhex(blind.serial));
  if (!valid) throw new Error("The issued standing pass does not verify.");
  return { count, serial: blind.serial, signature: hex(signature) };
}

// Verify a stored pass locally before presenting it.
export async function verifyStanding(keys: StandingKeys, pass: StandingPass): Promise<boolean> {
  const key = await issuerKey(keys, pass.count);
  return suite.verify(key, unhex(pass.signature), unhex(pass.serial));
}
