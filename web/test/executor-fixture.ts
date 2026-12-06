import {ExecutorContractHandler, timelockToSequence} from "@arkade-os/sdk";
import {ScriptNum} from "@scure/btc-signer/script.js";
import type {BrowserContext} from "@playwright/test";

export function executorFixtureInfo(operatorPubkey: string) {
  return {version: "fixture", network: "mutinynet", operatorPubkey,
    batchCosignerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"};
}

export function executorFixtureScript(owner: Uint8Array, signer: string, maxFee: number,
  exitDelay = timelockToSequence({type: "seconds", value: 2048n}), renewalWindow = 1800) {
  return ExecutorContractHandler.createScript(ExecutorContractHandler.serializeParams({
    template: "renewal", owner, exitDelay, maxFee, renewalWindow, operatorPubKey: Buffer.from(signer,"hex"),
    batchCosignerPubKey: Buffer.from(executorFixtureInfo(signer).batchCosignerPubkey,"hex"),
  }));
}

export async function routeExecutor(context: BrowserContext, endpoint: string, signer: string) {
  const attempts: {address: string; maxFee: number; renewalWindow: number}[] = [];
  const live = new Map<string, unknown>();
  let reject = false;
  await context.route(endpoint + "/v1/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/info")) return route.fulfill({json: executorFixtureInfo(signer)});
    if (route.request().method() === "GET") {
      const delegation = live.get(url.searchParams.get("address") ?? "");
      return delegation ? route.fulfill({json: {delegation, coins: []}}) : route.fulfill({status: 404});
    }
    const {variables, templateId} = route.request().postDataJSON();
    const number = (key: string) => Number(ScriptNum().decode(Buffer.from(variables[key], "hex")));
    const script = executorFixtureScript(Buffer.from(variables.owner,"hex"), signer, number("max_fee"), number("exit_delay"), number("renewal_window"));
    const address = script.address("tark", Buffer.from(signer, "hex").subarray(1)).encode();
    attempts.push({address, maxFee: number("max_fee"), renewalWindow: number("renewal_window")});
    if (reject) return route.fulfill({status: 503});
    const delegation = {id: "1", templateId, variables, status: "active", inputs: [{name:"funds", address, script: Buffer.from(script.pkScript).toString("hex")}]};
    live.set(address, delegation);
    return route.fulfill({json: {delegation}});
  });
  return {attempts, setUnavailable(value: boolean) { reject = value; }};
}
