import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWebProxyPreview, parseWebRelease, releaseDescriptor, verifyRelayDeployment } from "./release.ts";

for (const [network, coin, prefix, other] of [
  ["mainnet", 0, "xpub", "tpub"],
  ["mutinynet", 1, "tpub", "xpub"],
] as const) {
  test(`${network} pins loopback relay routes to the deployment`, () => {
    const identity={network,coordinator:"test",service:"ab".repeat(32)};
    const web={...identity,origin:"https://localhost:9443"};
    const native={...identity,relays:["ws://127.0.0.1:9210","wss://localhost:9443/native"]};
    verifyRelayDeployment(new URL("wss://localhost:9443/relay"),web);
    verifyRelayDeployment(new URL("wss://localhost:9443/recovery-relay"),web);
    verifyRelayDeployment(new URL("ws://127.0.0.1:9210/"),native);
    verifyRelayDeployment(new URL("wss://localhost:9443/native"),native);
    assert.throws(()=>verifyRelayDeployment(new URL("wss://localhost:9443/relay"),native), /deployment/);
    for(const raw of ["wss://localhost:9443/other","wss://localhost:9443/recovery-relay?other","wss://localhost:9444/recovery-relay","ws://127.0.0.1:9211","ws://[::1]:9210","wss://127.1.2.3","wss://localhost."]){
      const url=new URL(raw);
      verifyRelayDeployment(url,null);
      for(const pin of [native,web])assert.throws(()=>verifyRelayDeployment(url,pin), /deployment/);
    }
    verifyRelayDeployment(new URL("wss://relay.example:9210"),web);
  });

  test(`${network} browser releases reject foreign treasury branches`, () => {
    const parse = (treasuryDescriptor?: unknown) => parseWebRelease(JSON.stringify({
      network, coordinator: "test", service: "ab".repeat(32), origin: "https://market.example", treasuryDescriptor,
    }));
    const branch = (index: number, key: string) => `tr([01234567/86'/${index}'/0']${key}ABC/0/*)`;
    assert.equal(parse().treasuryDescriptor, undefined);
    const pin = branch(coin, prefix);
    assert.equal(parse(pin).treasuryDescriptor, pin);
    for (const bad of [branch(1 - coin, prefix), branch(coin, other), [pin], null])
      assert.throws(() => parse(bad), /Invalid public treasury descriptor/);
  });
}

test("pinned startup checks usable, distinct relay routes before opening a wallet", async t => {
  const pin = {origin: "https://wallet.example", network: "mutinynet" as const, coordinator: "test", service: "ab".repeat(32)};
  const relay = "wss://relay.example";
  let data: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(data));
  for (const relays of [
    [], ["/relay", "wss://wallet.example/relay"], [relay, relay + ":443/"],
    [relay + "/pub/", relay + "/pub"], ["ws://localhost:8196"], ["wss://"],
    ["wss://127.0.0.1:8196"], ["wss://reader@relay.example"], ["wss://relay.example:0"],
    ["wss://relay.example:"], ["wss://@relay.example"], [relay + "/%"], [relay + "/\0"],
    [relay, "wss://relay.example."], [relay + "/#"], [relay + "/?auth"], [relay + "/#route"], [relay + "/ "],
  ]) {
    data = {...pin, relays};
    await assert.rejects(releaseDescriptor(pin.origin, pin), /relay/i, JSON.stringify(relays));
  }
  for (const expirationRelays of ["bad", [relay, relay], ["wss://other.example"]]) {
    data = {...pin, relays: [relay], expirationRelays};
    await assert.rejects(releaseDescriptor(pin.origin, pin), /relay/i);
  }
  data = {...pin, relays: ["/relay", "wss://wallet.example/recovery-relay", relay], expirationRelays: ["/relay", relay]};
  assert.deepEqual(await releaseDescriptor(pin.origin, pin), data);
});

test("coordinator reads distinguish timeout, offline and unreadable data", async t => {
  const pin = {origin: "https://wallet.example", network: "mutinynet" as const, coordinator: "test", service: "ab".repeat(32)};
  let failure: Error | undefined = new DOMException("aborted", "TimeoutError");
  t.mock.method(globalThis, "fetch", async () => {
    if (failure) throw failure;
    return new Response("<html>offline</html>");
  });
  await assert.rejects(releaseDescriptor(pin.origin, pin), /timed out/);
  failure = new TypeError("fetch failed");
  await assert.rejects(releaseDescriptor(pin.origin, pin), /connection/i);
  failure = undefined;
  await assert.rejects(releaseDescriptor(pin.origin, pin), /invalid|unreadable/i);
});

test("verified startup needs a relay usable on the browser's current route", async t => {
  const identity = {network: "mutinynet" as const, coordinator: "test", service: "ab".repeat(32)};
  const onion = "a".repeat(56) + ".onion";
  const clearnet = "wss://relay.example/", hidden = "wss://" + onion + "/relay";
  let relays: string[] = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({...identity,relays}));
  for (const [origin, other] of [["https://wallet.example", hidden], ["https://" + onion, clearnet]]) {
    const pin = {...identity, origin};
    relays = [other];
    await assert.rejects(releaseDescriptor(origin, pin), /relay/i);
    relays = [other, "/relay"];
    assert.deepEqual((await releaseDescriptor(origin, pin)).relays, relays);
  }
});

test("packaged identity retains only the validated public fields", () => {
  const pin = {origin: "https://wallet.example", network: "mutinynet", coordinator: "test", service: "ab".repeat(32)};
  const raw = JSON.stringify({...pin, Origin: "https://other.example", unused: "not part of the release"});
  assert.deepEqual(JSON.parse(JSON.stringify(parseWebRelease(raw))), pin);
  for (const origin of [pin.origin+":0", "invalid", pin.origin+"/", null])
    assert.throws(() => parseWebRelease(JSON.stringify({...pin, origin})), /Invalid ARKET_WEB_RELEASE/);
  for (const parse of [parseWebRelease, parseWebProxyPreview]) {
    assert.throws(() => parse("invalid configuration"), error =>
      error instanceof Error && error.message.includes("ARKET_") && !error.message.includes("invalid configuration"));
  }
});

test("Mutinynet proxy previews retain the public treasury account and reject foreign ones", () => {
  const identity = {network: "mutinynet", coordinator: "test", service: "34".repeat(32)};
  const treasuryDescriptor = "tr([01234567/86'/1'/0']tpubABC/0/*)";
  const parse = (value: string) => parseWebProxyPreview(JSON.stringify({...identity, treasuryDescriptor: value}));
  assert.equal(parse(treasuryDescriptor).treasuryDescriptor, treasuryDescriptor);
  assert.throws(() => parse(treasuryDescriptor.replace("tpub","xpub")), /Invalid public treasury descriptor/);
});

test("a loopback proxy preview checks the service and its same-origin WebSocket", async t => {
  const pin = {origin: "http://127.0.0.1:8195", network: "mutinynet" as const, coordinator: "test", service: "34".repeat(32)};
  let descriptor = {...pin, relays: ["/relay"]};
  t.mock.method(globalThis, "fetch", async () => Response.json(descriptor));
  assert.deepEqual(await releaseDescriptor(pin.origin, pin), descriptor);
  descriptor = {...pin, relays: ["ws://127.0.0.1:8196/relay"]};
  await assert.rejects(releaseDescriptor(pin.origin, pin), /deployment/);
  descriptor = {...pin, relays: ["/relay"], service: "12".repeat(32)};
  await assert.rejects(releaseDescriptor(pin.origin, pin), /identity/);
});
