// Arket's internal NIP-59 payload. Only the enclosing kind 1059 is published.
import { getEventHash, type UnsignedEvent } from "nostr-tools/pure";

export const ARKET_RUMOR_KIND = 58724;
export type MessageType = "request" | "reply" | "hint" | "dispute";

export function rumorTags(type: MessageType) {
  return [["t", `arket.v1/${type}`]];
}

export function matchesRumor(rumor: UnsignedEvent & { id: string }, author: string, type: MessageType) {
  return !("sig" in rumor) && rumor.kind === ARKET_RUMOR_KIND && rumor.pubkey === author &&
    rumor.tags?.length === 1 && rumor.tags[0]?.length === 2 &&
    rumor.tags[0][0] === "t" && rumor.tags[0][1] === `arket.v1/${type}` &&
    rumor.id === getEventHash(rumor);
}
