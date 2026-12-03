// The release chooses this identity. Browser storage and signed records never select it.
import type { components } from "./api.gen";

import {webRelease} from "./release";
export const NETWORK = webRelease?.network ?? "mutinynet";
export const COORDINATOR = webRelease?.coordinator ?? "arket-local-v1";
export const DEPLOYMENT = `${NETWORK}:${COORDINATOR}`;
export const isBitcoinMainnet = (network: components["schemas"]["DeploymentNetwork"]) => network === "mainnet";
