import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { commands } from "./commands.ts";
import { mcp } from "./mcp.ts";

const versionKey = "io.modelcontextprotocol/protocolVersion";
const capabilitiesKey = "io.modelcontextprotocol/clientCapabilities";
const _meta = { [versionKey]: "2026-07-28", [capabilitiesKey]: {} };
const request = (id: string | number | undefined, method: string, params = {}) =>
  ({ jsonrpc: "2.0", id, method, params: { _meta, ...params } });
const call = (id: number | undefined, name: string, args?: unknown) =>
  request(id, "tools/call", { name, arguments: args });

async function exchange(messages: unknown[], run?: Parameters<typeof mcp>[0]) {
  const bytes = Buffer.concat(messages.map(message => Buffer.isBuffer(message) ? message :
    Buffer.from(typeof message === "string" ? message : JSON.stringify(message) + "\n")));
  // Split multi-byte characters and allow several requests in a single chunk.
  const split = Math.max(1, bytes.indexOf("円") + 1);
  let output = "";
  const unexpected: string[] = [];
  await mcp(run ?? (async op => unexpected.push(op)), Readable.from([bytes.subarray(0, split), bytes.subarray(split)], { objectMode: false }),
    new Writable({ write(data, _, done) { output += data.toString(); done(); } }));
  assert.deepEqual(unexpected, []);
  return output ? output.trimEnd().split("\n").map(line => JSON.parse(line)) : [];
}

test("tools/list needs no handshake and discovery advertises only the supported version", async () => {
  const [list, discovery] = await exchange([request("a", "tools/list"), request(0, "server/discover")]);
  assert.deepEqual(discovery.result.supportedVersions, ["2026-07-28"]);
  assert.deepEqual(discovery.result.capabilities, { tools: {} });
  for (const { result } of [list, discovery]) {
    assert.equal(result.resultType, "complete");
    assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "arket-cli");
  }
  assert.equal(list.id, "a");
  const allowed = commands.filter(c => !c.local);
  assert.equal(list.result.tools.length, allowed.length);
  const names = new Set(list.result.tools.map((tool: { name: string }) => tool.name));
  for (const suffix of ["balance", "history", "receive", "send", "payment", "lightning_receive", "lightning_lnurl",
    "lightning_pay", "lightning_status", "bitcoin_receive", "bitcoin_convert", "bitcoin_withdraw", "bitcoin_status"])
    assert.ok(names.has("arket_" + suffix), suffix);
  for (const [i, { name, inputSchema, annotations }] of list.result.tools.entries()) {
    const command = allowed[i];
    assert.equal(name, "arket_" + command.name.replaceAll(".", "_"));
    assert.equal(annotations.readOnlyHint, !command.effect);
    assert.equal(annotations.destructiveHint, !!command.effect);
    assert.equal(inputSchema.additionalProperties, false);
    assert.deepEqual(inputSchema.required, command.required);
    assert.equal("approval" in inputSchema.properties, !!command.effect);
    assert.doesNotMatch(JSON.stringify(Object.keys(inputSchema.properties)), /password|phrase|secret|confirm/i);
  }
});

test("every request must declare the supported version and client capabilities", async () => {
  const invoke = (id: number, metadata?: unknown) => request(id, "tools/call", { _meta: metadata, name: "arket_balance" });
  const [unsupported, ...replies] = await exchange([
    invoke(0, { ..._meta, [versionKey]: "unsupported" }), invoke(1), invoke(2, { [versionKey]: "2026-07-28" }),
    invoke(3, { [capabilitiesKey]: {} }), invoke(4, { ..._meta, [capabilitiesKey]: [] }),
    invoke(5, { ..._meta, "io.modelcontextprotocol/clientInfo": {} }),
  ]);
  assert.equal(unsupported.error.code, -32022);
  assert.deepEqual(unsupported.error.data, { requested: "unsupported", supported: ["2026-07-28"] });
  for (const reply of replies) assert.equal(reply.error.code, -32602);
});

test("malformed frames, notifications, batches and incomplete lines cannot run tools", async () => {
  const invalidUtf8 = Buffer.from(JSON.stringify(call(1, "arket_trade_release", { id: "x" })) + "\n");
  invalidUtf8[invalidUtf8.lastIndexOf("x")] = 255;
  const replies = await exchange([
    "{\n", invalidUtf8, [call(1, "arket_balance")], { ...call(2, "arket_balance"), result: {} },
    { ...call(3, "arket_balance"), id: null }, call(0.5, "arket_balance"), call(4, "arket_balance", []),
    request(5, "tools/call", { name: "arket_balance", confirm: "true" }), request(6, "unknown"),
    call(undefined, "arket_balance"), JSON.stringify(call(7, "arket_balance")),
  ]);
  assert.deepEqual(replies.map(reply => reply.error.code),
    [-32700, -32700, -32600, -32600, -32600, -32600, -32602, -32602, -32601]);
  assert.equal("id" in replies[0], false);
  assert.equal(replies[3].id, 2);
});

test("local commands, secrets and invalid arguments never reach the wallet", async () => {
  const replies = await exchange([
    call(1, "arket_wallet_import"), call(2, "arket_wallet_unlock"), call(3, "arket_wallet_switch"),
    call(4, "arket_trade_release", { id: "a", confirm: "true" }),
    call(5, "arket_trade_release", { id: "a", approval: true }),
    call(6, "arket_trade_release"), call(7, "arket_balance", { password: "not-to-be-echoed" }),
    call(8, "arket_balance", JSON.parse('{"__proto__":{"confirm":"true"}}')),
    call(9, "arket_balance", { approval: "invalid" }), call(10, "arket_trade_release", { id: " " }),
  ]);
  assert.equal(replies.length, 10);
  for (const reply of replies.slice(0, 3)) assert.equal(reply.error.code, -32602);
  for (const reply of replies.slice(3)) assert.equal(reply.result.isError, true);
  assert.doesNotMatch(JSON.stringify(replies), /not-to-be-echoed/);
});

test("review, approval and execution errors run serially", async () => {
  let pending = false;
  const calls: unknown[] = [];
  const data = { id: "円" };
  const [review, executed, failed] = await exchange([
    call(1, "arket_trade_release", data),
    call(2, "arket_trade_release", { ...data, approval: "example" }), call(3, "arket_balance"),
  ], async (op, args) => {
    assert.equal(pending, false);
    pending = true;
    calls.push([op, args]);
    await setImmediate();
    pending = false;
    if (op === "balance") throw new Error("Wallet locked.");
    return args.approval ? { done: true } : { review: data, approval: "example" };
  });
  assert.deepEqual(calls, [["trade.release", data], ["trade.release", { ...data, approval: "example" }], ["balance", {}]]);
  assert.deepEqual(review.result.structuredContent, { review: data, approval: "example" });
  assert.deepEqual(JSON.parse(review.result.content[0].text), review.result.structuredContent);
  assert.equal(executed.result.structuredContent.done, true);
  assert.equal(failed.result.resultType, "complete");
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, "Wallet locked.");
});

test("cancellation skips queued calls and suppresses replies for in-flight calls", async () => {
  const cancel = (requestId: number) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  const input = new PassThrough(), output = new PassThrough();
  const calls: string[] = [];
  input.write(JSON.stringify(call(1, "arket_balance")) + "\n");
  await mcp(async op => {
    calls.push(op);
    if (op === "balance") {
      for (const message of [call(2, "arket_trade_release", { id: "a" }), cancel(2), cancel(1), call(2, "arket_history")])
        input.write(JSON.stringify(message) + "\n");
      input.end();
      await setImmediate();
    }
    return [];
  }, input, output);
  assert.deepEqual(calls, ["balance", "history"]);
  const response = JSON.parse(output.read().toString());
  assert.equal(response.id, 2);
  assert.deepEqual(response.result.structuredContent, []);
});
