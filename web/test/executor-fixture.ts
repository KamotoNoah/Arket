import {ExecutorContractHandler, networks, timelockToSequence} from "@arkade-os/sdk";
import {ScriptNum} from "@scure/btc-signer/script.js";
import type {BrowserContext} from "@playwright/test";

export function executorFixtureInfo(operatorPubkey: string) {
  return {version: "fixture", network: "mutinynet", operatorPubkey,
    batchCosignerPubkey: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798"};
}

export function executorFixtureScript(owner: Uint8Array, signer: string, maxFee: number,
  exitDelay = timelockToSequence({type: "seconds", value: 2048n}), renewalWindow = 1800, boardingExitDelay?: number) {
  return ExecutorContractHandler.createScript(ExecutorContractHandler.serializeParams({
    template: boardingExitDelay === undefined ? "renewal" : "boarding", owner, exitDelay, boardingExitDelay,
    maxFee, renewalWindow, operatorPubKey: Buffer.from(signer,"hex"),
    batchCosignerPubKey: Buffer.from(executorFixtureInfo(signer).batchCosignerPubkey,"hex"),
  }));
}

export async function routeExecutor(context: BrowserContext, endpoint: string, signer: string) {
  const attempts: {address: string; owner: string; maxFee: number; renewalWindow: number; onchain: boolean}[] = [];
  const live = new Map<string, {status:string; variables:Record<string,string>; inputs:{script:string}[]}>();
  let reject = false, invalidBoardingAddress = false;
  await context.route(endpoint + "/v1/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/info")) return route.fulfill({json: executorFixtureInfo(signer)});
    if (route.request().method() === "GET") {
      const delegation = live.get(url.searchParams.get("address") ?? "");
      return delegation ? route.fulfill({json: {delegation, coins: []}}) :
        route.fulfill({status:404,json:{code:5,message:"Delegation not found"}});
    }
    const {variables, templateId} = route.request().postDataJSON();
    const number = (key: string) => Number(ScriptNum().decode(Buffer.from(variables[key], "hex")));
    const onchain = Object.hasOwn(variables, "boarding_exit_delay");
    const maxFee = number("max_fee"), renewalWindow = number("renewal_window");
    const mismatch = onchain && invalidBoardingAddress;
    const script = executorFixtureScript(Buffer.from(variables.owner,"hex"), signer, mismatch ? maxFee + 1 : maxFee,
      number("exit_delay"), renewalWindow, onchain ? number("boarding_exit_delay") : undefined);
    const address = onchain ? script.onchainAddress(networks.mutinynet) :
      script.address("tark", Buffer.from(signer, "hex").subarray(1)).encode();
    attempts.push({address, owner:variables.owner, maxFee, renewalWindow, onchain});
    if (reject) return route.fulfill({status: 503});
    const input = {...(onchain ? {name:"deposit", onchain:true} : {name:"funds"}), address, script: Buffer.from(script.pkScript).toString("hex")};
    const delegation = {id: "1", templateId, variables, status: "active", inputs: [input]};
    if (!mismatch) live.set(address, delegation);
    return route.fulfill({json: {delegation}});
  });
  return {attempts, live, setUnavailable(value: boolean) { reject = value; },
    setInvalidBoardingAddress(value: boolean) { invalidBoardingAddress = value; }};
}
