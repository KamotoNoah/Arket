import {test} from "node:test";
import assert from "node:assert/strict";
import {createPersona, freshPersonaAppearance} from "./animals/identity.mjs";
import {ANIMALS, PALETTES} from "./animals/catalog.mjs";
import {composeSvg, portraitArt} from "./animals/art.mjs";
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

test("a new persona skips a random draw of the same portrait", t => {
  const draws = [2, 34];
  t.mock.method(crypto, "getRandomValues", (bytes: Uint8Array) => {
    assert.ok(draws.length);
    return bytes.fill(draws.shift()!);
  });
  const previous = "1".repeat(64);
  const before = createPersona(previous);
  assert.equal(createPersona("02".repeat(32)).portraitIndex, before.portraitIndex);
  const next = createPersona(freshPersonaAppearance(previous));
  assert.equal(next.identifier, "2".repeat(64));
  assert.notEqual(next.animalIndex, before.animalIndex);
  assert.notEqual(next.name, before.name);
});

test("name selection is stable and preserves existing portraits and fingerprints", () => {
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
    const persona = createPersona(original.identifier);
    const {name, version, ...appearance} = persona;
    assert.equal(version, "ark-animals-v7");
    assert.deepEqual(appearance, original);
    assert.deepEqual(createPersona(original.identifier), persona);
    const parts = name.split(" ");
    assert.equal(parts.length, 4);
    assert.ok(TITLES.includes(parts[0]));
    assert.equal(parts[1], PALETTES[persona.paletteIndex].colour);
    assert.ok(MIDDLE_WORDS.includes(parts[2]));
    assert.equal(parts[3], ANIMALS[persona.animalIndex]);
  }
});

test("every rendered background supplies its persona's colour word", () => {
  const seen = new Set<number>();
  for (let i = 0; i < 512 && seen.size < PALETTES.length; i++) {
    const persona = createPersona(`palette-review-${i}`);
    const palette = PALETTES[persona.paletteIndex];
    seen.add(persona.paletteIndex);
    assert.equal(persona.name.split(" ")[1], palette.colour);
    assert.ok(composeSvg(persona, "AA==").includes(`fill="${palette.base}"`));
  }
  assert.equal(seen.size, PALETTES.length);
});

test("only the original animal is raster, and the notification icon keeps the portrait print", () => {
  const persona = createPersona("help-3");
  const {frame, seal} = portraitArt(persona);
  const icon = composeSvg(persona, "AA==");
  assert.ok(icon.includes(frame) && icon.includes(seal));
  assert.equal(icon.match(/<image /g)?.length, 1);
  assert.doesNotMatch(frame + seal, /<image|data:|<script/);
  assert.match(seal, /data-key-mark="true"/);
  assert.equal(seal.match(/pathLength="32"/g)?.length, persona.mark.length);
  assert.doesNotMatch(seal, /<circle|<rect/);
  assert.ok(!icon.includes(persona.identifier));
  assert.throws(() => composeSvg(persona, '"/><script/>'));
  assert.throws(() => portraitArt({...persona, mark: [1, 2]}));
  for (let i = 0; i < persona.mark.length; i++) {
    const mark = [...persona.mark];
    mark[i] ^= 1;
    assert.notEqual(portraitArt({...persona, mark}).seal, seal);
  }
});

test("the scene, texture and accent vary independently without changing the print", () => {
  const persona = createPersona("help-6");
  const {seal} = portraitArt(persona);
  for (const [property, count] of [
    ["backgroundIndex", 32],
    ["patternIndex", 16],
    ["accentIndex", 16],
  ] as const) {
    const frames = Array.from({length: count}, (_, index) => {
      const art = portraitArt({...persona, [property]: index});
      assert.equal(art.seal, seal);
      assert.doesNotMatch(art.frame, /undefined|NaN|<filter|<image/);
      return art.frame;
    });
    assert.equal(new Set(frames).size, count, property);
  }
});
