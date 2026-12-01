import assert from "node:assert/strict";
import {test} from "node:test";
import {canStartWalletLightning,lightningProvider} from "./lightning-provider";

test("new Lightning operations select a configured provider or the Satora default",()=>{
  assert.equal(lightningProvider(undefined),"satora");
  assert.equal(lightningProvider("registry"),"registry");
  assert.equal(lightningProvider("satora"),"satora");
  for(const invalid of ["","REGISTRY","other"])assert.throws(()=>lightningProvider(invalid),/must be registry or satora/);
});

test("wallet Lightning requires a supported network for either provider",()=>{
  assert.equal(canStartWalletLightning(false),false);
  assert.equal(canStartWalletLightning(undefined),false);
  assert.equal(canStartWalletLightning(true),true);
});
