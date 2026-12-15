// Ark Animals ship 16 species in three expressions: Attentive, Curious, Serene.
// A persona keeps its species, palette and frame, so a mood is only a different
// portrait index inside the same row of the pack. Display only: this grants no
// financial meaning and never changes who a persona identifies.
export type Mood = "attentive" | "curious" | "serene";

export const MOOD_EXPRESSION = { attentive: 0, curious: 1, serene: 2 } as const;

/** Portrait index for the same animal in another mood. */
export function moodPortraitIndex(portraitIndex: number, expressionIndex: number, mood?: Mood) {
  if (!mood) return portraitIndex;
  return portraitIndex - expressionIndex + MOOD_EXPRESSION[mood];
}

/** "Sir Blue River Fox" -> "River Fox": compact labels keep the middle word and species. */
export function shortName(name: string) {
  return name.split(" ").slice(-2).join(" ");
}

// Eye midpoint (percent of the original drawing) and roll in degrees, in pack
// order. Use the visible eye on profiles. No image analysis runs in the app.
const gaze = [
  [51, 46, 0, 45, 43, 9, 60, 46, 5], // Fox
  [51, 45, 0, 45, 44, 7, 65, 45, 7], // Lynx
  [51, 35, 0, 45, 30, 17, 65, 30, 0], // Otter
  [50, 38, 0, 45, 35, 13, 64, 36, 6], // Bear
  [51, 44, 0, 44, 42, 9, 63, 42, 0], // Wolf
  [50, 48, 0, 52, 46, 0, 53, 46, 0], // Deer
  [51, 49, 0, 43, 47, 10, 62, 51, 9], // Rabbit
  [51, 34, 0, 56, 35, 19, 64, 34, 15], // Owl
  [53, 30, 0, 54, 25, 0, 54, 24, 0], // Raven
  [51, 25, 0, 54, 23, 0, 55, 21, 0], // Heron
  [54, 63, 20, 37, 58, 0, 71, 68, 0], // Koi
  [50, 42, 0, 32, 29, 11, 72, 30, -8], // Tortoise
  [53, 27, 0, 45, 26, 11, 62, 26, -4], // Capybara
  [51, 44, 0, 46, 41, 15, 65, 40, 1], // Raccoon
  [50, 36, 0, 48, 39, 13, 64, 38, 0], // Elephant
  [52, 44, 0, 54, 44, 22, 63, 45, 6], // Cat
];

export type Facing = "left" | "right";
export function pose(index: number, facing?: Facing) {
  const expression = index % 3;
  const i = expression * 3;
  const row = gaze[Math.floor(index / 3)];
  const flip = expression === (facing === "right" ? 1 : facing === "left" ? 2 : -1);
  return { x: flip ? 100 - row[i] : row[i], y: row[i + 1], roll: flip ? -row[i + 2] : row[i + 2], flip };
}

// Meet at the same eye line midway through a small nod. Limit travel for
// the most extreme profiles (especially the tortoise and koi).
export function turn(from: ReturnType<typeof pose>, to: ReturnType<typeof pose>) {
  const x = Math.max(-8, Math.min(8, (to.x - from.x) / 2));
  return {
    x,
    y: 1.5 + (to.y - from.y) / 2,
    roll: (to.roll - from.roll) / 2,
  };
}
