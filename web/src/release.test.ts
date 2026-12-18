import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWebRelease } from "./release.ts";

for (const [network, coin, prefix, other] of [
  ["mainnet", 0, "xpub", "tpub"],
  ["mutinynet", 1, "tpub", "xpub"],
] as const) {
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
