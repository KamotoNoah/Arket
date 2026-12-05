// The release chooses this identity. Browser storage and signed records never select it.
import type { components } from "./api.gen";

import {webRelease} from "./release";
export const NETWORK = webRelease?.network ?? "mutinynet";
export const COORDINATOR = webRelease?.coordinator ?? "arket-local-v1";
export const DEPLOYMENT = `${NETWORK}:${COORDINATOR}`;
export const isBitcoinMainnet = (network: components["schemas"]["DeploymentNetwork"]) => network === "mainnet";

export const CHAIN = Object.freeze(NETWORK === "mainnet" ? {
  sdk: "bitcoin",
  hrp: "ark",
  arkURL: "https://arkade.computer",
  bitcoinURL: "https://mempool.arkade.sh/api",
  signer: "038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c",
  exitDelay: 605184,
  boardingDelay: 7776256,
  checkpoint: "039e0440b27520b43a8363118c084a04d4f6a50ebfa58e81957f8cceceb2aee0ab64c9fd2d9977ac",
  forfeitAddress: "bc1qzzdzp5c443vsetzatf2ra6hku322y7e5aq50rs",
  forfeitScript: "0014109a20d315ac590cac5d5a543eeaf6e454a27b34",
  executorURL: "https://executor.arkade.sh",
  delegateURL: undefined,
} as const : {
  sdk: "mutinynet",
  hrp: "tark",
  arkURL: "https://mutinynet.arkade.sh",
  bitcoinURL: "https://mempool.mutinynet.arkade.sh/api",
  signer: "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a",
  exitDelay: 2048,
  boardingDelay: undefined,
  checkpoint: undefined,
  forfeitAddress: undefined,
  forfeitScript: "001415048e41633084bfcae91d03b3c2bb7f6ac78440",
  executorURL: "https://executor.mutinynet.arkade.sh",
  delegateURL: "https://delegator.mutinynet.arkade.sh",
} as const);
