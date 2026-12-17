// The Go parity test consumes these same compiler outputs, independent of both generators.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { compile } from "@arkade-os/compiler";
import { arkade, timelockToSequence, type VtxoScript } from "@arkade-os/sdk";

import { hex, unhex } from "../src/protocol";
import { escrowContract, type EscrowBinding } from "../src/wallet/contracts";
import {releasePolicy} from "../src/wallet/contracts.gen";

async function artifactFor(entry: string) {
  const source = readFileSync(new URL("../../contracts/" + entry, import.meta.url), "utf8");
  const { artifact, diagnostics } = await compile({entry, files: {[entry]:source}});
  assert.deepEqual(diagnostics, []);
  assert(arkade.isCompilerArtifact(artifact));
  return artifact;
}

export async function contractVectors() {
  const { contract } = JSON.parse(readFileSync(new URL("../../api/vectors.json", import.meta.url), "utf8"));
  const [buyer, seller, arbiter, operatorKey] = (contract.keys as string[]).map(unhex);
  const escrow = arkade.programFromArtifact(await artifactFor("Escrow.ark"), {singleOperatorKey:true});
  const offer = arkade.programFromArtifact(await artifactFor("Offer.ark"), {singleOperatorKey:true});
  const {codeHash} = await artifactFor("Release.ark");
  assert.equal(codeHash, releasePolicy.codeHash);
  const keys = {buyer:hex(buyer), seller:hex(seller), arbiter:hex(arbiter), operator:hex(operatorKey)};
  const cases:object[] = [];
  function check(binding:EscrowBinding, program:VtxoScript, paired:boolean) {
    const wallet=escrowContract(binding);
    assert.deepEqual(wallet.scripts,program.scripts);
    assert.deepEqual(wallet.pkScript,program.pkScript);
    cases.push({seconds:binding.delaySeconds,maker:binding.maker,role:binding.role,paired,penaltyAt:binding.penaltyAt,
      leaves:program.scripts.map(hex),output:hex(program.pkScript)});
  }
  for (const seconds of [512, 2048, 605184, 86016, 65535*512]) {
    const delay = {type:"seconds", value:BigInt(seconds)} as const;
    const params = {arbiter, operatorKey, OPERATOR_EXIT_DELAY:BigInt(timelockToSequence(delay))};
    const paired = new arkade.ArkadeProgramScript(escrow, {...params, buyer, seller}, {operatorKey});
    if (seconds === 86016) {
      assert.deepEqual(paired.scripts.map(hex), contract.leaves);
      assert.equal(hex(paired.pkScript), contract.pk_script);
    }
    for(const maker of ["buyer","seller"] as const) {
      const bond={tradeID:crypto.randomUUID(),generation:crypto.randomUUID(),role:"maker_bond",maker,owner:maker,keys,delaySeconds:seconds} as const;
      check({...bond,paired:true},paired,true);
      const take={...bond,role:"taker_bond",owner:maker==="buyer"?"seller":"buyer"} as const;
      check(take,paired,false);
      check(take,paired,true);
      for (const penaltyAt of [contract.penalty_at, 0xffffffff]) {
        const published = new arkade.ArkadeProgramScript(offer, {...params,maker:unhex(keys[maker]),penaltyAt:BigInt(penaltyAt)}, {operatorKey});
        check({...bond,penaltyAt},published,false);
        if (maker==="buyer" && seconds===86016 && penaltyAt===contract.penalty_at)
          assert.equal(hex(published.pkScript),contract.maker_bond_pk_script);
      }
    }
  }
  return {keys:contract.keys,codeHash,cases};
}
