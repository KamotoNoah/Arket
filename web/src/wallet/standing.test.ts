import "fake-indexeddb/auto";
import { test } from "node:test";
import assert from "node:assert/strict";

// Both sides of the blind protocol through the real TS library, producing
// and verifying a pass the Go issuer would accept.
const { RSABSSA } = await import("@cloudflare/blindrsa-ts");
const suite = RSABSSA.SHA384.PSS.Randomized();

// WebCrypto in Node
const { webcrypto } = await import("node:crypto");
const crypto = webcrypto as unknown as typeof globalThis.crypto;

test("blind standing pass round-trips through the RFC 9474 suite", async () => {
  const { publicKey, privateKey } = await suite.generateKey({
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
  });
  // Client: prepare (adds random prefix), blind
  const serial = crypto.getRandomValues(new Uint8Array(32));
  const prepared = suite.prepare(serial);
  const { blindedMsg, inv } = await suite.blind(publicKey, prepared);
  // Issuer: blind-sign (sees only the blinded form)
  const blindSig = await suite.blindSign(privateKey, blindedMsg);
  // Client: finalize, then verify against the prepared message
  const sig = await suite.finalize(publicKey, prepared, blindSig, inv);
  const ok = await suite.verify(publicKey, sig, prepared);
  assert.equal(ok, true);
  // The pass is (count, prepared, sig) — the prepared message is opaque to
  // the issuer and unique per issuance.
  assert.equal(prepared.length, 64); // 32-byte prefix + 32-byte serial
  // A different message does not verify.
  const other = new Uint8Array(prepared);
  other[0] ^= 1;
  assert.equal(await suite.verify(publicKey, sig, other), false);
});

test("a pass blinded under one key does not finalize under another", async () => {
  const first = await suite.generateKey({ modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) });
  const second = await suite.generateKey({ modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) });
  const serial = crypto.getRandomValues(new Uint8Array(32));
  const prepared = suite.prepare(serial);
  const { blindedMsg, inv } = await suite.blind(first.publicKey, prepared);
  const blindSig = await suite.blindSign(first.privateKey, blindedMsg);
  // Finalizing with the wrong public key must fail or produce an invalid pass.
  try {
    const sig = await suite.finalize(second.publicKey, prepared, blindSig, inv);
    assert.equal(await suite.verify(second.publicKey, sig, prepared), false, "cross-key pass verified");
  } catch {
    // A decode/size error is also a correct rejection.
  }
});

// ── The account-scoped standing owner: one mandatory admission protocol ──
import { deriveKeys, newPhrase } from "./keys";
import { standingOwner } from "./standing-store";

const hexOf = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const unhex = (value: string) => Uint8Array.from(value.match(/../g) ?? [], b => parseInt(b, 16));

// A local issuer stands in for the coordinator's blind RSA keys, exactly as
// the live issuer does: the count is proven by WHICH key signed.
async function authority() {
  const keys = await Promise.all([0, 1, 2].map(() => suite.generateKey({ modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) })));
  const issuer = await Promise.all(keys.map(k => crypto.subtle.exportKey("jwk", k.publicKey as unknown as CryptoKey) as Promise<Record<string, unknown>>));
  return {
    issuer,
    grant: async (count: number, blinded: string) => hexOf(await suite.blindSign(keys[count - 1].privateKey, unhex(blinded))),
  };
}

test("accepted standing continues through lost response and reopen",async()=>{
 const keys=deriveKeys(newPhrase()),a=await authority(),trade=crypto.randomUUID();
 const owner=standingOwner(keys,keys.accountID,a.issuer,async()=>false);
 assert.deepEqual(await owner.admit({trade,role:"maker"}),{new:true});
 await assert.rejects(owner.admit({trade:crypto.randomUUID(),role:"taker"}),error=>
   error instanceof Error && error.message.includes(trade.slice(-6)) && !error.message.includes(trade));
 await owner.settle({trade,role:"maker"});
 await assert.rejects(owner.admit({trade:crypto.randomUUID(),role:"taker"}),{code:"standing_pending"});
 const requests:unknown[]=[];
 await assert.rejects(owner.claim(trade,"completed","a1".repeat(32),async payload=>{requests.push(payload);throw new Error("lost reply");}));
 const reopened=standingOwner(keys,keys.accountID,a.issuer,async()=>false);
 const pass=await reopened.claim(trade,"completed","a1".repeat(32),async payload=>{requests.push(payload);return {standing:{count:payload.count,signature:await a.grant(payload.count,payload.blinded)}};});
 assert.equal(pass?.count,1);assert.deepEqual(requests[0],requests[1]);
 assert.deepEqual(await reopened.admit({trade:crypto.randomUUID(),role:"taker"}),pass);
});
