import assert from "node:assert/strict";
import {test} from "node:test";
import {arkFixtureInfo} from "../web/test/ark-fixture.ts";
import {chainProfile} from "./chain-profile.mjs";
import {checkExecutor} from "./executor-watch.mjs";

// Captured public IDs, deliberately independent of the SDK's expected values.
const renewal = "c5ddd38b46ed6291f7936a75bb8e228dfaceda4e0929d4af3d71b8bf9470ac6d";
const boarding = "da76a9155c5e29919b83d099062d176bf416e3c2449148ca8b13c09268f30fe2";

for (const network of ["mainnet", "mutinynet"]) {
  test(`${network} checks only public metadata and detects incompatible changes`, async t => {
    const chain = await chainProfile(network);
    const operator = {...arkFixtureInfo(), network: chain.sdk, signerPubkey: chain.signer,
      unilateralExitDelay: String(chain.exitDelay)};
    const info = {network: chain.sdk, version: "v0.0.10", operatorPubkey: chain.signer,
      batchCosignerPubkey: operator.forfeitPubkey};
    const templates = [renewal, boarding, "unrelated"].map(id => ({id, status: "active"}));
    const endpoints = new Map([
      [chain.arkURL + "/v1/info", operator],
      [chain.executorURL + "/v1/info", info],
      [chain.executorURL + "/v1/templates", {templates}],
    ]);
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const request = new Request(url, options);
      calls.push([request.method, request.url]);
      const data = endpoints.get(request.url);
      return data instanceof Response ? data : Response.json(data);
    });
    assert.equal((await checkExecutor(chain)).ok, true);
    assert.deepEqual(calls, [...endpoints.keys()].map(url => ["GET", url]));

    const rejected = async pattern => {
      const result = await checkExecutor(chain);
      assert.equal(result.ok, false);
      assert.match(result.detail, pattern);
    };
    operator.signerPubkey = operator.forfeitPubkey;
    await rejected(/Operator network or signer/);
    operator.signerPubkey = chain.signer;
    for (const [change, reason] of [
      [{network: "wrong"}, /discovery .*network differs/],
      [{operatorPubkey: operator.forfeitPubkey}, /discovery .*operator differs/],
      [{emulatorPubkey: operator.forfeitPubkey}, /discovery .*emulator present/],
    ]) {
      endpoints.set(chain.executorURL + "/v1/info", {...info, ...change});
      await rejected(reason);
    }
    endpoints.set(chain.executorURL + "/v1/info", {...info, batchCosignerPubkey: undefined});
    await rejected(/executor \/v1\/info/);
    endpoints.set(chain.executorURL + "/v1/info", info);
    templates[0].status = "inactive";
    await rejected(/renewal/);
    templates.shift();
    await rejected(/renewal/);
    endpoints.set(chain.executorURL + "/v1/templates", new Response("::error::unexpected", {status: 503}));
    const failure = await checkExecutor(chain);
    assert.equal(failure.ok, false);
    assert.match(failure.detail, /HTTP 503$/);
    assert.doesNotMatch(failure.detail, /unexpected/);
    assert.ok(calls.every(([method, url]) => method === "GET" && endpoints.has(url)));
  });
}
