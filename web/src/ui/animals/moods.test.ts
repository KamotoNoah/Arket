import { test } from "node:test";
import assert from "node:assert/strict";
import { moodPortraitIndex, shortName } from "./moods";

test("a mood keeps the species and only moves within its three expressions", () => {
  // Otter (index 2) drawn Curious sits at 2 * 3 + 1.
  assert.equal(moodPortraitIndex(7, 1, "attentive"), 6);
  assert.equal(moodPortraitIndex(7, 1, "curious"), 7);
  assert.equal(moodPortraitIndex(7, 1, "serene"), 8);
  assert.equal(moodPortraitIndex(7, 1), 7);
  for (const mood of ["attentive", "curious", "serene"] as const)
    assert.equal(
      Math.floor(moodPortraitIndex(7, 1, mood) / 3),
      Math.floor(7 / 3),
      "species row must not change",
    );
});

test("the short name keeps the middle word and species", () => {
  assert.equal(shortName("Sir Blue River Fox"), "River Fox");
  assert.equal(shortName("Lady Red Maple Owl"), "Maple Owl");
  assert.equal(shortName("Lynx"), "Lynx");
});
