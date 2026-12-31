import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HDDescriptorProvider, InMemoryWalletRepository, MnemonicIdentity, OnchainWallet,
  Transaction, deriveDescriptorLeafPubKey, resolveDescriptorSigner,
} from "@arkade-os/sdk";
import { schnorr } from "@noble/curves/secp256k1.js";
import { SigHash } from "@scure/btc-signer";
import { hex } from "../protocol";
import { bitcoinAwardPath, tradeBitcoinAddress } from "./bitcoin-award";
import { newPhrase } from "./keys";

for (const network of ["bitcoin", "mutinynet"] as const) {
  test(`${network} trade awards restore and spend beyond the usual address scan gap`, async () => {
    const phrase = newPhrase(), isMainnet = network === "bitcoin";
    const original = MnemonicIdentity.fromMnemonic(phrase, { isMainnet });
    const issued = await HDDescriptorProvider.create(original, new InMemoryWalletRepository());
    const account = await OnchainWallet.create(original, network);
    const restored = MnemonicIdentity.fromMnemonic(phrase, { isMainnet });
    const fresh = await HDDescriptorProvider.create(restored, new InMemoryWalletRepository());
    const foreign = MnemonicIdentity.fromMnemonic(newPhrase(), { isMainnet });
    const base = `m/86'/${isMainnet ? 0 : 1}'/0'/0`;
    assert.equal(await bitcoinAwardPath(restored, undefined, account.address, network), `${base}/0`);
    assert.equal(await bitcoinAwardPath(foreign, undefined, account.address, network), undefined);

    const addresses = new Set([account.address]);
    for (const index of [1, 37]) {
      await issued.advanceLastIndexUsed(index - 1);
      const descriptor = await issued.getNextSigningDescriptor();
      const address = tradeBitcoinAddress(hex(deriveDescriptorLeafPubKey(descriptor)), network);
      assert.ok(!addresses.has(address));
      addresses.add(address);
      assert.equal(await bitcoinAwardPath(restored, descriptor, account.address, network), `${base}/0`);
      assert.equal(await bitcoinAwardPath(restored, descriptor, address, network), `${base}/${index}`);
      assert.equal(await bitcoinAwardPath(foreign, descriptor, address, network), undefined);
      for (const wrong of [undefined, "invalid", fresh.materializeDescriptorAt(index + 1)])
        assert.equal(await bitcoinAwardPath(restored, wrong, address, network), undefined);

      // The fresh repository has never seen the issued descriptor or its coins.
      const signer = await resolveDescriptorSigner(fresh.materializeDescriptorAt(index), restored);
      const recipient = await OnchainWallet.create(signer, network);
      assert.equal(recipient.address, address);
      const script = recipient.onchainP2TR.script!, amount = 66000n;
      const spend = new Transaction();
      spend.addInput({
        txid: "ab".repeat(32), index: 0, witnessUtxo: { amount, script },
        tapInternalKey: await signer.xOnlyPublicKey(),
      });
      spend.addOutput({ amount: amount - 150n, script: account.onchainP2TR.script! });
      const signed = await signer.sign(spend, [0]);
      signed.finalize();
      const wire = Transaction.fromRaw(signed.extract());
      const witness = wire.getInput(0).finalScriptWitness!;
      assert.equal(witness.length, 1);
      const digest = wire.preimageWitnessV1(0, [script], SigHash.DEFAULT, [amount]);
      assert.ok(schnorr.verify(witness[0], digest, script.slice(2)));
    }
  });
}
