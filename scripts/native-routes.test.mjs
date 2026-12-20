import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {runInNewContext} from "node:vm";
import {IDBFactory, IDBObjectStore} from "fake-indexeddb";

const page = readFileSync(new URL("../native/tests/route/page.js", import.meta.url), "utf8");

// Each launch gets a new JS context. Model a WebView killed before it flushes
// localStorage, leaving the old Tor selection visible in the Direct process.
function fixture() {
  const indexedDB = new IDBFactory();
  return async (route, {status = "running", interrupted = [false, false], marker = route === "tor"} = {}) => {
    const calls = [];
    const invoke = async (command, args) => {
      if (command === "connection_choice")
        return {saved: route, status, processRoute: status === "running" ? route : null};
      assert.equal(command, "set_connection");
      calls.push("switch " + args.choice);
    };
    await runInNewContext(page, {
      indexedDB, document: {}, location: {pathname: status === "running" ? "/" : "/connection.html"},
      window: {__TAURI__: {core: {invoke}}, arketTorRoute: marker},
      localStorage: {getItem: () => "tor", setItem() {}},
      console: {error: e => calls.push("failed " + e.message)},
      Worker: class {
        postMessage(phase) {
          calls.push(phase);
          this.onmessage({data: phase === "interrupted" ? interrupted : [true, true]});
        }
      },
      fetch: async url => {
        calls.push(new URL(url).pathname);
        return {text: async () => "cut"};
      }
    });
    return calls;
  };
}

test("the native route drives probes and only the post-interruption Direct launch finishes", async () => {
  const launch = fixture();
  assert.deepEqual(await launch(null, {status: "first"}), ["switch direct"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
  // iOS shows the startup screen again with Tor already selected.
  assert.deepEqual(await launch("tor", {status: "starting"}), ["switch tor"]);
  assert.deepEqual(await launch("tor"), ["proxied", "/cut", "interrupted", "switch direct"]);
  assert.deepEqual(await launch("direct"), ["/finished"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
});

test("neither a route mismatch nor one working transport after the cut can report completion", async () => {
  const launch = fixture();
  assert.match((await launch("direct", {marker: true}))[0], /^failed Wallet route/);
  assert.match((await launch("tor", {status: "offline"}))[0], /^failed Unexpected connection/);
  for (const interrupted of [[true, false], [false, true]]) {
    const calls = await launch("tor", {interrupted});
    assert.deepEqual(calls.slice(0, 3), ["proxied", "/cut", "interrupted"]);
    assert.match(calls.at(-1), /^failed interrupted/);
    assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
  }
});

test("an aborted result write cannot trigger a Direct restart", async t => {
  const launch = fixture();
  t.mock.method(IDBObjectStore.prototype, "put", function () {
    this.transaction.abort();
  });
  const calls = await launch("tor");
  assert.deepEqual(calls, ["proxied", "/cut", "interrupted", "failed Interruption result was not committed"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
});
