import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWebRelease, verifyRelayDeployment } from "./release.ts";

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
