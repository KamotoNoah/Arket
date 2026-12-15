import type { AnimalPersona } from "./identity.mjs";
export function composeSvg(
  persona: AnimalPersona,
  portraitBase64: string,
  options?: { transparent?: boolean; size?: number },
): string;
export function hallmarkSvg(
  persona: AnimalPersona,
  size?: number,
): string;
export function portraitArt(persona: AnimalPersona, from?: AnimalPersona): {
  frame: string;
  seal: string;
  angle: number;
  width: number;
};
export function svgLayer(content: string, size?: number): string;
