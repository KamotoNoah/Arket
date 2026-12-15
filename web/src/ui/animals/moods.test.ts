import { test } from "node:test";
import assert from "node:assert/strict";
import { moodPortraitIndex, pose, shortName, turn } from "./moods";
import { PORTRAIT_COUNT } from "./catalog.mjs";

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

test("native expressions meet at the same eye line without large jumps", () => {
  for (let i = 0; i < PORTRAIT_COUNT; i += 3) {
    for (const facing of [undefined, "left", "right"] as const) {
      const poses = [0, 1, 2].map((n) => pose(i + n, facing));
      assert.deepEqual(
        poses.map((p) => p.flip),
        [false, facing === "right", facing === "left"],
      );
      for (const a of poses)
        for (const b of poses) {
          const out = turn(a, b),
            into = turn(b, a);
          assert.ok(Math.abs(out.x) <= 8);
          assert.equal(a.y + out.y, b.y + into.y);
          assert.equal(a.roll + out.roll, b.roll + into.roll);
          if (Math.abs(a.x - b.x) <= 16) assert.equal(a.x + out.x, b.x + into.x);
        }
    }
  }
});
