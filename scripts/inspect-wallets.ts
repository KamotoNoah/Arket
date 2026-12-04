import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import * as sdk from "@arkade-os/sdk";
import { walletNetwork } from "../web/src/wallet/ark";

// Read-only diagnostic: phrases enter over echo-disabled stdin, SDK storage is
// RAM-only, automatic settlement is off and provider mutations reject. Never
// print SDK causes, descriptors, browser traces or private recovery material.
for (const method of ["log", "info", "warn", "error", "debug"] as const)
  console[method] = () => {};
const output = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const refused = (): never => { throw new Error("Read-only inspection."); };
const walletMode = process.argv.includes("--static") ? "static" : "hd";
const delegateURL = process.argv.find(arg => arg.startsWith("--delegate-url="))?.slice(15);
const matchAddress = process.argv.find(arg => arg.startsWith("--match="))?.slice(8);
const matchScript = matchAddress ? hex(sdk.ArkAddress.decode(matchAddress).pkScript) : undefined;
const previousPath = process.argv.slice(2).find(arg => !arg.startsWith("--"));
const previous: typeof sdk | undefined = previousPath
  ? await import(pathToFileURL(previousPath).href) : undefined;
const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
let phase="input",walletNumber=0;
try {
  output({ status: "Awaiting two phrases on hidden stdin; read-only discovery, gap limit 20." });
  for (let index = 0; index < 2; index++) {
    walletNumber=index+1;phase="input";
    const line = await lines.next();
    if (line.done) throw new Error("Input ended.");
    const identity = sdk.MnemonicIdentity.fromMnemonic(line.value.trim(), { isMainnet: false });
    const walletRepository = new sdk.InMemoryWalletRepository();
    const contractRepository = new sdk.InMemoryContractRepository();
    const intentRepository = new sdk.InMemoryIntentRepository();
    const rawArk = new sdk.RestArkProvider(walletNetwork.url);
    const arkProvider = new Proxy(rawArk, { get(target, property) {
      const method = Reflect.get(target, property);
      if (typeof method !== "function") return method;
      if (property === "onServerInfoChanged") return method.bind(target);
      if (property !== "getInfo") return refused;
      return async () => {
        const info = await target.getInfo();
        if (info.network !== "mutinynet" || info.signerPubkey !== walletNetwork.signer)
          throw new Error("Operator mismatch.");
        return info;
      };
    } });
    const reads = new Map<string,{calls:number;failures:number;ms:number}>();
    // Attribution, not a new owner: snapshot the same endpoint counters at
    // phase boundaries so setup, SDK discovery and post-discovery
    // observation are counted separately instead of one blended total.
    const readTotal = () => [...reads.values()].reduce((n, r) => n + r.calls, 0);
    const phaseReads = new Map<string,number>();
    function observed<T extends object>(provider:T,service:string):T {
      return new Proxy(provider,{get(target,property){
        const value=Reflect.get(target,property);
        if(typeof value!=="function")return value;
        if(!String(property).startsWith("get"))return value.bind(target);
        return async(...args:unknown[])=>{
          const name=service+"."+String(property),count=reads.get(name)??{calls:0,failures:0,ms:0};
          reads.set(name,count);count.calls++;const start=performance.now();
          try{return await value.apply(target,args);}catch(error){count.failures++;throw error;}
          finally{count.ms+=Math.round(performance.now()-start);}
        };
      }});
    }
    const explorer = observed(new sdk.EsploraProvider("https://mempool.mutinynet.arkade.sh/api"),"bitcoin");
    const onchainProvider = new Proxy(explorer, { get(target, property) {
      if (property === "broadcastTransaction") return refused;
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    output({ wallet: index + 1, status: "Discovering wallet contracts.", walletMode });
    const started = performance.now();
    phase="SDK wallet creation";
    const setupStart = readTotal();
    const wallet = await sdk.Wallet.create({
      identity,
      ...(delegateURL ? {delegateProvider:new Proxy(new sdk.RestDelegateProvider(delegateURL),{get(target,property){
        if(property === "getDelegateInfo")return target.getDelegateInfo.bind(target);
        return refused;
      }})} : {}),
      arkProvider, indexerProvider: observed(new sdk.RestIndexerProvider(walletNetwork.url),"ark"),
      onchainProvider, walletMode, settlementConfig: false,
      storage: { walletRepository, contractRepository, intentRepository },
    });
    try {
      phase="public SDK HD restore";
      const discoveryStart = readTotal();
      let discoveryComplete = true;
      try { await wallet.restore({ gapLimit: 20 }); }
      catch(error) {
        discoveryComplete = false;
        // Never emit raw SDK errors: these may contain addresses or descriptors.
        const causes = error instanceof AggregateError ? error.errors : [error];
        output({wallet:index+1, discoveryFailures:causes.map(cause=>({
          kind:cause instanceof TypeError?"transport":cause instanceof Error?cause.name:"unknown",
          status:cause && typeof cause==="object" && "status" in cause && typeof cause.status==="number"?cause.status:undefined,
        }))});
        output({ wallet: index + 1, status: "HD discovery incomplete; any amounts below are partial observations, not a wallet total." });
      }
      phase="restored contract observation";
      phaseReads.set("setup",setupStart);
      phaseReads.set("discovery",readTotal()-discoveryStart);
      const observationStart = readTotal();
      const manager = await wallet.getContractManager();
      const contracts = await manager.getContractsWithVtxos(undefined, undefined, { requireSynced: true, maxSyncAgeMs: 0 });
      const spendable = await wallet.getSpendableVtxos({ requireSynced: true, maxSyncAgeMs: 30_000 });
      const provider = await sdk.HDDescriptorProvider.create(identity, walletRepository);
      const lastUsed = await provider.getLastIndexUsed();
      const balance = await wallet.getBalance();
      if (previous) {
        const oldIdentity = previous.MnemonicIdentity.fromMnemonic(line.value.trim(), { isMainnet: false });
        const oldProvider = await previous.HDDescriptorProvider.create(oldIdentity, new previous.InMemoryWalletRepository());
        const indices = Array.from({ length: Math.max(20, (lastUsed ?? 0) + 21) }, (_, i) => i);
        const derivationMatches = identity.descriptor === oldIdentity.descriptor && indices.every(i =>
          hex(sdk.deriveDescriptorLeafPubKey(provider.materializeDescriptorAt(i))) ===
          hex(previous.deriveDescriptorLeafPubKey(oldProvider.materializeDescriptorAt(i))));
        output({ wallet: index + 1, sdk: sdk.sdkVersion, comparedSDK: previous.sdkVersion,
          derivationMatches, indicesCompared: indices.length });
        if (!derivationMatches) throw new Error("SDK derivation mismatch.");
      }
      const totals = new Map<string, { type: string; outputs: number; sats: bigint }>();
      phaseReads.set("observation",readTotal()-observationStart);
      const comparisonStart = readTotal();
      for (const { contract, vtxos } of contracts) {
        const group = totals.get(contract.type) ?? { type: contract.type, outputs: 0, sats: 0n };
        for (const coin of vtxos.filter(c => !sdk.isVtxoSpent(c))) {
          group.outputs++;
          group.sats += BigInt(coin.value);
        }
        totals.set(contract.type, group);
      }
      phaseReads.set("comparison",readTotal()-comparisonStart);
      output({ wallet: index + 1, walletMode, discoveryComplete, gapLimit: 20, lastAllocatedIndex: lastUsed,
        discoveryMs: Math.round(performance.now() - started),
        providerReadsByPhase: Object.fromEntries(phaseReads),
        availableSats: spendable.reduce((n, c) => n + BigInt(c.value), 0n).toString(),
        recoverableSats: balance.recoverable,
        pendingRecoverySats: balance.pendingRecovery,
        intentLockedSats: balance.intentLocked,
        gatedSats: balance.gated,
        unrolledSats: balance.unrolled,
        boardingSats: balance.boarding.total,
        totalObservedSats: balance.total,
        ...(matchScript ? {receivingAddressMatches:contracts.filter(({contract})=>contract.script===matchScript).map(({contract})=>({type:contract.type}))} : {}),
        contracts: [...totals.values()].filter(g => g.outputs).map(g => ({ ...g, sats: g.sats.toString() })),
        providerReads: Object.fromEntries(reads),
        escrowCoverage: "Only SDK-discoverable contracts; arbitrary trade escrow needs its exact public script or terms.",
      });
    } finally { await wallet.dispose(); }
  }
} catch(error) {
  const message=error instanceof Error?error.message:"";
  const reason=/Read-only inspection/.test(message)?"read-only guard":/Operator mismatch/.test(message)?"operator pin":
    /fetch|network|timeout|429|503|404|ECONN|ENOTFOUND/i.test(message)?"provider unavailable":/mnemonic|checksum/i.test(message)?"phrase validation":"SDK failure";
  output({ status: "HD inspection failed; no private diagnostic retained.",wallet:walletNumber,phase,reason });
  process.exitCode = 1;
} finally { input.close(); }
