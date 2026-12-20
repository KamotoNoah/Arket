import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import test from "node:test";
import {runInNewContext} from "node:vm";

const source = readFileSync(new URL("../native/tests/route/probe.js", import.meta.url), "utf8");

// Drive the real worker with separate callbacks for opening, receiving a
// frame, and losing the connection. No clock sleeps or external services.
async function run(phase, {fetch, socket, constructorError} = {}) {
  let message;
  const worker = {
    TypeError,
    fetch: fetch ?? (() => Promise.reject(new TypeError("Failed to fetch"))),
    WebSocket: class {
      constructor() {
        if (constructorError) throw constructorError;
        queueMicrotask(() => socket ? socket(this) : this.onerror());
      }
      close() {}
    },
    setTimeout: callback => setImmediate(callback),
    clearTimeout: clearImmediate,
    postMessage: data => { message = data; },
  };
  runInNewContext(source, worker);
  await worker.onmessage({data: phase});
  assert.equal(message.phase, phase);
  return message;
}

test("cut waits for both live transports, then requires both to break and a valid acknowledgement", async () => {
  for (const outcome of ["reset", "truncated", "complete", "ws", "cut", "hang"]) {
    let controller, ws;
    const calls = [];
    const result = await run("proxied", {
      socket(connection) {
        ws = connection;
        calls.push("frame");
        ws.onmessage({data: "ok"});
      },
      async fetch(url) {
        if (url.endsWith("/proxied/http")) {
          return {status: 200, headers: new Headers({"Content-Length": "2"}), body: new ReadableStream({
            start(c) { controller = c; },
            pull(c) {
              if (!calls.includes("prefix")) {
                calls.push("prefix");
                c.enqueue(new Uint8Array([120]));
              }
            },
          })};
        }
        calls.push(new URL(url).pathname);
        if (outcome === "complete") controller.enqueue(new Uint8Array([120]));
        if (outcome === "complete" || outcome === "truncated") controller.close();
        else controller.error(new TypeError("network error"));
        if (outcome !== "hang") ws.onclose({code: outcome === "ws" ? 1000 : 1006});
        return {status: 200, text: async () => outcome === "cut" ? "bad" : "cut"};
      },
    });
    assert.deepEqual(calls.slice(0, 2).sort(), ["frame", "prefix"]);
    assert.deepEqual(calls.slice(2), ["/cut"]);
    if (["reset", "truncated"].includes(outcome)) assert.equal(result.ok, true);
    else assert.ok(result.error, outcome);
  }
});

test("fresh interrupted requests require transport errors, never a bad response or a watchdog", async () => {
  assert.equal((await run("interrupted")).ok, true);
  for (const [options, expected] of [
    [{fetch() { throw new TypeError("bad call"); }}, /bad call/],
    [{fetch: async () => { throw new Error("bug"); }}, /bug/],
    [{fetch: async () => { throw new DOMException("slow", "TimeoutError"); }}, /slow/],
    [{fetch: async () => ({status: 500, text: async () => "wrong"})}, /HTTP answered/],
    [{fetch: () => new Promise(() => {})}, /deadline/],
    [{constructorError: new Error("invalid socket")}, /invalid socket/],
    [{socket: ws => ws.onopen()}, /opened/],
    [{socket: ws => ws.onmessage({data: "wrong"})}, /frame/],
    [{socket: ws => ws.onclose({code: 1000})}, /close/],
    [{socket() {}}, /deadline/],
  ]) {
    const result = await run("interrupted", options);
    assert.match(result.error, expected);
    assert.equal(result.ok, undefined);
  }
});

test("an early socket failure or a broken recovery never succeeds", async () => {
  const ok = {status: 200, text: async () => "ok"};
  const socket = ws => ws.onmessage({data: "ok"});
  assert.match((await run("proxied", {fetch: () => new Promise(() => {})})).error, /before cut/);
  assert.match((await run("recovered", {fetch: async () => ok})).error, /WebSocket/);
  assert.match((await run("recovered", {socket, fetch: async () => ({...ok, text: async () => "bad"})})).error, /body/);
  assert.equal((await run("recovered", {socket, fetch: async () => ok})).ok, true);
});
