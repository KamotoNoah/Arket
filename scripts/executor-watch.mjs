import {appendFileSync} from "node:fs";
import {
  ArkAddress, ExecutorManagerImpl, FetchError, getNetwork, ReadonlySingleKey,
  RestExecutorProvider, RestOperatorProvider,
} from "@arkade-os/sdk";
import {restoreExecutorFunds} from "../web/src/wallet/ark.ts";
import {chainProfile} from "./chain-profile.mjs";

// Exercise the wallet's actual discovery guard and SDK script construction.
// The public test key stays local. No indexer, persistence, signer or delegation.
function probeWallet(chain, operator) {
  const owner = Buffer.from("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798", "hex");
  const address = new ArkAddress(Buffer.from(chain.signer.slice(2), "hex"), owner.subarray(1), chain.hrp);
  return {
    network: getNetwork(chain.sdk),
    identity: ReadonlySingleKey.fromPublicKey(owner),
    getOperatorInfo: async () => operator,
    getAddress: async () => address.encode(),
    getContractManager: async () => ({createContract: async contract => contract}),
    restore: async () => {},
  };
}

export async function checkExecutor(chain) {
  const executor = new RestExecutorProvider(chain.executorURL);
  let stage = "operator /v1/info";
  try {
    const operator = await new RestOperatorProvider(chain.arkURL).getInfo();
    if (operator.network !== chain.sdk || operator.signerPubkey !== chain.signer)
      return {ok: false, detail: "Operator network or signer differs from the wallet release"};

    stage = "executor /v1/info";
    const info = await executor.getInfo();
    // Describe what the wallet received without echoing untrusted field values.
    const network = info.network === operator.network ? "matches" : "differs";
    const signer = info.operatorPubkey === operator.signerPubkey ? "matches" : "differs";
    const emulator = info.emulatorPubkey ? "present" : "absent";
    stage = `wallet discovery (network ${network}, operator ${signer}, emulator ${emulator})`;
    const wallet = probeWallet(chain, operator);
    await restoreExecutorFunds(wallet, {getInfo: async () => info}, () => true);

    // The SDK checks the active IDs it ships. Other published templates can change.
    stage = "executor /v1/templates (active SDK renewal and boarding templates)";
    await new ExecutorManagerImpl(executor, wallet).defaultTemplates();
    return {ok: true, detail: "Discovery accepted. Renewal and boarding templates active."};
  } catch (error) {
    // SDK errors can include the entire upstream response. Keep it out of Actions commands.
    const reason = error instanceof FetchError ? "unreachable" :
      Number.isInteger(error?.status) ? `HTTP ${error.status}` : "incompatible response";
    return {ok: false, detail: `${stage} — ${reason}`};
  }
}

if (import.meta.main) {
  const results = await Promise.all(["mainnet", "mutinynet"].map(async network => ({
    network, ...await checkExecutor(await chainProfile(network)),
  })));
  for (const {network, ok, detail} of results) {
    console.log(`${ok ? "PASS " : "::error::"}${network} — ${detail}`);
    if (!ok) process.exitCode = 1;
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, results.map(({network, ok, detail}) =>
      `- **${network} · ${ok ? "passed" : "failed"}** — ${detail}\n`).join(""));
  }
}
