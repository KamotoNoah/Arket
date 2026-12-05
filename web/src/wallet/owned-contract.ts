import { DefaultContractHandler, DelegateContractHandler, ExecutorContractHandler } from "@arkade-os/sdk";

const handlers = {default: DefaultContractHandler, delegate: DelegateContractHandler, executor: ExecutorContractHandler};
export type OwnedContractType = keyof typeof handlers;
export const ownedContractTypes = Object.keys(handlers) as OwnedContractType[];

export function ownedContractHandler(type: string, params: Record<string,string>) {
  if (!Object.hasOwn(handlers, type) || type === "executor" && params.template !== "renewal") return undefined;
  return handlers[type as OwnedContractType];
}

export function ownedContractKey(type: string, params: Record<string,string>) {
  return type === "executor" ? params.owner?.slice(2) : params.pubKey;
}
