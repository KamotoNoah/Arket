import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate as flush} from "node:timers/promises";
import {EsploraProvider, FetchError, HttpResponseError, RestIndexerProvider} from "@arkade-os/sdk";
import {DiscoveryReads} from "./discovery";

const explorer = new EsploraProvider("https://explorer.invalid");

class ScanIndexer extends RestIndexerProvider {
  constructor(reads: DiscoveryReads) {
    super("https://indexer.invalid");
    this.scriptReadGate = reads;
  }
}

test("hidden throttling pauses script pages together without delaying outpoint checks", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const indexer = new ScanIndexer(new DiscoveryReads(new AbortController().signal));
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({vtxos:[]}));
  fetch.mock.mockImplementationOnce(async () => { throw new TypeError("Failed to fetch"); });
  const first = indexer.getVtxos({scripts:["51"]});
  await flush();
  const next = indexer.getVtxos({scripts:["52"]});
  t.mock.timers.tick(9900);
  await flush();
  assert.equal(fetch.mock.callCount(), 1);
  await indexer.getVtxos({outpoints:[{txid:"00".repeat(32),vout:0}]});
  assert.equal(fetch.mock.callCount(), 2);
  t.mock.timers.tick(1600);
  await Promise.all([first, next]);
  assert.equal(fetch.mock.callCount(), 4);
});

test("a discovery backlog releases every origin slot during a hidden cooldown", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const indexer = new ScanIndexer(new DiscoveryReads(new AbortController().signal));
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    await busy;
    return Response.json({vtxos:[]});
  });
  fetch.mock.mockImplementationOnce(async () => { throw new TypeError("Failed to fetch"); });
  // Fill all six origin slots and leave two more waves of requests queued.
  const pages = Promise.all(Array.from({length:18}, (_,i) =>
    indexer.getVtxos({scripts:[(80+i).toString(16)]})));
  await flush();
  release();
  await flush();
  const started = fetch.mock.callCount();
  assert.ok(started < 18);
  const payment = indexer.getVtxos({outpoints:[{txid:"01".repeat(32),vout:0}]});
  await flush();
  const duringPause = fetch.mock.callCount();
  t.mock.timers.tick(12000);
  await Promise.all([pages,payment]);
  assert.equal(duringPause,started+1);
  assert.equal(fetch.mock.callCount(),20);
});

test("persistent indexer failure keeps the SDK's three-attempt page budget", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const indexer = new ScanIndexer(new DiscoveryReads(new AbortController().signal));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("offline"); });
  const failed = assert.rejects(indexer.getVtxos({scripts:["51"]}), {name:"ProviderUnavailableError"});
  for (let i=0; i<2; i++) {
    await flush();
    t.mock.timers.tick(12000);
  }
  await failed;
  assert.equal(fetch.mock.callCount(), 3);
});

test("explorer honors Retry-After, keeps address order and leaves ordinary reads alone", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const reads = new DiscoveryReads(new AbortController().signal).explorer(explorer);
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(new URL(url).pathname);
    return calls.length === 1 ? new Response(null,{status:429,headers:{"Retry-After":"3"}}) : Response.json([]);
  });
  const scanning = Promise.all([reads.getTransactions("a"),reads.getCoins("b")]);
  await flush();
  t.mock.timers.tick(2999);
  await explorer.getCoins("ordinary");
  assert.deepEqual(calls, ["/address/a/txs","/address/ordinary/utxo"]);
  t.mock.timers.tick(1);
  await scanning;
  assert.deepEqual(calls.slice(2), ["/address/a/txs","/address/b/utxo"]);
});

test("an incomplete scan stops queued addresses, and a new scan starts clean", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const scan = () => new DiscoveryReads(new AbortController().signal).explorer(explorer);
  const reads = scan();
  const fetch = t.mock.method(globalThis,"fetch",async () => { throw new TypeError("offline"); });
  const failed = Promise.all([reads.getCoins("a"),reads.getTransactions("b")].map(p => assert.rejects(p, FetchError)));
  await flush();
  t.mock.timers.tick(12000);
  await failed;
  assert.equal(fetch.mock.callCount(),2);
  fetch.mock.mockImplementation(async () => Response.json([]));
  assert.deepEqual(await scan().getTransactions("b"),[]);
});

test("a permanent error, excessive Retry-After or closed wallet cannot continue scanning", async t => {
  const controller = new AbortController();
  const scan = () => new DiscoveryReads(controller.signal).explorer(explorer);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("invalid"));
  await assert.rejects(scan().getTransactions("a"),SyntaxError);
  fetch.mock.mockImplementation(async () => new Response(null,{status:429,headers:{"Retry-After":"60"}}));
  await assert.rejects(scan().getCoins("b"),HttpResponseError);
  fetch.mock.mockImplementation(async () => new Response(null,{status:503}));
  const interrupted = assert.rejects(scan().getCoins("c"),{name:"AbortError"});
  await flush();
  controller.abort();
  await interrupted;
  assert.equal(fetch.mock.callCount(),3);
});
