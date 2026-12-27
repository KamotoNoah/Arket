import assert from "node:assert/strict";
import {test} from "node:test";
import {ed25519} from "@noble/curves/ed25519.js";
import {schnorr} from "@noble/curves/secp256k1.js";
import {sha256} from "@noble/hashes/sha2.js";
import {hex} from "../protocol";
import {verifyActorMessage,verifyAuthorityMessage} from "./signatures";

for(const actor of [true,false])test(`repeated ${actor?"actor":"authority"} checks bind the scheme, signer, signature and exact message`,()=>{
  const key=new Uint8Array(32).fill(1);
  const message=Uint8Array.of(1,2,3);
  const signer=hex((actor?ed25519:schnorr).getPublicKey(key));
  const signature=hex(actor?ed25519.sign(message,key):schnorr.sign(sha256(message),key));
  const check=actor?verifyActorMessage:verifyAuthorityMessage;
  assert.ok(check(signer,signature,message));
  assert.ok(check(signer,signature,message.slice()));
  assert.ok(!check("00".repeat(32),signature,message));
  assert.ok(!check(signer,"00".repeat(64),message));
  if(actor)assert.ok(!verifyAuthorityMessage(signer,signature,message));
  else assert.ok(!verifyActorMessage(signer,signature,sha256(message)));
  message[0]++;
  assert.ok(!check(signer,signature,message));
  message[0]--;
  assert.ok(check(signer,signature,message));
});
