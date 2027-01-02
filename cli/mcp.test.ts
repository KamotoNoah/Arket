import assert from "node:assert/strict";
import { PassThrough, Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { commands } from "./commands.ts";
import { mcp } from "./mcp.ts";
import { CommandError } from "./errors.ts";

const versionKey = "io.modelcontextprotocol/protocolVersion";
const capabilitiesKey = "io.modelcontextprotocol/clientCapabilities";
const _meta = { [versionKey]: "2026-07-28", [capabilitiesKey]: {} };
const request = (id: string | number | undefined, method: string, params = {}) =>
  ({ jsonrpc: "2.0", id, method, params: { _meta, ...params } });
const call = (id: number | undefined, name: string, args?: unknown) =>
  request(id, "tools/call", { name, arguments: args });
const cancel = (requestId: number) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });

const privateAccess = {wallet:"test",passwordFd:3};
const actions = {...privateAccess,allowActions:true};
function barrier() {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  return { blocked, release };
}

async function exchange(messages: unknown[], run?: Parameters<typeof mcp>[0], access: Parameters<typeof mcp>[1] = actions) {
  const bytes = Buffer.concat(messages.map(message => Buffer.isBuffer(message) ? message :
    Buffer.from(typeof message === "string" ? message : JSON.stringify(message) + "\n")));
  // Split multi-byte characters and allow several requests in a single chunk.
  const split = Math.max(1, bytes.indexOf("円") + 1);
  let output = "";
  const unexpected: string[] = [];
  await mcp(run ?? (async op => unexpected.push(op)), access, Readable.from([bytes.subarray(0, split), bytes.subarray(split)], { objectMode: false }),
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
    if (op === "balance") throw new CommandError("WALLET_LOCKED", "Wallet locked.");
    return args.approval ? { done: true } : { review: data, approval: "example" };
  });
  assert.deepEqual(calls, [["trade.release", data], ["trade.release", { ...data, approval: "example" }], ["balance", {}]]);
  assert.deepEqual(review.result.structuredContent, { review: data, approval: "example" });
  assert.deepEqual(review.result.content, []);
  assert.equal(executed.result.structuredContent.done, true);
  assert.equal(failed.result.resultType, "complete");
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, "Wallet locked.");
  assert.equal(failed.result.structuredContent.code, "WALLET_LOCKED");
});

test("cancellation skips queued calls and suppresses replies for in-flight calls", async () => {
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
  }, actions, input, output);
  assert.deepEqual(calls, ["balance", "history"]);
  const response = JSON.parse(output.read().toString());
  assert.equal(response.id, 2);
  assert.deepEqual(response.result.structuredContent, []);
});

test("cancelling private trade waits frees the wallet and preserves reused request IDs", { timeout: 5000 }, async () => {
  const input = new PassThrough(), output = new PassThrough();
  const started = barrier();
  const calls: string[] = [];
  const server = mcp(async (op, args, signal) => {
    if (op !== "trade.wait") {
      calls.push(op);
      assert.equal(signal, undefined);
      return { op };
    }
    calls.push(args.id);
    started.release();
    assert.ok(signal);
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    calls.push("aborted");
    signal.throwIfAborted();
  }, privateAccess, input, output);
  input.write(JSON.stringify(call(1, "arket_trade_wait", { id: "running" })) + "\n");
  await started.blocked;
  input.end([
    call(2, "arket_trade_wait", { id: "queued" }), cancel(2), cancel(1), call(1, "arket_balance"),
  ].map(frame => JSON.stringify(frame) + "\n").join(""));
  await server;
  assert.deepEqual(calls, ["running", "aborted", "balance"]);
  const response = JSON.parse(output.read().toString());
  assert.equal(response.id, 1);
  assert.deepEqual(response.result.structuredContent, { op: "balance" });
});

test("losing MCP output interrupts a trade wait during the EOF drain", { timeout: 5000 }, async () => {
  const input = new PassThrough(), output = new PassThrough();
  const started = barrier();
  let waiting: AbortSignal | undefined;
  const server = mcp(async (_op, _args, signal) => {
    waiting = signal;
    started.release();
    await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
  }, privateAccess, input, output);
  const stopped = assert.rejects(server, /MCP output closed/);
  input.end(JSON.stringify(call(1, "arket_trade_wait", { id: "t" })) + "\n");
  await started.blocked;
  await setImmediate();
  assert.equal(waiting?.aborted, false);
  output.destroy();
  await stopped;
  assert.equal(waiting?.aborted, true);
});

test("public, locked, preview and action sessions only advertise usable tools and parameters", async () => {
  const list = async (access: Parameters<typeof mcp>[1]) =>
    (await exchange([request(1, "tools/list")], undefined, access))[0].result.tools;
  const publicTools = ["arket_wallet_list", "arket_book", "arket_market_policy", "arket_offer_show"];
  assert.deepEqual((await list({})).map((t: {name: string}) => t.name), publicTools);
  assert.deepEqual((await list({wallet:"test"})).map((t: {name: string}) => t.name),
    ["arket_wallet_list", "arket_wallet_status", ...publicTools.slice(1)]);
  const [denied] = await exchange([call(1, "arket_balance")], undefined, {});
  assert.equal(denied.error.code,-32602);
  // Building an action-enabled catalog must not change the next session.
  await list(actions);
  const preview = await list(privateAccess);
  const publish = preview.find((t: {name: string}) => t.name === "arket_offer_publish");
  assert.deepEqual(publish.inputSchema.properties.automatic.enum,["true","false"]);
  assert.match(publish.inputSchema.properties.automatic.description,/By default.*pair a buyer’s deposit.*fund a fixed sale.*offline.*false for manual/);
  assert.deepEqual(publish.inputSchema.required,["id"]);
  assert.equal("autoPairLimitSats" in publish.inputSchema.properties,false);
  const escrow = preview.find((t: {name: string}) => t.name === "arket_trade_escrow");
  assert.equal(escrow.annotations.readOnlyHint,true);
  assert.equal("approval" in escrow.inputSchema.properties,false);
  for(const name of ["arket_offer_take","arket_trade_lock"]){
    const command=preview.find((t:{name:string})=>t.name===name);
    assert.match(command.inputSchema.properties.instructions.description,/Seller only/);
  }
  const wait = preview.find((t: {name: string}) => t.name === "arket_trade_wait");
  assert.equal(wait.annotations.readOnlyHint, true);
  assert.equal("approval" in wait.inputSchema.properties, false);
  const send = preview.find((t: {name: string}) => t.name === "arket_send");
  assert.match(send.description, /Preview only/);
  assert.equal(send.annotations.destructiveHint,false);
  assert.equal("approval" in send.inputSchema.properties,false);
  const [bad] = await exchange([call(2,"arket_trade_release",{id:"t",approval:"invented"})],undefined,privateAccess);
  assert.equal(bad.result.structuredContent.code,"INVALID_ARGUMENT");
});

test("a blocked wallet or market read cannot stall discovery or other public reads", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const received: number[] = [], called: string[] = [];
  const { blocked, release } = barrier();
  output.on("data", line => received.push(JSON.parse(line.toString()).id));
  const server = mcp(async op => {
    called.push(op);
    if (op === "balance" || op === "book") await blocked;
    return {ok:true};
  }, privateAccess, input, output);
  for (const msg of [call(1,"arket_balance"),call(2,"arket_book"),call(3,"arket_history"),
                     request(4,"server/discover"),request(5,"tools/list"),call(6,"arket_market_policy")])
    input.write(JSON.stringify(msg)+"\n");
  try {
    await setImmediate();
    assert.deepEqual(received.slice().sort(),[4,5,6]);
    assert.ok(!called.includes("history"));
  } finally {
    release();
    input.end();
    await server;
  }
  assert.deepEqual(received.slice().sort(),[1,2,3,4,5,6]);
  assert.ok(received.indexOf(1)<received.indexOf(3));
});

test("a full queue still handles cancellation and discovery and rejects excess tools", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const { blocked, release } = barrier();
  const called: string[] = [];
  const replies = new Map();
  output.on("data", line => {
    const reply = JSON.parse(line.toString());
    replies.set(reply.id, reply);
  });
  const server = mcp(async op => {
    called.push(op);
    await blocked;
    return {};
  }, actions, input, output);
  const tradeRelease = (id: number) => call(id, "arket_trade_release", { id: "t", approval: "token" });
  input.end([
    ...Array.from({ length: 14 }, (_, id) => call(id, "arket_book")),
    call(14, "arket_balance"), tradeRelease(15), cancel(15),
    request(16, "server/discover"), request(17, "tools/list"), tradeRelease(18),
  ].map(frame => JSON.stringify(frame) + "\n").join(""));
  try {
    await setImmediate();
    assert.deepEqual(replies.get(16)?.result.supportedVersions, ["2026-07-28"]);
    assert.ok(replies.get(17)?.result.tools.length);
    assert.equal(replies.get(18)?.error.code, -32000);
  } finally {
    release();
    await server;
  }
  assert.deepEqual(called, [...Array(14).fill("book"), "balance"]);
  assert.equal(replies.has(15), false);
});

test("a slow discovery reply cannot let a queued action overtake a buffered cancellation", async () => {
  const input = new PassThrough();
  const { blocked, release } = barrier(), drain = barrier();
  const called: string[] = [];
  const output = new Writable({ write(_line, _, done) { drain.blocked.then(() => done()); } });
  const server = mcp(async op => {
    called.push(op);
    await blocked;
    return {};
  }, actions, input, output);
  input.write(JSON.stringify(call(0, "arket_balance")) + "\n");
  await setImmediate();
  input.write([
    ...Array.from({ length: 14 }, (_, id) => call(id + 1, "arket_book")),
    call(15, "arket_trade_release", { id: "t", approval: "token" }),
    request(16, "server/discover"),
  ].map(frame => JSON.stringify(frame) + "\n").join(""));
  await setImmediate();
  input.end(JSON.stringify(cancel(15)) + "\n");
  await setImmediate();
  release();
  await setImmediate();
  drain.release();
  await server;
  assert.deepEqual(called, ["balance", ...Array(14).fill("book")]);
});

test("a cancelled public read cannot claim a reused request ID", async () => {
  const { blocked, release } = barrier();
  const input = new PassThrough(), output = new PassThrough();
  const server = mcp(async op => {
    if (op === "book") await blocked;
    return {op};
  }, {}, input, output);
  input.write(JSON.stringify(call(4,"arket_book"))+"\n");
  await setImmediate();
  input.write(JSON.stringify(cancel(4))+"\n");
  input.end(JSON.stringify(call(4,"arket_market_policy"))+"\n");
  await setImmediate();
  release();
  await server;
  const response=JSON.parse(output.read().toString());
  assert.equal(response.id,4);
  assert.deepEqual(response.result.structuredContent,{op:"market.policy"});
});

test("a closed output drops queued actions even when a wallet call is still pending", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const calls: string[] = [];
  const { blocked, release } = barrier();
  const server = mcp(async op => {
    calls.push(op);
    await blocked;
    return {};
  }, actions, input, output);
  const stopped = assert.rejects(server,/MCP output closed/);
  input.write([call(1,"arket_balance"),call(2,"arket_trade_release",{id:"t",approval:"token"})]
    .map(m=>JSON.stringify(m)+"\n").join(""));
  await setImmediate();
  output.destroy();
  await setImmediate();
  release();
  await stopped;
  await setImmediate();
  assert.deepEqual(calls,["balance"]);
});

test("backpressure bounds outstanding reads and flushes every complete response", async () => {
  const ids: number[] = [];
  const output = new Writable({highWaterMark:1,write(line,_,done){
    ids.push(JSON.parse(line.toString()).id);
    setImmediate().then(() => done());
  }});
  const count=60;
  const bytes=Array.from({length:count},(_,id)=>JSON.stringify(call(id,"arket_book"))+"\n").join("");
  let outstanding=0,peak=0;
  await mcp(async()=>{
    peak=Math.max(peak,++outstanding);
    await setImmediate();
    outstanding--;
    return {items:[]};
  },{},Readable.from([bytes]),output);
  assert.ok(peak>1&&peak<=16);
  assert.deepEqual(ids.sort((a,b)=>a-b),Array.from({length:count},(_,i)=>i));
});

test("the byte limit applies across chunks and an oversized request cannot consume the next line", async()=>{
  const limit=1024*1024;
  const discovery=JSON.stringify(request(1,"server/discover"));
  const balance=JSON.stringify(call(2,"arket_balance"));
  const line=Buffer.from(discovery.padEnd(limit));
  const chunks=[
    line.subarray(0,137),line.subarray(137),Buffer.from("\n"),
    Buffer.alloc(limit-1,32),Buffer.from("円"),Buffer.from(balance+"\n"),
    Buffer.from(" ".repeat(limit+1)+balance+"\n"+JSON.stringify(request(3,"server/discover"))+"\n"),
    Buffer.alloc(limit+1,32),Buffer.from(balance),
  ];
  const replies:{id?:number;result?:unknown;error?:{code:number;message:string}}[]=[];
  const calls:string[]=[];
  await mcp(async op=>calls.push(op), actions, Readable.from(chunks),new Writable({
    write(data,_,done){replies.push(JSON.parse(data.toString()));done();}
  }));
  assert.deepEqual(calls,[]);
  assert.deepEqual(replies.filter(r=>r.result).map(r=>r.id),[1,3]);
  const errors=replies.filter(r=>r.error);
  assert.equal(errors.length,2);
  for(const reply of errors){
    assert.equal(reply.error!.code,-32600);
    assert.match(reply.error!.message,/1 MiB/);
    assert.equal("id" in reply,false);
  }
});
