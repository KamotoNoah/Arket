import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {runInNewContext} from "node:vm";
import {IDBFactory, IDBObjectStore} from "fake-indexeddb";

const page = readFileSync(new URL("../native/tests/route/page.js", import.meta.url), "utf8");

// Each launch gets a new JS context. Model a WebView killed before it flushes
// localStorage, leaving the old Tor selection visible in the Direct process.
function fixture({ios = false} = {}) {
  const indexedDB = ios ? undefined : new IDBFactory();
  const storage = new Map();
  const localStorage = ios ? {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } : {getItem: () => "tor", setItem() {}};
  return async (route, {status = "running", fail, marker = route === "tor", onion} = {}) => {
    const calls = [];
    const invoke = async (command, args) => {
      if (command === "connection_choice")
        return {saved: route, status, processRoute: status === "running" ? route : null};
      if (command === "onion_relay") {
        calls.push("onion " + args.request.op);
        return onion(args.request);
      }
      assert.equal(command, "set_connection");
      calls.push("switch " + args.choice);
    };
    await runInNewContext(page, {
      indexedDB, localStorage, setTimeout, clearTimeout, document: {},
      location: {pathname: status === "running" ? (ios ? "/index.html" : "/") : "/connection.html"},
      window: {__TAURI__: {core: {invoke}}, arketTorRoute: marker, arketMobileShell: ios,
        routeWebViewOnly: !onion,
        reportRouteError: (error, stage) => calls.push("failed " + stage + " " + error.message)},
      console: {error() {}},
      Worker: class {
        postMessage(phase) {
          calls.push(phase);
          this.onmessage({data: phase === fail ? {phase, error: "probe failed"} : {phase, ok: true}});
        }
      },
      fetch: async url => {
        if (url === "/service.json") return {json: async () => ({torRelays: ["ws://fixture.onion/relay"]})};
        calls.push(new URL(url).pathname);
      }
    });
    return calls;
  };
}

test("native shells require a real onion exchange and both post-cut refusals", async () => {
  for (const ios of [false, true]) {
    const launch = fixture({ios});
    const direct = {onion: () => { throw new Error("Open the Tor wallet first."); }};
    assert.deepEqual(await launch("direct", direct), ["onion open", "direct", "switch tor"]);
    for (const fault of ["frame", "still open", "reopen", "unrelated", undefined]) {
      let opened = false, received = false;
      const calls = await launch("tor", {onion: ({op, id, url, purpose, text}) => {
        assert.equal(id, "fixture");
        if (op === "open") {
          assert.equal(url, "ws://fixture.onion/relay");
          assert.equal(purpose, "coordinator");
          if (opened && fault !== "reopen") throw "Tor connection failed.";
          opened = true;
        } else if (op === "send") {
          assert.equal(text, '["REQ","probe",{}]');
        } else if (op === "receive") {
          if (received && fault !== "still open") {
            throw new Error(fault === "unrelated" ? "bridge unavailable" : "Onion relay closed.");
          }
          received = true;
          return [fault === "frame" ? "wrong" : '["EOSE","probe"]'];
        } else assert.equal(op, "close");
      }});
      if (fault) {
        assert.match(calls.at(-1), /^failed /);
        assert.deepEqual(await launch("direct", direct), ["onion open", "direct", "switch tor"]);
      } else {
        assert.deepEqual(calls, ["onion open", "onion send", "onion receive", "onion receive",
          "proxied", "onion close", "onion open", "interrupted", "switch direct"]);
        assert.deepEqual(await launch("direct", direct), ["onion open", "recovered", "/finished"]);
      }
    }
    for (const onion of [() => {}, () => { throw new Error("bridge unavailable"); }]) {
      assert.match((await launch("direct", {onion})).at(-1), /^failed Direct onion guard/);
    }
  }
});

test("the native route drives probes and only the post-interruption Direct launch finishes", async () => {
  const launch = fixture();
  assert.deepEqual(await launch(null, {status: "first"}), ["switch direct"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
  // iOS shows the startup screen again with Tor already selected.
  assert.deepEqual(await launch("tor", {status: "starting"}), ["switch tor"]);
  assert.deepEqual(await launch("tor"), ["proxied", "interrupted", "switch direct"]);
  assert.deepEqual(await launch("direct"), ["recovered", "/finished"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
});

test("iOS replaces WebViews without IndexedDB and consumes only a completed interruption once", async () => {
  const launch = fixture({ios: true});
  assert.deepEqual(await launch(null, {status: "first"}), ["switch direct"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
  assert.deepEqual(await launch("tor", {status: "starting"}), ["switch tor"]);
  assert.deepEqual(await launch("tor", {fail: "interrupted"}),
    ["proxied", "interrupted", "failed interrupted probe failed"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
  assert.deepEqual(await launch("tor"), ["proxied", "interrupted", "switch direct"]);
  assert.deepEqual(await launch("direct"), ["recovered", "/finished"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
});

test("a mismatch or any failed worker phase cannot report completion", async () => {
  const launch = fixture();
  assert.match((await launch("direct", {marker: true}))[0], /^failed connection Wallet route/);
  assert.match((await launch("tor", {status: "offline"}))[0], /^failed connection Unexpected connection/);
  for (const fail of ["proxied", "interrupted"]) {
    const calls = await launch("tor", {fail});
    assert.equal(calls.at(-1), "failed " + fail + " probe failed");
    assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
  }
  await launch("tor");
  assert.deepEqual(await launch("direct", {fail: "recovered"}), ["recovered", "failed recovered probe failed"]);
  assert.deepEqual(await launch("direct", {fail: "direct"}), ["direct", "failed direct probe failed"]);
});

test("an aborted result write cannot trigger a Direct restart", async t => {
  const launch = fixture();
  t.mock.method(IDBObjectStore.prototype, "put", function () {
    this.transaction.abort();
  });
  const calls = await launch("tor");
  assert.deepEqual(calls, ["proxied", "interrupted", "failed save interruption Interruption result was not committed"]);
  assert.deepEqual(await launch("direct"), ["direct", "switch tor"]);
});
