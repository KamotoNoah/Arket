import { sha512 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { VERSION, ANIMALS, EXPRESSIONS, PALETTES, EMBLEM_COUNT, FRAMINGS } from "./catalog.mjs";
import { BACKGROUND_COUNT, ACCENT_COUNT, PATTERN_COUNT } from "./primitives.mjs";
import { TITLES, MIDDLE_WORDS } from "./words.mjs";
const encoder = new TextEncoder();
const choices = {
  animal: ANIMALS.length,
  expression: EXPRESSIONS.length,
  background: BACKGROUND_COUNT,
  palette: PALETTES.length,
  accent: ACCENT_COUNT,
  pattern: PATTERN_COUNT,
  emblem: EMBLEM_COUNT,
  framing: FRAMINGS.length,
};

// The hash namespace is part of the deterministic appearance.
const hash = (identifier, label) =>
  sha512(encoder.encode(`ark-animals-v5\0${label}\0${identifier}`));
const index = (identifier, label) =>
  new DataView(hash(identifier, label).buffer).getUint32(0) % choices[label];

export function freshPersonaAppearance(previous) {
  // A different animal changes both the name and the portrait in every mood.
  const last = previous && index(previous, "animal");
  let next;
  do {
    next = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  } while (previous && index(next, "animal") === last);
  return next;
}

export function createPersona(identifier) {
  if (
    typeof identifier !== "string" ||
    !identifier.trim() ||
    identifier.length > 256
  )
    throw new Error("Use a public identifier between 1 and 256 characters.");
  const recipe = Object.fromEntries(
    Object.keys(choices).map(label => [`${label}Index`, index(identifier, label)]),
  );
  const fingerprint = hash(identifier, "fingerprint");
  // Only the title and middle word use unused hash bytes. The colour comes
  // from the same palette that paints the background, not a separate choice.
  const title = TITLES[fingerprint[16] % TITLES.length];
  const colour = PALETTES[recipe.paletteIndex].colour;
  const middle = MIDDLE_WORDS[((fingerprint[18] << 8) | fingerprint[19]) % MIDDLE_WORDS.length];
  return Object.freeze({
    version: VERSION,
    identifier,
    ...recipe,
    name: `${title} ${colour} ${middle} ${ANIMALS[recipe.animalIndex]}`,
    portraitIndex:
      recipe.animalIndex * EXPRESSIONS.length + recipe.expressionIndex,
    fingerprint: bytesToHex(fingerprint.subarray(0, 8)),
    mark: Object.freeze([...fingerprint.slice(8, 16)]),
  });
}
