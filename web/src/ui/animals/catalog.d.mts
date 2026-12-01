export interface AnimalPalette {
  readonly name: string;
  readonly colour: string;
  readonly base: string;
  readonly soft: string;
  readonly light: string;
  readonly accent: string;
  readonly ink: string;
}
export const VERSION: string;
export const ANIMALS: readonly string[];
export const EXPRESSIONS: readonly string[];
export const PORTRAIT_COUNT: number;
export const PALETTES: readonly AnimalPalette[];
export const BACKGROUNDS: readonly unknown[];
export const ACCENTS: readonly unknown[];
export const PATTERNS: readonly unknown[];
export const EMBLEMS: readonly unknown[];
export const FRAMINGS: readonly unknown[];
