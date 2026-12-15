import { PALETTES, EMBLEMS } from "./catalog.mjs";
import { check } from "./primitives.mjs";

// Eight separate ridges keep the order of the eight key bytes. Each byte
// controls ink, line weight and the breaks at both ends. The five emblem bits
// set the slant and curl even on a preview without a key.
const ridges = [
  "M12 27C14 12 32 6 44 15",
  "M49 20C57 30 47 46 47 47",
  "M12 39C18 34 10 20 29 17",
  "M35 17C50 19 50 34 40 51",
  "M15 46C26 35 17 25 30 23",
  "M35 23C47 27 39 43 32 52",
  "M20 50C31 38 24 30 32 29",
  "M36 32C36 38 31 46 26 52",
];

export function hallmarkSvg(persona, size = 44) {
  const { paletteIndex, emblemIndex, mark } = persona;
  check(paletteIndex, PALETTES.length);
  check(emblemIndex, EMBLEMS.length);
  if (
    mark !== undefined &&
    (!Array.isArray(mark) ||
      mark.length !== 8 ||
      mark.some((b) => !Number.isInteger(b) || b < 0 || b > 255))
  )
    throw new Error("Invalid visual fingerprint.");
  const p = PALETTES[paletteIndex];
  const lines = mark
    ?.map((byte, i) => {
      const start = byte >> 5;
      const end = (byte >> 2) & 7;
      return `<path d="${ridges[i]}" opacity="${byte & 1 ? 1 : 0.64}" stroke-width="${byte & 2 ? 3.7 : 2.6}" pathLength="32" stroke-dasharray="${32 - start - end} 32" stroke-dashoffset="-${start}"/>`;
    })
    .join("");
  const rotation = ((emblemIndex & 7) - 4) * 5;
  const curl = 4 + (emblemIndex >> 3);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64" role="img" aria-label="${mark ? "Visual fingerprint" : "Artwork pattern"}">
    <g transform="rotate(${rotation} 32 32)" fill="none" stroke="${p.ink}" stroke-linecap="round">
      ${mark ? `<g data-key-mark="true">${lines}</g>` : ""}
      <path d="M31 35q0 ${curl} -3 ${curl + 1}" stroke-width="3"/>
    </g></svg>`;
}
