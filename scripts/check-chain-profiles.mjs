import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

const source = readFileSync("web/src/deployment.ts", "utf8");
for (const network of ["mainnet", "mutinynet"]) {
  const release = { network };
  const standalone = source.replace('import {releaseIdentity} from "./release";', 'const releaseIdentity = ' + JSON.stringify(release) + ';');
  const js = ts.transpile(standalone, { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 });
  const { CHAIN } = await import("data:text/javascript," + encodeURIComponent(js));
  const go = readFileSync('server/internal/deployment/' + network + '.go', 'utf8');
  for (const [key, field] of Object.entries({SDKNetwork:"sdk", ArkHRP:"hrp", ArkURL:"arkURL", BitcoinURL:"bitcoinURL", Signer:"signer", ExitDelay:"exitDelay", BoardingDelay:"boardingDelay", Checkpoint:"checkpoint", ForfeitAddress:"forfeitAddress", ForfeitScript:"forfeitScript"})) {
    const literal = go.match(new RegExp('^\\s*' + key + '\\s*=\\s*(.+)$', 'm'))?.[1];
    assert.ok(literal, key);
    const value = JSON.parse(literal);
    assert.equal(CHAIN[field], value || undefined, network + ' ' + key);
  }
}
