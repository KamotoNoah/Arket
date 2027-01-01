import {labOfferPolicy} from "../src/dev/offer-policy";
import {executorFixtureScript,routeExecutor} from "./executor-fixture";
import {boardingFixture} from "./boarding-fixture";
import {unlockWallet} from "./helpers";
import type { BrowserContext, Route } from "@playwright/test";
import { HDDescriptorProvider, InMemoryWalletRepository, deriveDescriptorLeafPubKey, DefaultVtxo, OnchainWallet, Transaction } from "@arkade-os/sdk";
import { deriveKeys } from "../src/wallet/keys";
import { walletNetwork, arkOnly } from "../src/wallet/ark";
import { hex } from "../src/protocol";

// Public configuration and synthetic outputs only. No SDK request escapes this
// fixture and no phrase or private descriptor is retained in diagnostics.
export async function arkFixture(context: BrowserContext, phrase: string, hdIndex = 3, delegated = false,options:{rawRootsUnavailable?:boolean;reopen?:boolean}={}) {
  const keys = deriveKeys(phrase);
  const provider = await HDDescriptorProvider.create(keys.bitcoin, new InMemoryWalletRepository());
  const child = deriveDescriptorLeafPubKey(provider.materializeDescriptorAt(hdIndex));
  const script = delegated ? executorFixtureScript(Uint8Array.from([2,...child]), walletNetwork.signer, 1000) :
    new DefaultVtxo.Script({pubKey:child, serverPubKey:Buffer.from(walletNetwork.signer.slice(2),"hex"),
      csvTimelock:{type:"seconds",value:2048n}});
  const feeAddress = (await OnchainWallet.create(keys.bitcoin,"mutinynet",arkOnly)).address;
  keys.recovery.fill(0); keys.lifecycles.fill(0); keys.coordination.fill(0);
  const root = new Transaction({version:2});
  root.addInput({ txid: "01".repeat(32), index: 0 });
  root.addOutput({ script: script.pkScript, amount: 42000n });
  const now = Math.floor(Date.now()/1000);
  const coin = { outpoint: { txid:root.id,vout:0 },createdAt:String(now),expiresAt:String(now+2592000),
    amount:"42000",script:hex(script.pkScript),isPreconfirmed:false,isSwept:false,isUnrolled:false,isSpent:false,
    spentBy:"",settledBy:"",arkTxid:"",commitmentTxids:[root.id] };
  const coins = [coin];
  const roots = new Map([[root.id,root]]);
  let stream: Route | undefined;
  let streamReady: (()=>void)[] = [];
  let beforeRoot: (()=>Promise<void>) | undefined;
  let beforeVtxos: (()=>Promise<void>) | undefined;
  const calls = { bitcoin:0, boardingProbes:0, feeCoinReads:0, vtxos:0, effects:0, chains:0, roots:0, unexpected: [] as string[] };
  let rootDownloads=0;
  const bitcoinKinds:Record<string,number>={};
  let bitcoinUnavailable = false;
  const info = arkFixtureInfo();
  // This fixture intercepts every pinned provider request. Explicitly supply
  // the ordinary network config; the market-only coordinator's fixture config
  // intentionally cannot open a public wallet backend by itself.
  const service=await boardingFixture();
  context.once("close",()=>{void service.close();});
  const config=await(await fetch(service.url+"/service.json")).json();
  await context.route("**/service.json",route=>route.fulfill({json:config}));
  service.serviceHook(async(request,phase)=>{
    if(request.operation!=="configuration"||phase!=="request")return;
    await service.fulfillService(request,200,{...labOfferPolicy,network:config.network,coordinator:config.coordinator,fixture:false,signer:walletNetwork.signer,arkURL:walletNetwork.url,bitcoinURL:walletNetwork.bitcoinURL,boardingEnabled:false,lightningEnabled:false,recoveryRelays:["ws://127.0.0.1:1","ws://127.0.0.1:2"]});return false;
  });
  let openInfo!:()=>void;const initialInfo=new Promise<void>(resolve=>{openInfo=resolve;});
  await routeExecutor(context, "https://executor.mutinynet.arkade.sh", walletNetwork.signer);
  await context.route("https://mutinynet.arkade.sh/**", async route => {
    const request=route.request(),url=new URL(request.url());
    if(url.pathname==="/v1/info"){await initialInfo;return route.fulfill({json:info});}
    if(url.pathname==="/v1/indexer/vtxos") {
      calls.vtxos++;
      if(beforeVtxos)await beforeVtxos();
      const scripts=new Set(url.searchParams.getAll("scripts")),outpoints=new Set(url.searchParams.getAll("outpoints"));
      const matches=coins.filter(c=>scripts.has(c.script)||outpoints.has(`${c.outpoint.txid}:${c.outpoint.vout}`));
      return route.fulfill({json:{vtxos:matches}});
    }
    if(url.pathname.endsWith("/chain")) {
      calls.chains++;
      const id=[...roots.keys()].find(id=>url.pathname.includes(id))!;
      return route.fulfill({json:{chain:[{txid:id,type:"INDEXER_CHAINED_TX_TYPE_COMMITMENT",expiresAt:coin.expiresAt,spends:[]}]}});
    }
    if(url.pathname==="/v1/indexer/script/subscribe") return route.fulfill({json:{subscriptionId:"fixture"}});
    if(url.pathname==="/v1/indexer/script/unsubscribe") return route.fulfill({json:{}});
    if(url.pathname.includes("subscription")) {
      stream=route;
      for(const ready of streamReady.splice(0)) ready();
      return; // Deliver SDK hints on demand, without reconnect/timing sleeps.
    }
    calls.effects++;
    calls.unexpected.push(url.pathname.replace(/[0-9a-f]{64}/g,"<txid>"));
    return route.abort();
  });
  await context.route("https://mempool.mutinynet.arkade.sh/**", async route => {
    calls.bitcoin++;
    const pathname=new URL(route.request().url()).pathname;
    const kind=pathname.endsWith("/utxo")?"address poll":pathname.endsWith("/txs")?"address history":pathname.endsWith("/status")?"root status":pathname.endsWith("/hex")?"root bytes":pathname==="/api/blocks"||pathname==="/api/v1/blocks"||pathname.includes("/blocks/tip/")?"maintenance tip":pathname.includes("/tx/")?"transaction":"other";
    bitcoinKinds[kind]=(bitcoinKinds[kind]??0)+1;
    if(bitcoinUnavailable) return route.fulfill({status:503,body:"fixture offline"});
    const path=new URL(route.request().url()).pathname;
    if(route.request().method()!=="GET") { calls.effects++;return route.abort(); }
    if(path.endsWith("/utxo")) {
      if(path===`/api/address/${feeAddress}/utxo`) calls.feeCoinReads++;
      else calls.boardingProbes++;
      return route.fulfill({json:[]});
    }
    if(path.endsWith("/txs")) return route.fulfill({json:[]});
    const txid=path.split("/")[3],tx=path.startsWith("/api/tx/")?roots.get(txid):undefined;
    if(tx && path===`/api/tx/${txid}`) return route.fulfill({json:{txid,status:{confirmed:true}}});
    if(tx && path.endsWith("/status")) return route.fulfill({json:{confirmed:true,block_height:1,block_time:now}});
    if(tx && path.endsWith("/hex")) { calls.roots++;if(options.rawRootsUnavailable)return route.fulfill({status:503,body:"fixture roots unavailable"});await beforeRoot?.();rootDownloads++;return route.fulfill({body:tx.hex}); }
    return route.fulfill({status:404,body:"fixture missing transaction"});
  });
  // Reopen the retained fresh fixture vault against its one current service.
  // Hold initial SDK metadata until the caller installs its graph/read barriers.
  for(const page of context.pages()){
    // A warm session may reconnect immediately on reload and wait for the
    // metadata gate below. Start the fixture from a locked vault consistently.
    const lock=page.getByRole("button",{name:"Lock wallet",exact:true});
    if(await lock.isVisible()){
      await lock.click();await page.getByLabel("Wallet password",{exact:true}).waitFor();
    }
    if(options.reopen!==false){await page.reload();await unlockWallet(page);}
  }
  setTimeout(openInfo,0);
  function hintBody(added=coin,count=1,spent=false){
    const event={event:{txid:added.outpoint.txid,scripts:[added.script],newVtxos:spent?[]:[added],spentVtxos:spent?[added]:[]}};
    return (`data: ${JSON.stringify(event)}\n\n`).repeat(count);
  }
  return { service,serviceHook:service.serviceHook,fulfillService:service.fulfillService,calls, bitcoinKinds,get rootDownloads(){return rootDownloads;}, setBitcoinUnavailable(value: boolean) { bitcoinUnavailable=value; }, coin,hintBody,
    holdVtxos() {
      let release!:()=>void,entered!:()=>void;
      const gate=new Promise<void>(resolve=>{release=resolve;}),started=new Promise<void>(resolve=>{entered=resolve;});
      beforeVtxos=()=>{entered();return gate;};
      return {started,release(){beforeVtxos=undefined;release();}};
    },
    holdRoots(skip=0) {
      let release!:()=>void,entered!:()=>void;
      const gate=new Promise<void>(resolve=>{release=resolve;});
      const started=new Promise<void>(resolve=>{entered=resolve;});
      beforeRoot=()=>{if(skip-->0)return Promise.resolve();entered();return gate;};
      return {started,release(){beforeRoot=undefined;release();}};
    },
    addCoin(amount=21000,createdAt=Math.floor(Date.now()/1000)) {
      const tx=new Transaction({version:2});tx.addInput({txid:"02".repeat(32),index:coins.length});
      tx.addOutput({script:script.pkScript,amount:BigInt(amount)});
      const txid=tx.id;roots.set(txid,tx);
      const added={...coin,amount:String(amount),outpoint:{txid,vout:0},commitmentTxids:[txid],
        createdAt:String(createdAt),isSpent:false,isSwept:false,isUnrolled:false,spentBy:"",settledBy:"",arkTxid:""};
      coins.push(added);return added;
    },
    async hint(added=coin,count=1,spent=false) {
      while(true) {
        if(!stream) await new Promise<void>(resolve=>streamReady.push(resolve));
        const pending=stream!;stream=undefined;
        try {
          await pending.fulfill({contentType:"text/event-stream",body:hintBody(added,count,spent)});
          return;
        } catch { /* A replaced discovery session may have closed this stream. */ }
      }
    },
  };
}

export function arkFixtureInfo() {
  return {
    version:"fixture",signerPubkey:walletNetwork.signer,
    forfeitPubkey:"02dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0b",
    forfeitAddress:"tb1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqzct90v",
    checkpointTapscript:"03080040b27520dfcaec558c7e78cf3e38b898ba8a43cfb5727266bae32c5c5b3aeb32c558aa0bac",
    network:"mutinynet",sessionDuration:"60",unilateralExitDelay:"2048",boardingExitDelay:"604672",
    utxoMinAmount:"330",utxoMaxAmount:"-1",vtxoMinAmount:"1",vtxoMaxAmount:"-1",dust:"330",
    fees:{intentFee:{offchainInput:"0.0",offchainOutput:"0.0",onchainInput:"0.0",onchainOutput:"0.0"},txFeeRate:"0"},
    deprecatedSigners:[],serviceStatus:{},maxTxWeight:"40000",maxOpReturnOutputs:"3",
  };
}
export const emptyArkBalance=()=>({
  total:0,contractLocked:0,deprecatedSignerLocked:0,pendingSettlement:0,reserved:0,unrolled:0,
  boarding:{confirmed:0,unconfirmed:0,total:0},
} satisfies Partial<Awaited<ReturnType<import("@arkade-os/sdk").Wallet["getBalance"]>>>);
