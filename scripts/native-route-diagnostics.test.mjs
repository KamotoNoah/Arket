import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {runInNewContext} from "node:vm";

const source = name => readFileSync(new URL("../native/tests/route/" + name, import.meta.url), "utf8");

function fixture() {
  const handlers = {};
  const window = {addEventListener(name, handler) { handlers[name] = handler; }};
  const document = {title: "Arket route regression"};
  runInNewContext(source("diagnostics.js"), {window, document});
  return {window, document, handlers};
}

test("a broken native bridge reports the phase without fetching a diagnostic URL", async () => {
  const {window, document} = fixture();
  const calls = [];
  window.__TAURI__ = {core: {invoke: async () => { throw new Error("Bridge unavailable"); }}};
  await runInNewContext(source("page.js"), {
    window, document, setTimeout, clearTimeout, console: {error() {}}, fetch: url => calls.push(url),
  });
  assert.equal(document.title, "ARKET_ROUTE_ERROR connection: Bridge unavailable");
  assert.deepEqual(calls, []);
});

test("the page reports a silent worker even before its own timer can start", async () => {
  const {window, document} = fixture();
  let expire, posted;
  window.arketMobileShell = true;
  window.__TAURI__ = {core: {async invoke(name) {
    if (name === "connection_choice") return {status: "running", processRoute: "direct"};
    assert.equal(name, "onion_relay");
    throw new Error("Open the Tor wallet first.");
  }}};
  runInNewContext(source("page.js"), {
    window, document, location: {pathname: "/index.html"},
    fetch: async url => {
      assert.equal(url, "/service.json");
      return {json: async () => ({torRelays: ["ws://fixture.onion/relay"]})};
    },
    localStorage: {getItem: () => null, removeItem() {}},
    setTimeout: callback => { expire = callback; }, clearTimeout() {},
    Worker: class { postMessage(phase) { posted = phase; } },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(posted, "direct");
  expire();
  assert.equal(document.title, "ARKET_ROUTE_ERROR direct: Page deadline exceeded");
});

test("script and promise errors preserve the first bounded, single-line diagnostic", () => {
  const {document, handlers} = fixture();
  handlers.error({target: {tagName: "SCRIPT", src: "/page.js"}});
  handlers.unhandledrejection({reason: "later error"});
  assert.equal(document.title, "ARKET_ROUTE_ERROR script load: /page.js");

  const next = fixture();
  next.handlers.unhandledrejection({reason: new Error("A\r\nB\x00" + "C".repeat(4096))});
  assert.match(next.document.title, /^ARKET_ROUTE_ERROR promise: A B C+$/);
  assert.equal(next.document.title.length, "ARKET_ROUTE_ERROR ".length + 768);
});
