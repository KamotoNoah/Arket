// Ark Animals ship 16 species in three expressions: Attentive, Curious, Serene.
// A persona keeps its species, palette and frame, so a mood is only a different
// portrait index inside the same row of the pack. Display only: this grants no
// financial meaning and never changes who a persona identifies.
export type Mood = "attentive" | "curious" | "serene";

export const MOOD_EXPRESSION = { attentive: 0, curious: 1, serene: 2 } as const;

/** Portrait index for the same animal in another mood. */
export function moodPortraitIndex(
  portraitIndex: number,
  expressionIndex: number,
  mood?: Mood,
) {
  if (!mood) return portraitIndex;
  return portraitIndex - expressionIndex + MOOD_EXPRESSION[mood];
}

/** "Sir Blue River Fox" -> "River Fox": compact labels keep the middle word and species. */
export function shortName(name: string) {
  return name.split(" ").slice(-2).join(" ");
}
