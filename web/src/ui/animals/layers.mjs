import {
  PALETTES,
  BACKGROUNDS,
  ACCENTS,
  PATTERNS,
  EMBLEMS,
} from "./catalog.mjs";
import {
  backgroundLayer as baseBackgroundLayer,
  accentLayer as baseAccentLayer,
} from "./primitives.mjs";
export { escapeXml } from "./primitives.mjs";
const TAU = Math.PI * 2;
function check(index, count) {
  if (!Number.isInteger(index) || index < 0 || index >= count)
    throw new Error("Unknown artwork layer.");
}
export function backgroundLayer(index, p) {
  check(index, BACKGROUNDS.length);
  const scene = baseBackgroundLayer(index % 8, p);
  const transforms = [
    "",
    "translate(-80 30) scale(.95)",
    "translate(65 -95) scale(1.05)",
    "translate(-35 120) scale(.85)",
  ];
  const transform = transforms[Math.floor(index / 8)];
  return transform
    ? `<rect width="512" height="512" fill="${p.base}"/><g transform="${transform}">${scene}</g>`
    : scene;
}
export function patternLayer(index, p) {
  check(index, PATTERNS.length);
  const paths = [
    '<circle cx="16" cy="16" r="2"/>',
    '<path d="M16 10L22 16L16 22L10 16Z"/>',
    '<path d="M10 4L10 13M26 20L26 29"/>',
    '<path d="M10 10L22 22M22 10L10 22"/>',
    '<path d="M0 16Q8 6 16 16T32 16"/>',
    '<path d="M0 24H10V16H20V8H32"/>',
    '<circle cx="16" cy="16" r="7"/>',
    '<path d="M0 16H32M16 0V16M0 16V32M32 16V32"/>',
    '<path d="M16 8V24M8 16H24M11 11L21 21M21 11L11 21"/>',
    '<path d="M9 23Q8 8 23 9Q24 24 9 23ZM9 23L21 11"/>',
    '<path d="M4 16Q4 4 16 4T28 16T16 28T4 16Z"/>',
    '<path d="M4 28A24 24 0 0 1 28 4M4 28A16 16 0 0 1 20 12M4 28L12 20"/>',
    '<path d="M-4 4L28 36M12 -12L44 20"/>',
    '<path d="M0 24Q16 0 32 24"/>',
    '<rect x="9" y="9" width="14" height="14" rx="2"/>',
    '<path d="M16 6V12M16 20V26M6 16H12M20 16H26"/><circle cx="16" cy="16" r="3"/>',
  ];
  return `<defs><pattern id="scene-pattern" width="32" height="32" patternUnits="userSpaceOnUse"><g fill="${index < 2 ? p.light : "none"}" stroke="${p.light}" stroke-width="1.25">${paths[index]}</g></pattern></defs><rect width="512" height="512" fill="url(#scene-pattern)" opacity=".13"/>`;
}
export function accentLayer(index, p) {
  check(index, ACCENTS.length);
  if (index < 6) return baseAccentLayer(index, p);
  const extras = [
    '<g transform="translate(440 318)"><circle r="6"/>' +
      [0, 1, 2, 3, 4, 5]
        .map(
          (i) =>
            `<ellipse cy="-15" rx="6" ry="10" transform="rotate(${i * 60})"/>`,
        )
        .join("") +
      "</g>",
    '<path d="M440 330C400 306 417 287 432 301C448 280 471 303 440 330Z"/>',
    '<path d="M420 344Q408 304 463 293Q465 335 420 344Z"/><path d="M420 344L452 304" stroke-width="2"/>',
    '<path d="M420 349Q404 307 450 285Q472 324 420 349Z"/><path d="M420 349L450 285M428 332L448 325M436 312L424 307" stroke-width="2"/>',
    '<path d="M417 294Q440 310 463 294V329Q440 345 417 329ZM431 334L427 357L440 350L451 357L448 334"/>',
    '<path d="M433 290Q413 315 433 318Q453 315 433 290ZM462 324Q449 340 462 342Q475 340 462 324Z"/>',
    '<path d="M440 278L458 300L440 322L423 300ZM440 322Q420 340 438 357T432 382"/>',
    '<path d="M457 288A26 26 0 1 0 458 336A22 22 0 0 1 457 288Z"/>',
    '<path d="M410 325Q429 302 448 325T486 325M416 341Q435 318 454 341" stroke-width="3" fill="none"/>',
    '<g transform="translate(441 313)">' +
      Array.from(
        { length: 12 },
        (_, i) =>
          `<ellipse cy="-15" rx="3" ry="8" transform="rotate(${i * 30})"/>`,
      ).join("") +
      '<circle r="8"/></g>',
  ];
  return `<g fill="${p.accent}" stroke="${p.ink}" stroke-opacity=".3" opacity=".9">${extras[index - 6]}</g>`;
}
export function emblemLayer(index, p) {
  // Name-only previews carry the recipe's centre pattern, never an invented key mark.
  return `<g transform="translate(36 397)">${badgeSvg(index, p, undefined, 56)}</g>`;
}
function badgeSvg(index, p, mark, size) {
  check(index, EMBLEMS.length);
  if (
    mark !== undefined &&
    (!Array.isArray(mark) ||
      mark.length !== 8 ||
      mark.some((b) => !Number.isInteger(b) || b < 0 || b > 255))
  )
    throw new Error("Invalid visual fingerprint.");
  // A single badge combines the 32 recipe patterns with the identifier-derived
  // fingerprint. Its centre is recoverable by name; the outer points need the ID.
  const centre = Array.from({ length: 5 }, (_, i) => {
    const start = (i * TAU) / 5 - Math.PI / 2 + 0.12,
      end = start + TAU / 5 - 0.24;
    const point = (a) =>
      `${(32 + 8 * Math.cos(a)).toFixed(3)} ${(32 + 8 * Math.sin(a)).toFixed(3)}`;
    return `<path d="M${point(start)}A8 8 0 0 1 ${point(end)}" fill="none" stroke="${p.accent}" stroke-width="2.5" stroke-linecap="round" opacity="${index & (1 << i) ? 1 : 0.2}"/>`;
  }).join("");
  const shapes =
    mark
      ?.map((byte, i) => {
        const a = (i * TAU) / 8 - Math.PI / 2,
          x = 32 + Math.cos(a) * 17,
          y = 32 + Math.sin(a) * 17,
          fill = byte & 1 ? p.accent : p.light;
        return byte & 2
          ? `<rect x="${x - 3}" y="${y - 3}" width="6" height="6" rx="${byte & 4 ? 3 : 0}" fill="${fill}" transform="rotate(${i * 45} ${x} ${y})"/>`
          : `<circle cx="${x}" cy="${y}" r="${byte & 4 ? 4 : 2.5}" fill="${fill}"/>`;
      })
      .join("") || "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="${mark ? "Visual fingerprint" : "Artwork pattern"}"><circle cx="32" cy="32" r="29" fill="${p.ink}"/>${centre}${mark ? `<g data-key-mark="true">${shapes}</g>` : ""}</svg>`;
}
export function hallmarkSvg(persona, size = 44) {
  check(persona.paletteIndex, PALETTES.length);
  return badgeSvg(
    persona.emblemIndex,
    PALETTES[persona.paletteIndex],
    persona.mark,
    size,
  );
}
