import {
  PALETTES,
  BACKGROUNDS,
  ACCENTS,
  PATTERNS,
  EMBLEMS,
  FRAMINGS,
} from "./catalog.mjs";
import * as embedded from "./layers.mjs";
export {
  escapeXml,
  backgroundLayer,
  patternLayer,
  emblemLayer,
} from "./layers.mjs";

function check(index, count) {
  if (!Number.isInteger(index) || index < 0 || index >= count)
    throw new Error("Unknown artwork layer.");
}
const isSceneAccent = (index) => index === 10 || index === 12;
export function accentLayer(index, p) {
  check(index, ACCENTS.length);
  // These two accents belong to the sky behind the animal, not its silhouette.
  // Small nature details replace the old solid ribbon and kite stickers.
  if (index === 10)
    return `<g data-scene-accent="drifting-leaves" opacity=".56"><path d="M431 102C429 89 437 80 453 79C453 94 443 103 431 102Z" fill="${p.accent}"/><path d="M459 126C450 120 450 110 453 103C463 109 468 118 459 126Z" fill="${p.light}" opacity=".72"/><path d="M430 105Q440 92 449 84M460 129Q457 116 454 109" fill="none" stroke="${p.ink}" stroke-opacity=".35" stroke-width="1.2" stroke-linecap="round"/></g>`;
  if (index === 12)
    return `<g data-scene-accent="floating-seed" fill="none" stroke="${p.light}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" opacity=".64"><path d="M448 96Q454 111 446 126"/><path d="M448 96L430 82M448 96L436 73M448 96L447 69M448 96L459 73M448 96L467 83"/><path d="M427 85L433 79M432 75L440 72M443 69L451 69M455 71L462 76M464 79L470 86"/><ellipse cx="445" cy="131" rx="2" ry="6" transform="rotate(15 445 131)" fill="${p.accent}" stroke="none"/></g>`;
  return embedded.accentLayer(index, p);
}
export function hallmarkSvg(persona, size = 44) {
  return embedded.hallmarkSvg(persona, size);
}
export function composeSvg(
  persona,
  portraitBase64,
  { transparent = false, size = 512 } = {},
) {
  if (!/^[A-Za-z0-9+/=]+$/.test(portraitBase64))
    throw new Error("Invalid portrait encoding.");
  check(persona.paletteIndex, PALETTES.length);
  check(persona.framingIndex, FRAMINGS.length);
  check(persona.accentIndex, ACCENTS.length);
  const p = PALETTES[persona.paletteIndex];
  const framing = [
    { x: 28, y: 28, size: 456, angle: 0 },
    { x: 0, y: 0, size: 512, angle: 0 },
    { x: 28, y: 28, size: 456, angle: -7 },
    { x: 28, y: 28, size: 456, angle: 7 },
  ][persona.framingIndex];
  const portrait = transparent
    ? { x: 28, y: 28, size: 456, angle: 0 }
    : framing;
  const scene = transparent
    ? ""
    : embedded.backgroundLayer(persona.backgroundIndex, p) +
      embedded.patternLayer(persona.patternIndex, p);
  const accent = transparent ? "" : accentLayer(persona.accentIndex, p);
  const badge = `<g data-persona-badge="${persona.mark ? "fingerprint" : "artwork"}" transform="translate(36 397)">${hallmarkSvg(persona, 56)}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512"><title>${embedded.escapeXml(persona.name)}</title>${scene}${isSceneAccent(persona.accentIndex) ? accent : ""}<image x="${portrait.x}" y="${portrait.y}" width="${portrait.size}" height="${portrait.size}" transform="rotate(${portrait.angle} 256 256)" href="data:image/webp;base64,${portraitBase64}"/>${isSceneAccent(persona.accentIndex) ? "" : accent}${badge}</svg>`;
}
