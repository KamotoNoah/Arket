import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { sessionActorBytes, fiat, hex, unhex } from "../protocol";
import {tradeCommandBytes} from "./model";
test("wire hex decodes whole bytes and rejects partial or malformed pairs", () => {
  assert.equal(hex(unhex("00ffA1")), "00ffa1");
  for (const value of ["0", "123", "fZ", " 0", "-1", "xx"]) assert.throws(() => unhex(value));
});
const vector = JSON.parse(
  readFileSync(new URL("../../../api/vectors.json", import.meta.url), "utf8"),
);
test("shared command bytes, digest and Ed25519 signature", () => {
  const bytes = tradeCommandBytes(vector.command);
  assert.equal(new TextDecoder().decode(bytes), vector.utf8);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), vector.sha256);
  const textBytes = tradeCommandBytes({...vector.command,payload:vector.command_text.payload});
  assert.equal(createHash("sha256").update(textBytes).digest("hex"),vector.command_text.sha256);
  const key = createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(vector.command.actor, "hex"),
    ]),
    format: "der",
    type: "spki",
  });
  assert.ok(verify(null, bytes, key, Buffer.from(vector.signature, "hex")));
  assert.equal(
    verify(
      null,
      tradeCommandBytes({ ...vector.command, payload: `{ "changed": true }` }),
      key,
      Buffer.from(vector.signature, "hex"),
    ),
    false,
  );
});
test("fiat remains exact above Number.MAX_SAFE_INTEGER", () =>
  assert.equal(fiat("900719925474099301"), "$9,007,199,254,740,993.01"));
test("trade-persona grants bind the nonce and ephemeral session in shared canonical bytes", () => {
  const v = vector.session_actor;
  const bytes = sessionActorBytes(v.nonce, v.session, v.actor);
  assert.equal(new TextDecoder().decode(bytes), v.utf8);
  const key = createPublicKey({
    key: Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(v.actor, "hex"),
    ]),
    format: "der",
    type: "spki",
  });
  assert.ok(verify(null, bytes, key, Buffer.from(v.signature, "hex")));
  assert.ok(
    !verify(
      null,
      sessionActorBytes(v.nonce, "f".repeat(64), v.actor),
      key,
      Buffer.from(v.signature, "hex"),
    ),
  );
});
