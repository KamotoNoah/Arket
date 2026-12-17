export interface AnimalPersona {
  readonly version: string;
  readonly identifier: string;
  readonly name: string;
  readonly portraitIndex: number;
  readonly animalIndex: number;
  readonly expressionIndex: number;
  readonly backgroundIndex: number;
  readonly paletteIndex: number;
  readonly accentIndex: number;
  readonly patternIndex: number;
  readonly emblemIndex: number;
  readonly framingIndex: number;
  readonly fingerprint: string;
  readonly mark: readonly number[];
}
export function freshPersonaAppearance(previous?: string): string;
export function createPersona(identifier: string): AnimalPersona;
