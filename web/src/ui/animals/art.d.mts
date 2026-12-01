import type { AnimalPersona } from "./identity.mjs";
export function composeSvg(
  persona: AnimalPersona,
  portraitBase64: string,
  options?: { transparent?: boolean; size?: number },
): string;
export function hallmarkSvg(
  persona: AnimalPersona,
  size?: number,
): string
