import { PALETTES, BACKGROUNDS, ACCENTS, PATTERNS, FRAMINGS } from "./catalog.mjs";
import { check, escapeXml, paperDisc } from "./primitives.mjs";
import { hallmarkSvg } from "./layers.mjs";
export { hallmarkSvg };

// Common coordinates for the live portrait and the system notification icon.
// SVG layers are generated once per identity and stay still across expressions.
export function portraitArt(persona, from) {
  check(persona.paletteIndex, PALETTES.length);
  check(persona.framingIndex, FRAMINGS.length);
  check(persona.backgroundIndex, BACKGROUNDS.length);
  check(persona.accentIndex, ACCENTS.length);
  check(persona.patternIndex, PATTERNS.length);
  const p = PALETTES[persona.paletteIndex];
  const frame = paperDisc(persona, p, from);
  const seal = `<g data-persona-badge="${persona.mark ? "fingerprint" : "artwork"}" opacity=".18" transform="translate(10 63)">${hallmarkSvg(persona, 15)}</g>`;
  const angle = [0, 0, -4, 4][persona.framingIndex];
  const width = persona.framingIndex === 1 ? 100 : 95;
  return { frame, seal, angle, width };
}

export function svgLayer(content, size = 512) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100">${content}</svg>`;
}

export function composeSvg(persona, portraitBase64, { transparent = false, size = 512 } = {}) {
  if (!/^[A-Za-z0-9+/=]+$/.test(portraitBase64)) throw new Error("Invalid portrait encoding.");
  const { frame, seal, angle, width } = portraitArt(persona);
  const inset = (100 - width) / 2;
  const portrait = `<image x="${inset}" y="${inset}" width="${width}" height="${width}" transform="rotate(${angle} 50 50)" href="data:image/webp;base64,${portraitBase64}"/>`;
  return svgLayer(
    `<title>${escapeXml(persona.name)}</title>${transparent ? "" : frame}${portrait}${seal}`,
    size,
  );
}
