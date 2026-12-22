import { createHash } from "node:crypto";

// A v3 onion label encodes 32 identity bytes, a two-byte checksum and version 3.
export function v3Onion(host) {
  if (!/^[a-z2-7]{56}\.onion$/.test(host)) return false;
  const bytes = Buffer.alloc(35);
  let buffer = 0, bits = 0, index = 0;
  for (const char of host.slice(0, 56)) {
    buffer = (buffer << 5) | "abcdefghijklmnopqrstuvwxyz234567".indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = buffer >>> bits;
    }
  }
  if (bytes[34] !== 3) return false;
  const checksum = createHash("sha3-256").update(".onion checksum")
    .update(bytes.subarray(0, 32)).update(bytes.subarray(34)).digest();
  return bytes.subarray(32, 34).equals(checksum.subarray(0, 2));
}
