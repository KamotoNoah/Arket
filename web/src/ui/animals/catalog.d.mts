export interface AnimalPalette {
  readonly colour: string;
  readonly base: string;
  readonly sun: string;
  readonly shade: string;
  readonly accent: string;
  readonly ink: string;
}
export const VERSION: string;
export const ANIMALS: readonly string[];
export const EXPRESSIONS: readonly string[];
export const PORTRAIT_COUNT: number;
export const PALETTES: readonly AnimalPalette[];
