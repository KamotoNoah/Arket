// The Go parity test consumes these same compiler outputs, independent of both generators.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";
import { arkade, timelockToSequence } from "@arkade-os/sdk";

import { hex, unhex } from "../src/protocol";
import { escrowScript, makerBondScript } from "../src/wallet/contracts";

async function program(entry: string) {
  const source = readFileSync(new URL("../../contracts/" + entry, import.meta.url), "utf8");
  const { artifact, diagnostics } = await compile({entry, files: {[entry]:source}});
  assert.deepEqual(diagnostics, []);
  assert(arkade.isCompilerArtifact(artifact));
  return arkade.programFromArtifact(artifact, {singleOperatorKey: true});
}

export async function contractVectors() {
  const { contract } = JSON.parse(readFileSync(new URL("../../api/vectors.json", import.meta.url), "utf8"));
  const [buyer, seller, arbiter, operatorKey] = (contract.keys as string[]).map(unhex);
  const escrow = await program("Escrow.ark"), offer = await program("Offer.ark");
  const cases = [];
  for (const seconds of [2048, 605184, 86016]) {
    const delay = {type:"seconds", value:BigInt(seconds)} as const;
    const params = {arbiter, operatorKey, OPERATOR_EXIT_DELAY:BigInt(timelockToSequence(delay))};
    const paired = new arkade.ArkadeProgramScript(escrow, {...params, buyer, seller}, {operatorKey});
    const wallet = escrowScript(buyer, seller, arbiter, operatorKey, delay);
    assert.deepEqual(wallet.scripts, paired.scripts);
    assert.deepEqual(wallet.pkScript, paired.pkScript);
    if (seconds === 86016) {
      assert.deepEqual(paired.scripts.map(hex), contract.leaves);
      assert.equal(hex(paired.pkScript), contract.pk_script);
    }
    cases.push({seconds, paired:true, leaves:paired.scripts.map(hex), output:hex(paired.pkScript)});
    for (const penaltyAt of [contract.penalty_at, 0xffffffff]) {
      const published = new arkade.ArkadeProgramScript(
        offer,
        {...params, maker:buyer, penaltyAt:BigInt(penaltyAt)},
        {operatorKey},
      );
      const deposit = makerBondScript(buyer, arbiter, operatorKey, delay, penaltyAt);
      assert.deepEqual(deposit.scripts, published.scripts);
      assert.deepEqual(deposit.pkScript, published.pkScript);
      if (seconds === 86016 && penaltyAt === contract.penalty_at) assert.equal(hex(published.pkScript), contract.maker_bond_pk_script);
      cases.push({seconds, penaltyAt, leaves:published.scripts.map(hex), output:hex(published.pkScript)});
    }
  }
  return {keys:contract.keys, cases};
}
