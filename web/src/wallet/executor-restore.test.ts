import assert from "node:assert/strict";
import {test} from "node:test";
import {
  collectContracts, deriveDescriptorLeafCompressedPubKey, ExecutorContractHandler, HDDescriptorProvider,
  InMemoryContractRepository, InMemoryIntentRepository, InMemoryWalletRepository, MnemonicIdentity,
  RestArkProvider, RestIndexerProvider, Transaction, Wallet,
} from "@arkade-os/sdk";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {arkOnly, arkSnapshot, restoreExecutorFunds} from "./ark";
import {hex} from "../protocol";

for (const network of ["bitcoin", "mutinynet"] as const) {
  test(`seed restore discovers and signs Arket and Arkade Money executor outputs on ${network}`, async t => {
    const mainnet = network === "bitcoin";
    const operator = {...arkFixtureInfo(), network};
    if (mainnet) operator.forfeitAddress = "bc1qzzdzp5c443vsetzatf2ra6hku322y7e5aq50rs";
    const service = {
      version: "fixture", network, operatorPubkey: operator.signerPubkey, batchCosignerPubkey: operator.forfeitPubkey,
      emulatorPubkey: "0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e",
    };
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.equal(String(url), "https://operator.invalid/v1/info");
      return Response.json(operator);
    });
    const identity = MnemonicIdentity.fromMnemonic("abandon ".repeat(11) + "about", {isMainnet: mainnet});
    const descriptors = await HDDescriptorProvider.create(identity, new InMemoryWalletRepository());
    const outputs = [{index: 0, maxFee: 1000}, {index: 1, maxFee: 0}, {index: 3, maxFee: 1000}].map(({index, maxFee}) => {
      const descriptor = descriptors.materializeDescriptorAt(index);
      const pubkey = deriveDescriptorLeafCompressedPubKey(descriptor);
      const owner = Uint8Array.from(pubkey);
      if (index !== 0) owner[0] = 2; // SDK registration of a rotated receive key.
      const params = ExecutorContractHandler.serializeParams({
        template: "renewal", owner, exitDelay: (1 << 22) + 4, maxFee, renewalWindow: 1800,
        operatorPubKey: Buffer.from(service.operatorPubkey, "hex"), batchCosignerPubKey: Buffer.from(service.batchCosignerPubkey, "hex"),
        emulatorPubKey: mainnet ? Buffer.from(service.emulatorPubkey, "hex") : undefined,
      });
      const script = ExecutorContractHandler.createScript(params);
      const funding = new Transaction({version: 2});
      funding.addInput({txid: "12".repeat(32), index});
      funding.addOutput({amount: 25000n, script: script.pkScript});
      return {descriptor, script, coin: {txid: funding.id, vout: 0, value: 25000, script: hex(script.pkScript),
        createdAt: new Date(), isSpent: false, isUnrolled: false, virtualStatus: {state: "settled" as const}, status: {confirmed: true}}};
    });
    const indexer = new class extends RestIndexerProvider {
      override async getVtxos(filter: Parameters<RestIndexerProvider["getVtxos"]>[0]) {
        return {vtxos: outputs.map(o => o.coin).filter(c => filter?.scripts?.includes(c.script))};
      }
      override async subscribeForScripts() { return "fixture"; }
      override async unsubscribeForScripts() {}
      override async *getSubscription() {}
    }("https://indexer.invalid");
    const wallet = await Wallet.create({
      identity, walletMode: "hd", settlementConfig: false, manualOnchainSync: true,
      arkProvider: new RestArkProvider("https://operator.invalid"), indexerProvider: indexer,
      onchainProvider: {...arkOnly, async getCoins() { return []; }, async getTransactions() { return []; }},
      storage: {walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository(),
        intentRepository: new InMemoryIntentRepository()},
    });
    try {
      await assert.rejects(restoreExecutorFunds(wallet, {getInfo: async () => ({...service, network: "wrong"})}, () => true), /network/);
      await restoreExecutorFunds(wallet, {getInfo: async () => service}, () => true);
      await restoreExecutorFunds(wallet, {getInfo: async () => service}, () => true);
      const snapshot = await arkSnapshot(wallet);
      assert.equal(snapshot.availableSats, "75000");
      assert.equal(snapshot.coins.length, 3);
      assert.equal(await wallet.getAddress(), await wallet.getOwnAddress());
      for (const {script, coin, descriptor} of outputs) {
        const [row] = await collectContracts(wallet.contractRepository, {script: coin.script});
        const signer = row.metadata?.signingDescriptor ? await wallet.signerForDescriptor(String(row.metadata.signingDescriptor)) : wallet.identity;
        assert.deepEqual(await signer.xOnlyPublicKey(), deriveDescriptorLeafCompressedPubKey(descriptor).subarray(1));
        const spend = new Transaction({version: 2});
        spend.addInput({txid: coin.txid, index: 0, witnessUtxo: {amount: 25000n, script: script.pkScript}, tapLeafScript: [script.forfeit()]});
        spend.addOutput({amount: 25000n, script: wallet.offchainTapscript.pkScript});
        assert.equal((await signer.sign(spend, [0])).getInput(0).tapScriptSig?.length, 1);
      }
    } finally { await wallet.dispose(); }
  });
}
