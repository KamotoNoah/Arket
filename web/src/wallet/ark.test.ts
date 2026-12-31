import {labOfferPolicy} from "../dev/offer-policy";
import {hex,COORDINATOR,NETWORK} from "../protocol";
import { test } from "node:test";
import assert from "node:assert/strict";
import {arkFixtureInfo,emptyArkBalance} from "../../test/ark-fixture";
import { arkOnlyHistory, arkSnapshot, localArkSnapshot, PinnedArkProvider, walletNetwork, arkOnly, configureWalletNetwork } from "./ark";
import {
  ArkAddress,CachingOperatorProvider,InMemoryContractRepository,InMemoryWalletRepository,
  RestIndexerProvider,SingleKey,Wallet,type OperatorProvider,InMemoryBatchRegistrationRepository,
  Transaction,OnchainWallet,RestOperatorProvider,DefaultVtxo,
} from "@arkade-os/sdk";
import type {FinancialJournal,FinancialOperation} from "./financial";
import {offchainFixture,fixtureStanding} from "../../test/offchain-fixture";
import {startExitVerifier} from "../../test/owned-exit-fixture";
import {labFixture} from "../dev/trade-scenes";
import {details} from "../trade/model";

test("operator refresh validates the network and signer before publishing a new digest", async t => {
  const raw = {...arkFixtureInfo(), digest: "initial"};
  t.mock.method(globalThis, "fetch", async () => Response.json(raw));
  const transport = new PinnedArkProvider({url:"https://fixture.invalid",signer:walletNetwork.signer}, () => undefined, "fixture");
  const provider = new CachingOperatorProvider(transport, 0);
  const changes: string[] = [];
  t.after(provider.onServerInfoChanged(info => changes.push(info.digest)));
  t.after(() => provider.dispose());
  assert.equal((await provider.getInfo()).digest, "initial");
  raw.digest = "refresh";
  raw.network = "bitcoin";
  await assert.rejects(provider.getInfo(), /network and signer/);
  raw.network = "mutinynet";
  raw.signerPubkey = raw.forfeitPubkey;
  await assert.rejects(provider.getInfo(), /network and signer/);
  assert.deepEqual(changes, []);
  raw.signerPubkey = walletNetwork.signer;
  assert.equal((await provider.getInfo()).digest, "refresh");
  assert.deepEqual(changes, ["refresh"]);
});

test("wallet startup validates persisted operator info during an outage", async t => {
  const raw = arkFixtureInfo();
  let offline = false;
  t.mock.method(globalThis, "fetch", async () => offline ? new Response("", {status: 503}) : Response.json(raw));
  const url = "https://fixture.invalid";
  const provider = new CachingOperatorProvider(new PinnedArkProvider({url,signer:walletNetwork.signer}, () => undefined, "fixture"), 0);
  t.after(() => provider.dispose());
  const walletRepository = new InMemoryWalletRepository();
  const identity = SingleKey.fromRandomBytes();
  const open = () => Wallet.create({
    identity, walletMode: "static", settlementConfig: false, manualOnchainSync: true,
    operatorProvider: provider, indexerProvider: new RestIndexerProvider(url), onchainProvider: arkOnly,
    storage: {walletRepository, contractRepository: new InMemoryContractRepository()},
  });
  const live = await open();
  const address = await live.getAddress();
  await live.dispose();
  raw.network = "signet";
  await assert.rejects(open(), /network and signer/);
  offline = true;
  const cached = await open();
  try {
    assert.equal(cached.serverInfoSource, "cache");
    assert.equal(await cached.getAddress(), address);
  } finally { await cached.dispose(); }
  const state = (await walletRepository.getWalletState())!;
  const snapshot = state.settings!.operatorInfoSnapshot;
  for (const mismatch of [{network: "signet"}, {signerPubkey: raw.forfeitPubkey}]) {
    await walletRepository.saveWalletState({...state, settings: {...state.settings,
      operatorInfoSnapshot: {...snapshot, arkInfo: {...snapshot.arkInfo, ...mismatch}},
    }});
    await assert.rejects(open(), /network and signer/);
  }
});

test("a trade with an unknown payment instruction cannot dispatch or release its inputs",async t=>{
  const market=await (await import("../../test/trade-fixture")).tradeCryptoFixture();
  t.after(()=>market.close());
  const {withholdCheckpoints,financialPSBT,parseSubmit}=await import("./psbt");
  const request=withholdCheckpoints(market.early);
  const id=financialPSBT(request.signedArkTx).id;
  const payment={destination:"fixture",route:"unknown",
    member:market.buyerMember,snapshot:market.trade,pendingProof:market.early.pendingProof,checkpointTxs:market.early.checkpointTxs};
  const saved={stage:"submit",protocol:"arket.market.v1",request,payment} as const;
  const operation:FinancialOperation={id,status:"uncertain",stages:new Map([["submit",saved]]),
    submitDigest:"",finalizeDigest:undefined,saleUntil:undefined,exitTargets:[],backupPending:false};
  const operations=new Map([[id,operation]]),bytes=JSON.stringify(saved);
  let transport=0,writes=0;
  t.mock.method(globalThis,"fetch",async()=>{transport++;throw new Error("Invalid payment cannot contact a provider.");});
  const journal={operations,reservations:{inputs:[]},phase:async()=>({value:saved}),prepare:async()=>{writes++;throw new Error("Do not change signed records.");}} as unknown as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture");
  provider.wallet={} as Wallet;
  await assert.rejects(provider.resume(id),/payment contains unsupported instructions/);
  assert.equal(transport,0);
  assert.equal(writes,0);
  assert.equal(JSON.stringify(saved),bytes);
  assert.equal(operations.get(id),operation);
  const repository=provider.exclusions.share(new InMemoryBatchRegistrationRepository());
  assert.deepEqual(await repository.getLockedVtxoOutpoints(),parseSubmit(request).inputs.map(({txid,vout})=>({txid,vout})));
});

test("market-only fixture configuration starts no external wallet reads",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"self");
  Object.defineProperty(globalThis,"self",{value:{location:{hostname:"localhost",origin:"http://localhost"}},configurable:true});
  t.after(()=>{if(previous)Object.defineProperty(globalThis,"self",previous);else Reflect.deleteProperty(globalThis,"self");});
  let calls=0;
  t.mock.method(globalThis,"fetch",async()=>{throw new Error("No external wallet reads are allowed.");});
  await assert.rejects(configureWalletNetwork(async()=>{calls++;return {...labOfferPolicy,network:NETWORK,coordinator:COORDINATOR,fixture:true,signer:walletNetwork.signer,arkURL:walletNetwork.url,bitcoinURL:walletNetwork.bitcoinURL,boardingEnabled:false,lightningEnabled:true};}),/no isolated provider/);
  assert.equal(calls,1);
});

test("dispute capability follows coordinator configuration on both loopback and public hosts",async()=>{
  const before=Object.getOwnPropertyDescriptor(globalThis,"self");
  try{
    for(const hostname of ["127.0.0.1","wallet.example"]){
      // Each module instance owns its actual one-shot configuration lifecycle.
      const module=await import(new URL(`./ark.ts?dispute-acceptance=${hostname}`,import.meta.url).href);
      Object.defineProperty(globalThis,"self",{value:{location:{hostname,origin:`http://${hostname}:8295`}},configurable:true});
      const config={...labOfferPolicy,network:NETWORK,coordinator:COORDINATOR,fixture:false,signer:module.walletNetwork.signer,
        arkURL:module.walletNetwork.url,bitcoinURL:module.walletNetwork.bitcoinURL,boardingEnabled:true,lightningEnabled:true,
        recoveryRelays:["ws://127.0.0.1:8296","ws://127.0.0.1:8297"]};
      for(const missing of [{network:undefined},{coordinator:undefined}]){
        assert.throws(()=>module.applyWalletNetwork({...config,...missing}),/another deployment/);
      }
      await module.configureWalletNetwork(async()=>({...config,bitcoinDisputesAcceptance:true}));
      assert.equal(module.walletNetwork.bitcoinDisputesAcceptance,true);
      assert.deepEqual(module.walletNetwork.offerPolicy?.offerLimits,config.offerLimits);
      module.applyWalletNetwork({...config,offerLimits:{...config.offerLimits,minListing:0}});
      assert.equal(module.walletNetwork.offerPolicy,undefined);
      assert.equal(module.walletNetwork.boardingEnabled,true);
      module.applyWalletNetwork({...config,bitcoinDisputesAcceptance:false});
      assert.equal(module.walletNetwork.bitcoinDisputesAcceptance,false);
      assert.equal(module.walletNetwork.url,walletNetwork.url);
      assert.deepEqual(module.walletNetwork.recoveryRelays,["ws://127.0.0.1:8296/","ws://127.0.0.1:8297/"]);
    }
  }finally{if(before)Object.defineProperty(globalThis,"self",before);else Reflect.deleteProperty(globalThis,"self");}
});

test("every batch mutation refuses before transport or unrelated offchain authority lookup", async t => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; throw new Error("unexpected transport"); });
  // No batch method may inherit RestOperatorProvider's direct transport or infer
  // authority from a journal for the different offchain protocol.
  for (const discovery of [true, false]) {
    const provider = new PinnedArkProvider(walletNetwork, () => {
      if (!discovery) throw new Error("Unrelated offchain authority was consulted.");
      return undefined;
    }, "fixture");
    const methods: (keyof Pick<OperatorProvider, "registerIntent" | "deleteIntent" | "confirmRegistration" |
      "submitTreeNonces" | "submitTreeSignatures" | "submitSignedForfeitTxs">)[] = [
      "registerIntent", "deleteIntent", "confirmRegistration", "submitTreeNonces",
      "submitTreeSignatures", "submitSignedForfeitTxs",
    ];
    for (const method of methods)
      await assert.rejects((provider[method] as (...args: never[]) => Promise<unknown>)(), /batch settlement is disabled/);
  }
  assert.equal(requests, 0);
});

test("concurrent balance hints join one SDK observation and release it on failure", async () => {
  let release!: () => void;
  let reads = 0;
  let fail = false;
  let gate = new Promise<void>(resolve => { release = resolve; });
  let entered!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const wallet = {
    getContractManager:async()=>({getContractsWithVtxos:async()=>[]}),
    getBalance:async()=>emptyArkBalance(),
    async getAddress() { return "fixture"; },
    async getSpendableVtxos() {
      reads++;entered();
      await gate;
      if (fail) throw new Error("fixture offline");
      return [];
    },
  };
  const hints = Array.from({ length: 20 }, () => arkSnapshot(wallet as unknown as Wallet));
  await started;assert.equal(reads, 1);
  release();
  await Promise.all(hints);
  fail = true;
  gate = Promise.resolve();
  await assert.rejects(arkSnapshot(wallet as unknown as Wallet), /offline/);
  fail = false;
  await arkSnapshot(wallet as unknown as Wallet);
  assert.equal(reads, 3);
});

test("one Ark-only observation separates usable, swept and expired funds without offering recovery coins to sends", async () => {
  const fixture = await offchainFixture();
  const ordinary = {...fixture.inputs[0], value: 947};
  const swept = {...ordinary, vout: 1, value: 28017, isSwept: true};
  const expired = {...ordinary, vout: 2, value: 10000, expiresAt: new Date(Date.now() - 60000)};
  const spent = {...swept, vout: 3, value: 50000, isSpent: true};
  const smallChange = {...swept, vout: 4, value: 277};
  const assetCoin={...ordinary,vout:5,value:1000,assets:[{assetId:"fixture",amount:1n}]};
  let reads = 0;
  let balanceReads=0;
  const wallet = {
    dustAmount: 300n,
    getAddress: async () => "fixture",
    async getSpendableVtxos(this:Wallet,filter: unknown) {
      assert.deepEqual(filter, {withRecoverable: true, maxSyncAgeMs: 30000, requireSynced: true});
      reads++;
      return (await (await this.getContractManager()).getContractsWithVtxos())[0].vtxos;
    },
    getBoardingUtxos:async()=>{throw new Error("Bitcoin reader must stay blocked");},
    async getContractManager(){return {async getContractsWithVtxos(filter:unknown,pageSize:unknown,options:unknown){
      assert.equal(reads,0,"one public snapshot precedes both SDK projections");
      assert.deepEqual(filter,{type:["default","delegate","executor","arkade"]});
      assert.equal(pageSize,undefined);assert.deepEqual(options,{unspentOnly:true,maxSyncAgeMs:30000,requireSynced:true});
      balanceReads++;return [{contract:{type:"default"},vtxos:[ordinary,swept,expired,spent,smallChange,assetCoin]},
        {contract:{type:"arkade",params:{},metadata:{genericallySpendable:true,signingDescriptor:"other"}},vtxos:[ordinary]}];
    }};},
    async getBalance(this:Wallet){
      await this.getBoardingUtxos();
      const [row]=await (await this.getContractManager()).getContractsWithVtxos();
      assert.ok(row.vtxos.every(coin=>!coin.assets?.length));
      return {...emptyArkBalance(),total:40241,pendingSettlement:100,reserved:200,contractLocked:300,deprecatedSignerLocked:400};
    },
  } as unknown as Wallet;
  const snapshot = await arkSnapshot(wallet);
  assert.equal(snapshot.availableSats, "947");
  assert.equal(snapshot.totalSats,"40241");
  assert.equal(snapshot.reservedSats,"600");
  assert.equal(snapshot.pendingRecoverySats,"400");
  assert.equal(snapshot.recoverableSats,"38294");
  assert.equal(snapshot.renewalSats,"38017");
  assert.deepEqual(snapshot.coins, [ordinary]);
  assert.equal(reads, 1);
  assert.equal(balanceReads,1);
});

test("ordinary send owns preparation through SDK selection and releases it on failure",async()=>{
  const fixture=await offchainFixture();
  let release!:()=>void,entered!:()=>void;
  const selection=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  let selections=0,sends=0;
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations:new Map()} as FinancialJournal),"fixture",{
    escrowOwner:async()=>"unused",
  });
  provider.wallet={isTransactionBusy:()=>false,intentRepository:{getLockedVtxoOutpoints:async()=>[]},network:{hrp:"tark"},walletRepository:{getWalletState:async()=>null},getSpendableVtxos:async()=>{
    selections++;entered();await selection;
    return fixture.inputs.map(coin=>({...coin,isPreconfirmed:false}));
  },async send(this:{getSpendableVtxos:()=>Promise<unknown>}){sends++;await this.getSpendableVtxos();throw new Error("fixture stops before signing or transport");}} as unknown as Wallet;
  const recipient=new ArkAddress(Uint8Array.from(Buffer.from(walletNetwork.signer.slice(2),"hex")),fixture.script.pkScript.slice(2),"tark").encode();
  const first=provider.send(recipient,"1000");
  const failed=assert.rejects(first,/fixture stops before signing/);
  try{
    await started;
    assert.equal(provider.preparing,true);
    await assert.rejects(provider.send(recipient,"1000"),/already being prepared/);
    await assert.rejects(provider.fundTrade({} as never,{state:"draft"} as never,async()=>fixtureStanding("trade","maker"),{authorize:async()=>{}}),/current device authority/);
    await assert.rejects(provider.resume("fixture"),/preparation is still running/);
    assert.equal(selections,1);assert.equal(sends,1);
  }finally{release();await failed;}
  assert.equal(provider.preparing,false);
  await assert.rejects(provider.send(recipient,"1000"),/fixture stops before signing/);
  assert.equal(selections,2);assert.equal(sends,2);
});

test("ordinary send delegates selection and zero-fee change policy to the SDK",async()=>{
  const fixture=await offchainFixture();let calls=0;
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations:new Map()} as FinancialJournal),"fixture");
  provider.wallet={isTransactionBusy:()=>false,intentRepository:{getLockedVtxoOutpoints:async()=>[]},network:{hrp:"tark"},walletRepository:{getWalletState:async()=>null},
    getSpendableVtxos:async()=>{throw new Error("Unexpected duplicate preflight");},
    send:async(params:unknown)=>{calls++;assert.deepEqual(params,{recipients:[{address:recipient,amount:1000}],maxChangeFee:0});throw new Error("Insufficient funds");},
  } as unknown as Wallet;
  const recipient=new ArkAddress(Uint8Array.from(Buffer.from(walletNetwork.signer.slice(2),"hex")),fixture.script.pkScript.slice(2),"tark").encode();
  await assert.rejects(provider.send(recipient,"1000"),/available, unreserved Ark funds/);
  assert.equal(calls,1);assert.equal(provider.preparing,false);
});

test("a direct payment expiring during the last input read releases only its own unsent marker",async t=>{
  const sdk=await offchainFixture(),walletRepository=new InMemoryWalletRepository();
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations:new Map()} as FinancialJournal),"fixture");
  const transport=t.mock.method(RestOperatorProvider.prototype,"submitTx",async()=>assert.fail("expired submission"));
  const expires=Math.floor(Date.now()/1000)+60;
  let marked=false,now=expires*1000-1;
  t.mock.method(Date,"now",()=>now);
  provider.wallet={
    walletRepository,network:{hrp:"tark"},isTransactionBusy:()=>false,
    intentRepository:{
      getLockedVtxoOutpoints:async()=>[],
      getBatchRegistrationsPage:async()=>{if(marked)now++;return {items:[]};},
    },
    send:async({validUntil}:{validUntil:number})=>{
      assert.equal(validUntil,expires);
      return provider.submitWithRecovery(sdk.request.signedArkTx,sdk.request.checkpointTxs,async owner=>{
        assert.equal(owner,"wallet");
        assert.ok(now<expires*1000);
        await walletRepository.saveWalletState({settings:{hasPendingTx:true},lastSyncTime:42});
        marked=true;
      });
    },
  } as unknown as Wallet;
  const recipient=new ArkAddress(Uint8Array.from(Buffer.from(walletNetwork.signer.slice(2),"hex")),sdk.script.pkScript.slice(2),"tark").encode();
  await assert.rejects(provider.send(recipient,"1000",expires),/request expired/);
  assert.equal(transport.mock.callCount(),0);
  assert.deepEqual(await walletRepository.getWalletState(),{settings:{hasPendingTx:false},lastSyncTime:42});
  await walletRepository.saveWalletState({settings:{hasPendingTx:true}});
  await assert.rejects(provider.send(recipient,"1000",expires+60),/still needs provider confirmation/);
  assert.equal(await provider.ordinaryPending(),true);
});

test("incomplete Arket reservation restore refuses a new ordinary send before SDK preparation",async()=>{
  let effects=0;
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations:new Map()} as FinancialJournal),"fixture",{
    reservationsKnown:()=>false,current:()=>true,escrowOwner:async()=>"unused",
  });
  provider.wallet={getSpendableVtxos:async()=>{effects++;return [];},send:async()=>{effects++;return "";}} as unknown as Wallet;
  await assert.rejects(provider.send("unused destination","330"),/reservations have not been restored/);
  assert.equal(effects,0);
});

test("SDK work starting during exclusion reads cannot inherit a foreground preparation",async()=>{
  let busy=false,effects=0;
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations:new Map()} as FinancialJournal),"fixture",{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never);
  provider.wallet={isTransactionBusy:()=>busy,
    intentRepository:{getLockedVtxoOutpoints:async()=>{busy=true;return [];}},
    getSpendableVtxos:async()=>{effects++;return [];},send:async()=>{effects++;return "";},
  } as unknown as Wallet;
  await assert.rejects(provider.send("unused destination","1000"),/wallet operation is finishing/);
  await assert.rejects(provider.fundTrade({} as never,{state:"draft"} as never,async()=>fixtureStanding("trade","maker"),{authorize:async()=>{}}),/wallet operation is finishing/);
  await assert.rejects(provider.recoverOrdinary(),/Wallet signing is active/);
  assert.equal(provider.preparing,false);
  assert.equal(effects,0);
});

test("an independent ordinary pending marker routes trade funding to wallet recovery before selection",async()=>{
  const provider=new PinnedArkProvider(walletNetwork,()=>undefined,"fixture",{tradeWriter:()=>({dispatchFence:()=>true})} as never);
  provider.wallet={isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>({settings:{hasPendingTx:true}})},
    getSpendableVtxos:()=>assert.fail("must not select inputs with an unbound pending payment")} as unknown as Wallet;
  const {WalletPaymentPending}=await import("./types");
  const {trade,actor}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"});
  await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,async()=>assert.fail("pending payment must block admission"),{authorize:async()=>{}}),WalletPaymentPending);
  assert.equal(provider.preparing,false);
});

for(const outcome of ["invalid standing","refused","lost lease","slow grant","session replaced"]){
test(`publication overlaps the wallet read but gates all spending on admission: ${outcome}`,async t=>{
  const {trade:sample,actor}=labFixture({scene:"draft",maker:"buyer",viewer:"buyer"},Date.now());
  const trade={...sample,id:crypto.randomUUID(),details:JSON.stringify({...details(sample),generation:crypto.randomUUID()})};
  let current=true,active=false,reads=0,grants=0,sends=0;
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const provider=new PinnedArkProvider(walletNetwork,()=>undefined,"fixture",{
    current:()=>current,tradeWriter:()=>({dispatchFence:()=>active}),
  } as never);
  let allow!:()=>void,read!:()=>void;
  const gate=new Promise<void>(r=>{allow=r;}),started=new Promise<void>(r=>{read=r;});
  provider.wallet={
    isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
    getOperatorInfo:async()=>({vtxoMinAmount:330n}),
    getSpendableVtxos:async()=>{
      reads++;read();
      return [{value:200000,expiresAt:new Date(Date.now()+7*86400000)}];
    },
    send:async()=>{sends++;throw new Error("stop before transport");},
  } as unknown as Wallet;
  const publish=provider.fundTrade({id:trade.id,actor} as never,trade,async()=>{
    await Promise.resolve();
    assert.equal(reads,1,"the fresh read should already be underway during standing admission");
    if(outcome==="invalid standing"){await gate;return {sender:"",box:""};}
    return fixtureStanding(trade.id,actor);
  },{
    async authorize(){
      grants++;
      await gate;
      if(outcome==="refused")throw new Error("lease refused");
      if(outcome==="session replaced")current=false;
      active=outcome!=="lost lease";
    },
  });
  try{
    await started;
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(provider.preparing,true);
    assert.equal(sends,0);
    assert.equal(reads,1);
    assert.equal(grants,outcome==="invalid standing"?0:1);
    if(outcome==="slow grant")t.mock.timers.tick(31_000);
  }finally{allow();}
  await assert.rejects(publish,outcome==="invalid standing"?/reputation proof/:outcome==="refused"?/lease refused/:outcome==="session replaced"?/Wallet session changed/:
    outcome==="lost lease"?/active trade device has changed/:/couldn’t prepare the signed contribution/);
  assert.equal(provider.preparing,false);
  assert.equal(grants,outcome==="invalid standing"?0:1);
  assert.equal(sends,outcome==="slow grant"?1:0);
  assert.equal(reads,outcome==="slow grant"?2:1);
});
}

test("trade funding distinguishes a failed provider refresh from insufficient eligible Bitcoin",async()=>{
  const provider=new PinnedArkProvider(walletNetwork,()=>undefined,"fixture",{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never);
  let offline=true;
  provider.wallet={isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
    getOperatorInfo:async()=>({vtxoMinAmount:330n}),
    getSpendableVtxos:async()=>{if(offline)throw new Error("private provider response");return [];},
    send:()=>assert.fail("must never submit on failed preflight"),
  } as unknown as Wallet;
  const {TradeFundsUnavailable,WalletRefusal}=await import("./types");
  const {trade:sample,actor}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"buyer"},Date.now());
  const trade={...sample,state:"listed" as const,details:JSON.stringify({...details(sample),locks:details(sample).locks.filter(l=>l.role==="maker_bond")})};
  const attempt=()=>provider.fundTrade({id:trade.id,actor} as never,trade,async()=>fixtureStanding(trade.id,actor),{authorize:async()=>{}});
  await assert.rejects(attempt,error=>error instanceof WalletRefusal&&/refresh available Bitcoin/.test(error.message));
  offline=false;
  await assert.rejects(attempt,error=>error instanceof TradeFundsUnavailable&&/enough available Bitcoin/.test(error.message));
  assert.equal(provider.preparing,false);
});

test("trade funding reports a local signing failure without exposing the SDK's input identifier",async()=>{
  const {trade:sample,actor}=labFixture({scene:"buyer-funded",maker:"seller",viewer:"buyer"},Date.now());
  const trade={...sample,state:"listed" as const,id:crypto.randomUUID(),details:JSON.stringify({...details(sample),locks:details(sample).locks.slice(0,1),generation:crypto.randomUUID()})};
  const provider=new PinnedArkProvider(walletNetwork,()=>undefined,"fixture",{
    current:()=>true,tradeWriter:()=>({dispatchFence:()=>true}),
  } as never);
  provider.wallet={isTransactionBusy:()=>false,walletRepository:{getWalletState:async()=>null},
    getOperatorInfo:async()=>({vtxoMinAmount:330n}),
    getSpendableVtxos:async()=>[{value:200000,expiresAt:new Date(Date.now()+7*86400000)}],
    send:async()=>{throw new Error("Cannot sign input for delegate contract private-identifier: metadata.signingDescriptor is missing.");},
  } as unknown as Wallet;
  const {WalletRefusal}=await import("./types");
  await assert.rejects(provider.fundTrade({id:trade.id,actor} as never,trade,async()=>fixtureStanding(trade.id,actor),{authorize:async()=>{}}),
    error=>error instanceof WalletRefusal&&/signing details are missing/.test(error.message)&&!error.message.includes("private-identifier"));
  assert.equal(provider.preparing,false);
});

test("session replacement during the SDK pending read starts no payment",async()=>{
  let current=true,release!:()=>void,entered!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations:new Map()} as FinancialJournal),"fixture",{
    current:()=>current,escrowOwner:async()=>"unused",
  });
  let effects=0;
  provider.wallet={isTransactionBusy:()=>false,intentRepository:{getLockedVtxoOutpoints:async()=>[]},network:{hrp:"tark"},walletRepository:{getWalletState:async()=>{entered();await pending;return null;}},
    getSpendableVtxos:async()=>{effects++;return [];},send:async()=>{effects++;return "";}} as unknown as Wallet;
  const fixture=await offchainFixture();
  const address=new ArkAddress(Uint8Array.from(Buffer.from(walletNetwork.signer.slice(2),"hex")),fixture.script.pkScript.slice(2),"tark").encode();
  const rejected=assert.rejects(provider.send(address,"1000"),/session changed/);
  await started;current=false;release();await rejected;
  assert.equal(effects,0);
});

test("unknown retained inputs stop ordinary signing before SDK state or selection",async()=>{
  const operations=new Map([["unknown",{id:"unknown",status:"uncertain",stages:new Map()}]]);
  const provider=new PinnedArkProvider(walletNetwork,()=>({operations,reservations:{inputs:[]}} as unknown as FinancialJournal),"fixture");
  let reads=0;
  provider.wallet={intentRepository:provider.exclusions.share(new InMemoryBatchRegistrationRepository()),walletRepository:{getWalletState:async()=>{reads++;return null;}},
    getSpendableVtxos:async()=>{reads++;return [];},send:async()=>{reads++;return "";}} as unknown as Wallet;
  await assert.rejects(provider.send("not reached","1000"),/saved operation inputs cannot be established/);
  assert.equal(reads,0);
});

test("SDK snapshot, reservations and exit recovery use the same ordinary output",async t=>{
  const owner=SingleKey.fromRandomBytes(),operator=SingleKey.fromRandomBytes();
  const signer=hex(await operator.xOnlyPublicKey());
  const script=new DefaultVtxo.Script({pubKey:await owner.xOnlyPublicKey(),serverPubKey:await operator.xOnlyPublicKey(),csvTimelock:{type:"seconds",value:2048n}});
  const root=new Transaction({version:2});root.addInput({txid:"11".repeat(32),index:0});root.addOutput({script:script.pkScript,amount:187495n});
  const raw={...arkFixtureInfo(),signerPubkey:"02"+signer};
  let bitcoin=0;
  const provider=new class extends RestOperatorProvider{override async getInfo(){return new Response(JSON.stringify(raw)).json() as Promise<import("@arkade-os/sdk").OperatorInfo>;}}("https://fixture.invalid");
  const indexer=new class extends RestIndexerProvider{
    override async getVtxos(filter:Parameters<InstanceType<typeof RestIndexerProvider>["getVtxos"]>[0]){
      return {vtxos:filter?.scripts?.includes(hex(script.pkScript))?[{txid:root.id,vout:0,value:187495,script:hex(script.pkScript),createdAt:new Date(),isSpent:false,isUnrolled:false,status:{confirmed:true}}]:[]};
    }
    override async subscribeForScripts(){return "fixture";}
    override async unsubscribeForScripts(){}
    override async *getSubscription(){}
  }("https://fixture.invalid");
  const wallet=await Wallet.create({oneShotSubmit:false,manualOnchainSync:true,identity:owner,walletMode:"static",settlementConfig:false,operatorProvider:provider,indexerProvider:indexer,
    onchainProvider:{...arkOnly,async getCoins(){bitcoin++;return [];},async getTransactions(){return [];}},
    storage:{walletRepository:new InMemoryWalletRepository(),contractRepository:new InMemoryContractRepository(),intentRepository:new InMemoryBatchRegistrationRepository()}});
  try{
    await wallet.restore();
    assert.equal((await wallet.getSpendableVtxos({withRecoverable:true})).reduce((n,c)=>n+c.value,0),187495);
    const manager=await wallet.getContractManager(),materialize=manager.getContractsWithVtxos.bind(manager);
    let snapshotReads=0,lockReads=0;
    manager.getContractsWithVtxos=async(...args)=>{snapshotReads++;return materialize(...args);};
    const locks=wallet.intentRepository!.getLockedVtxoOutpoints.bind(wallet.intentRepository!);
    wallet.intentRepository!.getLockedVtxoOutpoints=async()=>{lockReads++;return locks();};
    const observed=await arkSnapshot(wallet);
    assert.equal(observed.totalSats,"187495");assert.equal(observed.availableSats,"187495");assert.equal(observed.coins.length,1);
    assert.equal(snapshotReads,1,"both SDK projections share one public contract materialization");
    assert.equal(lockReads,2,"SDK views retain their own exclusion reads; dispatch is never cached");
    const hold=wallet.reserveVtxos([{txid:root.id,vout:0}]);
    try{
      const held=await arkSnapshot(wallet);
      assert.equal(held.totalSats,"187495");assert.equal(held.availableSats,"0");assert.equal(held.reservedSats,"187495");assert.deepEqual(held.coins,[]);
    }finally{hold.release();}
    wallet.intentRepository!.getLockedVtxoOutpoints=async()=>[{txid:root.id,vout:0}];
    try{
      const locked=await arkSnapshot(wallet);
      assert.equal(locked.availableSats,"0");assert.equal(locked.reservedSats,"187495");assert.equal(locked.totalSats,"187495");assert.deepEqual(locked.coins,[]);
    }finally{wallet.intentRepository!.getLockedVtxoOutpoints=locks;}
    let expiredReads=0;
    manager.getContractsWithVtxos=async()=>{expiredReads++;throw new Error("fixture stale provider snapshot");};
    const stored=manager.getStoredContractsWithVtxos.bind(manager);
    const indexedRead=t.mock.method(manager,"getStoredContractsWithVtxos",stored);
    const local=await localArkSnapshot(wallet);
    assert.equal(indexedRead.mock.calls[0]?.arguments[1]?.unspentOnly,true);

    assert.equal(local.totalSats,"187495");assert.equal(local.availableSats,"187495");
    assert.ok((await arkOnlyHistory(wallet,"local")).length>0);
    assert.equal(indexedRead.mock.calls[1]?.arguments[1],undefined);
    assert.equal(expiredReads,0,"local balance and history do not attempt a provider sync");
    await assert.rejects(arkSnapshot(wallet),/stale provider snapshot/);assert.equal(expiredReads,1);
    manager.getContractsWithVtxos=materialize;
    const {prepareSavedOwnedExit}=await import("./exit");
    const destination=(await OnchainWallet.create(owner,"mutinynet",arkOnly)).address;
    const material=await prepareSavedOwnedExit(wallet,{txid:root.id,vout:0,value:187495,script:hex(script.pkScript)},new Map(),{[root.id]:root.hex},destination);
    assert.equal(material.outpoint,`${root.id}:0`);
    await startExitVerifier();
    const {verifyExitGraph}=await import("./exit");
    await verifyExitGraph(material);
    // Root substitution cannot turn the saved owner sweep into another payout.
    const changedRoot=new Transaction({version:2});
    changedRoot.addInput({txid:"22".repeat(32),index:0});
    changedRoot.addOutput({script:script.pkScript,amount:187494n});
    await assert.rejects(verifyExitGraph({...material,roots:{[root.id]:changedRoot.hex}}));

    assert.ok(bitcoin>=1);
  }finally{await wallet.dispose();}
});

test("swap recovery can read its own exact pending response", async t => {
  const {InMemoryAssetSwapRepository} = await import("@arkade-os/swap");
  const sdk = await offchainFixture();
  const response = await sdk.transport.submitTx(sdk.request.signedArkTx, sdk.request.checkpointTxs);
  const provider = new PinnedArkProvider(walletNetwork, () => undefined, "fixture", undefined, new InMemoryAssetSwapRepository());
  t.mock.method(RestOperatorProvider.prototype, "getPendingTxs", async () => [response]);
  assert.deepEqual(await provider.getPendingTxs({message:{type:"get-pending-tx",expire_at:0},proof:"fixture"}), [response]);
});

test("only the original checked checkpoints can cross the wallet pending write",async t=>{
  const sdk=await offchainFixture(),provider=new PinnedArkProvider(walletNetwork,()=>undefined,"fixture");
  provider.wallet={intentRepository:new InMemoryBatchRegistrationRepository()} as unknown as Wallet;
  t.mock.method(RestOperatorProvider.prototype,"submitTx",sdk.transport.submitTx);
  const checkpoints=[...sdk.request.checkpointTxs];
  await provider.submitWithRecovery(sdk.request.signedArkTx,checkpoints,async()=>{checkpoints.length=0;});
  assert.deepEqual(sdk.calls.submit,[sdk.request]);
});

test("a reservation arriving during the pending write stops ordinary dispatch and unrestricted recovery",async t=>{
  const sdk=await offchainFixture(),point={txid:sdk.root.id,vout:0};
  const inputs:typeof point[]=[],journal={operations:new Map(),reservations:{inputs}} as unknown as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture");
  const transport=t.mock.method(RestOperatorProvider.prototype,"submitTx",async()=>assert.fail("unexpected submission"));
  provider.wallet={
    intentRepository:provider.exclusions.share(new InMemoryBatchRegistrationRepository()),
    isTransactionBusy:()=>false,
    getContractManager:async()=>({
      getContractsWithVtxos:async()=>[{contract:{type:"default"},vtxos:[point]}],
      annotateVtxos:async()=>assert.fail("no ordinary input is eligible"),
    }),
    finalizePendingTxs:async()=>assert.fail("an empty list would start unfiltered recovery"),
  } as unknown as Wallet;
  await assert.rejects(provider.submitWithRecovery(sdk.request.signedArkTx,sdk.request.checkpointTxs,async owner=>{
    assert.equal(owner,"wallet");
    inputs.push(point);
  }),/another saved operation/);
  assert.equal(transport.mock.callCount(),0);
  assert.deepEqual(await provider.recoverOrdinary(),{pending:[],finalized:[]});
  assert.equal(provider.preparing,false);
});

test("only the exact swap can reuse its attempt, and an overlapping escrow claim still blocks it", async t => {
  const {InMemoryAssetSwapRepository} = await import("@arkade-os/swap");
  const sdk = await offchainFixture();
  const response=await sdk.transport.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
  const transport=t.mock.method(RestOperatorProvider.prototype,"submitTx",async()=>response);
  const swaps=new InMemoryAssetSwapRepository();
  const point={txid:sdk.root.id,vout:0},inputs:typeof point[]=[];
  const journal={operations:new Map(),reservations:{inputs}} as unknown as FinancialJournal;
  const provider=new PinnedArkProvider(walletNetwork,()=>journal,"fixture",undefined,swaps);
  const repo=provider.exclusions.share(new InMemoryBatchRegistrationRepository());
  provider.wallet={intentRepository:repo} as unknown as Wallet;
  assert.deepEqual(await repo.getLockedVtxoOutpoints(),[]);
  const {fixtureSwap}=await import("../../test/swap-record");
  await swaps.saveSwapRecord(fixtureSwap("lightning_receive","reserved","pending",{attempts:[{
    kind:"claim",binding:"binding",inputs:[{...point,value:1000,recoverable:false}],checkpointTapscript:"script",
    transaction:{id:sdk.built.arkTx.id,phase:"submit_attempted",...sdk.request},
  }]}));
  let markers=0;
  await assert.rejects(provider.submitWithRecovery(sdk.request.signedArkTx,sdk.request.checkpointTxs,async()=>{markers++;}),/saved Lightning attempt/);
  assert.equal(markers,0,"a local exclusion must not create an ordinary payment marker");
  assert.deepEqual(await provider.exclusions.ordinaryPending([response],repo),[]);
  inputs.push(point);
  const attempt=()=>provider.submitTx(sdk.request.signedArkTx,sdk.request.checkpointTxs);
  await assert.rejects(attempt(),/another saved operation/);
  assert.equal(transport.mock.callCount(),0);
  inputs.pop();
  assert.equal(await attempt(),response);
  assert.equal(transport.mock.callCount(),1);
  assert.deepEqual(await repo.getLockedVtxoOutpoints(),[point]);
});
