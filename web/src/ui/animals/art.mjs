import { PALETTES, FRAMINGS } from "./catalog.mjs";
import { check, escapeXml, paperDisc } from "./primitives.mjs";
import { hallmarkSvg } from "./layers.mjs";

// Common coordinates for the live portrait and the system notification icon.
// SVG layers are generated once per identity and stay still across expressions.
export function portraitArt(persona, from) {
  check(persona.paletteIndex, PALETTES.length);
  check(persona.framingIndex, FRAMINGS.length);
  const frame = paperDisc(persona, from);
  const seal = `<g data-persona-badge="fingerprint" opacity=".18" transform="translate(10 63)">${hallmarkSvg(persona)}</g>`;
  return { frame, seal, ...FRAMINGS[persona.framingIndex] };
}

export function svgLayer(content) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 100 100">${content}</svg>`;
}

export function composeSvg(persona, portraitBase64) {
  if (!/^[A-Za-z0-9+/=]+$/.test(portraitBase64)) throw new Error("Invalid portrait encoding.");
  const { frame, seal, angle, width } = portraitArt(persona);
  const inset = (100 - width) / 2;
  const portrait = `<image x="${inset}" y="${inset}" width="${width}" height="${width}" transform="rotate(${angle} 50 50)" href="data:image/webp;base64,${portraitBase64}"/>`;
  return svgLayer(
    `<title>${escapeXml(persona.name)}</title>${frame}${portrait}${seal}`,
  );
}
