import { createHash } from "node:crypto";
import { validOnionHost } from "../web/src/relay-url.ts";

export function v3Onion(host) {
  return validOnionHost(host, data => createHash("sha3-256").update(data).digest());
}
