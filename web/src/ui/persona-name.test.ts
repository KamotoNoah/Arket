import {test} from "node:test";
import assert from "node:assert/strict";
import {createPersona} from "./animals/identity.mjs";
import {ANIMALS, PALETTES} from "./animals/catalog.mjs";
import {composeSvg} from "./animals/art.mjs";
import {TITLES, MIDDLE_WORDS} from "./animals/words.mjs";

test("persona names have 2,097,152 combinations of short, distinct words", () => {
  const slots = [TITLES, [...new Set(PALETTES.map(palette=>palette.colour))], MIDDLE_WORDS, ANIMALS];
  assert.deepEqual(slots.map(words => words.length), [16, 16, 512, 16]);
  assert.equal(slots.reduce((total, words) => total * words.length, 1), 2_097_152);
  for (const words of slots) {
    assert.equal(new Set(words).size, words.length);
    for (const word of words) assert.match(word, /^[A-Z][a-z]{1,7}$/);
  }
});

test("name selection is stable and preserves existing portraits and fingerprints", async () => {
  // Public visual seeds from the review fixtures, not wallet secrets.
  const expected = [
    {identifier:"1".repeat(64), animalIndex:6, expressionIndex:0, backgroundIndex:13,
      paletteIndex:3, accentIndex:0, patternIndex:5, emblemIndex:14, framingIndex:2,
      portraitIndex:18, fingerprint:"bb7df9085f6bb185", mark:[153,174,22,164,68,102,138,68]},
    {identifier:"2".repeat(64), animalIndex:14, expressionIndex:0, backgroundIndex:3,
      paletteIndex:31, accentIndex:10, patternIndex:5, emblemIndex:12, framingIndex:0,
      portraitIndex:42, fingerprint:"cf4a96835c9d74b5", mark:[223,41,1,96,104,175,137,180]},
  ];
  for (const original of expected) {
    const persona = await createPersona(original.identifier);
    const {name, version, ...appearance} = persona;
    assert.equal(version, "ark-animals-v7");
    assert.deepEqual(appearance, original);
    assert.deepEqual(await createPersona(original.identifier), persona);
    const parts = name.split(" ");
    assert.equal(parts.length, 4);
    assert.ok(TITLES.includes(parts[0]));
    assert.equal(parts[1], PALETTES[persona.paletteIndex].colour);
    assert.ok(MIDDLE_WORDS.includes(parts[2]));
    assert.equal(parts[3], ANIMALS[persona.animalIndex]);
  }
});

test("every rendered background supplies its persona's colour word", async () => {
  const seen = new Set<number>();
  for (let i = 0; i < 512 && seen.size < PALETTES.length; i++) {
    const persona = await createPersona(`palette-review-${i}`);
    const palette = PALETTES[persona.paletteIndex];
    seen.add(persona.paletteIndex);
    assert.equal(persona.name.split(" ")[1], palette.colour);
    assert.ok(composeSvg(persona, "AA==").includes(`fill="${palette.base}"`));
  }
  assert.equal(seen.size, PALETTES.length);
});
