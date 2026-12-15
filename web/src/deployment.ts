// The release chooses this identity. Browser storage and signed records never select it.
import type { components } from "./api.gen";

import {releaseIdentity} from "./release";
export const NETWORK = releaseIdentity?.network ?? "mutinynet";
export const COORDINATOR = releaseIdentity?.coordinator ?? "arket-local-v1";
export const DEPLOYMENT = `${NETWORK}:${COORDINATOR}`;
// Scope local trade records and sign-in state to the deployment.
// Key derivation, account locks and SDK reservations keep their own domains.
export const APP_STORAGE = `arket.v3.${DEPLOYMENT}`;
export const isBitcoinMainnet = (network: components["schemas"]["DeploymentNetwork"]) => network === "mainnet";

export const CHAIN = Object.freeze(NETWORK === "mainnet" ? {
  sdk: "bitcoin",
  hrp: "ark",
  arkURL: "https://arkade.computer",
  bitcoinURL: "https://mempool.arkade.sh/api",
  signer: "038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c",
  retiredSigners: Object.freeze([
    "022b74c2011af089c849383ee527c72325de52df6a788428b68d49e9174053aaba",
    "0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e",
  ]),
  exitDelay: 605184,
  boardingDelay: 7776256,
  checkpoint: "039e0440b27520b43a8363118c084a04d4f6a50ebfa58e81957f8cceceb2aee0ab64c9fd2d9977ac",
  forfeitAddress: "bc1qzzdzp5c443vsetzatf2ra6hku322y7e5aq50rs",
  forfeitScript: "0014109a20d315ac590cac5d5a543eeaf6e454a27b34",
  executorURL: "https://executor.arkade.sh",
} as const : {
  sdk: "mutinynet",
  hrp: "tark",
  arkURL: "https://mutinynet.arkade.sh",
  bitcoinURL: "https://mempool.mutinynet.arkade.sh/api",
  signer: "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a",
  retiredSigners: Object.freeze([
    "03fa73c6e4876ffb2dfc961d763cca9abc73d4b88efcb8f5e7ff92dc55e9aa553d",
    "03f823b9b2febc81f4af967e77aed2f541cbd3397c6d8f5a72e32eb7b471af889a",
  ]),
  exitDelay: 2048,
  boardingDelay: undefined,
  checkpoint: undefined,
  forfeitAddress: undefined,
  forfeitScript: "001415048e41633084bfcae91d03b3c2bb7f6ac78440",
  executorURL: "https://executor.mutinynet.arkade.sh",
} as const);

// Release-pinned succession, newest first. Provider metadata can restrict when
// a retired key is usable, but cannot introduce or reactivate a key.
const signerOrder=[CHAIN.signer,...CHAIN.retiredSigners].map(pin=>pin.slice(2));
export function signerSuccessor(previous:string,next:string){
  const index=signerOrder.indexOf(next);
  return index>=0&&signerOrder.indexOf(previous)>index;
}
// Verification of historical records and exit material only. New funding
// always uses the active provider from this deployment.
export function knownSigner(signer:string,active:string){
  return signer===active||active===CHAIN.signer.slice(2)&&signerSuccessor(signer,active);
}
export function activeSignerAfter(signer:string){
  return signerSuccessor(signer,signerOrder[0])?signerOrder[0]:undefined;
}
