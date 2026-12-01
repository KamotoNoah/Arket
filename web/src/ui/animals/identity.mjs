import {
  VERSION,
  ANIMALS,
  EXPRESSIONS,
  BACKGROUNDS,
  PALETTES,
  ACCENTS,
  PATTERNS,
  EMBLEMS,
  FRAMINGS,
} from "./catalog.mjs";
import { TITLES, MIDDLE_WORDS } from "./words.mjs";
const encoder = new TextEncoder();
export async function createPersona(identifier) {
  if (
    typeof identifier !== "string" ||
    !identifier.trim() ||
    identifier.length > 256
  )
    throw new Error("Use a public identifier between 1 and 256 characters.");
  const labels = [
    "animal",
    "expression",
    "background",
    "palette",
    "accent",
    "pattern",
    "emblem",
    "framing",
    "fingerprint",
  ];
  // This frozen selection namespace preserves the requested v7 appearances.
  // It is a hash input, not support for an older renderer or stored schema.
  const hashes = await Promise.all(
    labels.map((label) =>
      crypto.subtle.digest(
        "SHA-512",
        encoder.encode(`ark-animals-v5\0${label}\0${identifier}`),
      ),
    ),
  );
  const sizes = [
    ANIMALS.length,
    EXPRESSIONS.length,
    BACKGROUNDS.length,
    PALETTES.length,
    ACCENTS.length,
    PATTERNS.length,
    EMBLEMS.length,
    FRAMINGS.length,
  ];
  const recipe = Object.fromEntries(
    labels
      .slice(0, -1)
      .map((label, i) => [
        `${label}Index`,
        new DataView(hashes[i]).getUint32(0, false) % sizes[i],
      ]),
  );
  const fingerprint = new Uint8Array(hashes.at(-1));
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
    fingerprint: [...fingerprint.slice(0, 8)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join(""),
    mark: Object.freeze([...fingerprint.slice(8, 16)]),
  });
}
