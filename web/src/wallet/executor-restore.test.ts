import assert from "node:assert/strict";
import {test} from "node:test";
import {
  ArkAddress, collectBatchRegistrations, collectContracts, DelegateVtxo, deriveDescriptorLeafCompressedPubKey, ExecutorContractHandler, HDDescriptorProvider,
  InMemoryContractRepository, InMemoryBatchRegistrationRepository, InMemoryWalletRepository, MnemonicIdentity,
  networks, RestOperatorProvider, RestExecutorProvider, RestIndexerProvider, timelockToSequence, Transaction, verifyTapscriptSignatures, Wallet,
} from "@arkade-os/sdk";
import {arkFixtureInfo} from "../../test/ark-fixture";
import {arkOnly, arkSnapshot, restoreExecutorFunds} from "./ark";
import {hex} from "../protocol";
import {deriveKeys} from "./keys";
import {newTradeMember} from "./trade";

for (const cause of ["timeout", "lock"] as const) {
  test(`executor identity read cancels on ${cause} and only restores ordinary funds in an open wallet`, async t => {
    const deadline = new AbortController(), lifetime = new AbortController();
    const restore = t.mock.fn(async () => {});
    const wallet = {getOperatorInfo: async () => arkFixtureInfo(), restore} as unknown as Wallet;
    const executor = new RestExecutorProvider("https://stalled.invalid");
    t.mock.method(AbortSignal, "timeout", () => deadline.signal, {times: 1});
    let cancelled = false;
    t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
      await Promise.resolve();
      if (cause === "lock") lifetime.abort();
      else deadline.abort(new DOMException("Deadline", "TimeoutError"));
      cancelled = init?.signal?.aborted === true;
      throw new Error("Late transport failure");
    });
    const discovery = restoreExecutorFunds(wallet, executor, () => true, lifetime.signal);
    if (cause === "lock") await assert.rejects(discovery, /session changed/);
    else await assert.rejects(discovery, {name: "TimeoutError"});
    assert.ok(cancelled);
    assert.equal(restore.mock.callCount(), cause === "lock" ? 0 : 1);
  });
}

function fundOutput(script: Uint8Array, index: number) {
  const funding = new Transaction({version: 2});
  funding.addInput({txid: "12".repeat(32), index});
  funding.addOutput({amount: 25000n, script});
  return {txid: funding.id, vout: 0, value: 25000, script: hex(script),
    createdAt: new Date(), isSpent: false, isUnrolled: false, status: {confirmed: true}};
}

for (const network of ["bitcoin", "mutinynet"] as const) {
  test(`seed restore finds trade payouts and signs delegated, executor and boarding outputs on ${network}`, async t => {
    const mainnet = network === "bitcoin";
    const operator = {...arkFixtureInfo(), network};
    if (mainnet) {
      operator.forfeitAddress = "bc1qzzdzp5c443vsetzatf2ra6hku322y7e5aq50rs";
      operator.signerPubkey = "038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c";
      operator.unilateralExitDelay = "605184";
      operator.boardingExitDelay = "7776256";
    }
    // Executor v0.0.10 no longer advertises a standalone emulator.
    const service = {
      version: "v0.0.10", network, operatorPubkey: operator.signerPubkey,
      batchCosignerPubkey: mainnet ? "020d3db2200cf50254c66424b4ef06f5b62f5606ba45636c54a372bacad4f0a515" : operator.forfeitPubkey,
    };
    t.mock.method(globalThis, "fetch", async (url: string) => {
      if (String(url) === "https://executor.invalid/v1/info") return Response.json(service);
      assert.equal(String(url), "https://operator.invalid/v1/info");
      return Response.json(operator);
    });
    const phrase = "abandon ".repeat(11) + "about";
    const identity = () => MnemonicIdentity.fromMnemonic(phrase, {isMainnet: mainnet});
    const descriptors = await HDDescriptorProvider.create(identity(), new InMemoryWalletRepository());
    const historicalEmulator = mainnet ? "0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e" :
      "03f823b9b2febc81f4af967e77aed2f541cbd3397c6d8f5a72e32eb7b471af889a";
    const exitDelay = timelockToSequence({type: "seconds", value: BigInt(operator.unilateralExitDelay)});
    const boardingExitDelay = timelockToSequence({type: "seconds", value: BigInt(operator.boardingExitDelay)});
    function executorOutput(index: number, template: "renewal" | "boarding", emulatorPubKey?: Uint8Array) {
      const descriptor = descriptors.materializeDescriptorAt(index);
      const owner = Uint8Array.from(deriveDescriptorLeafCompressedPubKey(descriptor));
      if (index !== 0) owner[0] = 2; // SDK registration of a rotated receive key.
      const params = ExecutorContractHandler.serializeParams({
        template, owner, exitDelay, maxFee: 1_000, renewalWindow: 1800,
        boardingExitDelay: template === "boarding" ? boardingExitDelay : undefined,
        operatorPubKey: Buffer.from(service.operatorPubkey, "hex"), batchCosignerPubKey: Buffer.from(service.batchCosignerPubkey, "hex"),
        emulatorPubKey,
      });
      const script = ExecutorContractHandler.createScript(params);
      return {descriptor, script, coin: fundOutput(script.pkScript, index)};
    }
    // The same receive key has distinct addresses under the two renewal templates.
    const outputs = [0, 3].flatMap(index => [executorOutput(index, "renewal"),
      executorOutput(index, "renewal", Buffer.from(historicalEmulator, "hex"))]);
    // No Ark output at this index. Only Bitcoin history can reveal this deposit.
    const deposit = executorOutput(7, "boarding");
    const address = deposit.script.onchainAddress(networks[network]);
    // The current executor-enabled SDK can also import funds sent to a
    // delegated address in another wallet. No authorization or service is needed.
    const descriptor = descriptors.materializeDescriptorAt(5);
    const script = new DelegateVtxo.Script({
      pubKey: deriveDescriptorLeafCompressedPubKey(descriptor).subarray(1),
      serverPubKey: Buffer.from(operator.signerPubkey.slice(2), "hex"),
      delegatePubKey: Buffer.from(mainnet ? "6d7d45360014bce9a8ad30a10c28dd1571a22a2e90c9682268404d37b5b114a6" :
        "2903b15efe236d9609da10e536fb32cdf1d144778797bbf32a9b94e86601be6a", "hex"),
      csvTimelock: {type: "seconds", value: BigInt(operator.unilateralExitDelay)},
    });
    const delegated = {descriptor, script, coin: fundOutput(script.pkScript, 5)};
    const coins = [...outputs, delegated].map(output => output.coin);
    const indexer = new class extends RestIndexerProvider {
      override async getVtxos(filter: Parameters<RestIndexerProvider["getVtxos"]>[0]) {
        return {vtxos: coins.filter(c => filter?.scripts?.includes(c.script))};
      }
      override async subscribeForScripts() { return "fixture"; }
      override async unsubscribeForScripts() {}
      override async *getSubscription() {}
    }("https://indexer.invalid");
    const executorProvider = new RestExecutorProvider("https://executor.invalid");
    const registration = t.mock.method(executorProvider, "registerDelegation", async () => {
      throw new Error("Phrase recovery cannot register a delegation");
    });
    const openWallet = () => Wallet.create({
      identity: identity(), walletMode: "hd", settlementConfig: false, manualOnchainSync: true,
      operatorProvider: new RestOperatorProvider("https://operator.invalid"), indexerProvider: indexer,
      executorProvider,
      onchainProvider: {...arkOnly,
        async getCoins(target) { return target === address ? [deposit.coin] : []; },
        async getTransactions(target) {
          return target === address ? [{txid: deposit.coin.txid, vout: [{scriptpubkey_address: address, value: deposit.coin.value}],
            status: {confirmed: true, block_time: 1700000000}}] : [];
        },
      },
      storage: {walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository(),
        intentRepository: new InMemoryBatchRegistrationRepository()},
    });
    const original = await openWallet();
    let payout: ReturnType<typeof fundOutput>;
    try {
      const member = await newTradeMember(original, deriveKeys(phrase), crypto.randomUUID(), crypto.randomUUID(), "ab".repeat(32));
      payout = fundOutput(ArkAddress.decode(member.address).pkScript, 1);
      coins.push(payout);
    } finally { await original.dispose(); }
    const wallet = await openWallet();
    try {
      // Arkade Money's HD restore can discover a settled payout without Arket's trade records.
      await wallet.restore();
      assert.deepEqual(await collectBatchRegistrations(wallet.intentRepository!), []);
      assert.deepEqual((await wallet.getSpendableVtxos()).map(coin => coin.txid).sort(), [payout.txid, delegated.coin.txid].sort());
      await assert.rejects(restoreExecutorFunds(wallet, {getInfo: async () => ({...service, network: "wrong"})}, () => true), /network/);
      await assert.rejects(restoreExecutorFunds(wallet, {getInfo: async () => ({...service, operatorPubkey: operator.forfeitPubkey})}, () => true), /network/);
      await assert.rejects(restoreExecutorFunds(wallet, {getInfo: async () => ({...service, emulatorPubkey: operator.forfeitPubkey})}, () => true), /network/);
      assert.deepEqual(await collectContracts(wallet.contractRepository, {type: ["executor"]}), []);
      await restoreExecutorFunds(wallet, executorProvider, () => true);
      assert.equal((await wallet.getSpendableVtxos()).length, coins.length);
      const [coin] = await wallet.getBoardingUtxos();
      assert.equal(coin.txid, deposit.coin.txid);
      const [row] = await collectContracts(wallet.contractRepository, {script: deposit.coin.script});
      assert.equal(row.metadata?.signingDescriptor, deposit.descriptor);
      const signer = await wallet.signerForDescriptor(String(row.metadata?.signingDescriptor));
      const boarding = ExecutorContractHandler.createScript(row.params);
      const exit = new Transaction({version: 2});
      exit.addInput({txid: coin.txid, index: coin.vout, sequence: boardingExitDelay,
        witnessUtxo: {amount: BigInt(coin.value), script: boarding.pkScript}, tapLeafScript: [boarding.exit()]});
      exit.addOutput({amount: BigInt(coin.value) - 500n, script: wallet.boardingTapscript.pkScript});
      verifyTapscriptSignatures(await signer.sign(exit, [0]), 0, [hex(boarding.options.pubKey)]);
      const priorExecutor = {getInfo: async () => ({...service, emulatorPubkey: historicalEmulator})};
      await restoreExecutorFunds(wallet, priorExecutor, () => true);
      const snapshot = await arkSnapshot(wallet);
      assert.equal(registration.mock.calls.length, 0);
      assert.equal(snapshot.availableSats, "150000");
      assert.equal(snapshot.coins.length, 6);
      assert.deepEqual(ArkAddress.decode(await wallet.getAddress()).pkScript, wallet.offchainTapscript.pkScript);
      for (const {script, coin, descriptor} of [...outputs, delegated]) {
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
