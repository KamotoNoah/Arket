export function escapeXml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c],
  );
}

export function check(index, count) {
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("Unknown artwork layer.");
}

// Each existing palette has a sunlit and shaded paper tone. The ink and the
// colour word still belong to the original palette. The outer wash is open
// above the shoulders so ears, whiskers and antlers can cross its edge.
const paper = [
  "dfe8b7 91b38a",
  "cadbea 809ac0",
  "eed0e3 c78eba",
  "c2efda 74b9b3",
  "f3d6ac c18e6d",
  "d4d9fe 8e97da",
  "ffdbde ed9eaa",
  "dedfdd 9babb1",
  "c1ebf1 67b0c5",
  "ffd3b2 dc8661",
  "c0d1ef 7e92bb",
  "dbedbe 90bf82",
  "ffc9c6 df838e",
  "f2e7cc d4b48b",
  "bbefe2 63b6b4",
  "ffe6ac e3b65f",
  "e2ebf2 9cb8ca",
  "ded4fa b19ada",
  "d1e6ae 76ae87",
  "d0dfe4 8ea9b4",
  "fbd0db d893ad",
  "f3d9c8 c6937b",
  "c2e0ef 73a9cc",
  "ecd4b6 b38c74",
  "e9d5ff b59dde",
  "e0ebc8 a4bd96",
  "ffdfb0 e79560",
  "d1e5fb 89afe2",
  "cbecd6 89c19c",
  "d8ddf9 999aca",
  "ffeab6 efc171",
  "dfe5e1 9dadad",
];

// One tile, one landscape and one small motif per portrait. The indices use
// the existing recipe. Repeating SVG paths avoid noise filters and bitmaps.
const textures = [
  "M2 2h.3M6 6h.3",
  "M2 1l1 1-1 1-1-1ZM6 5l1 1-1 1-1-1Z",
  "M3 0l-2 4M7 4 5 8",
  "M1 1l2 2m0-2L1 3m4 3h2m-1-1v2",
  "M0 2q2-2 4 0t4 0M0 6q2 2 4 0t4 0",
  "M0 4h4V0M4 8V4h4",
  "M1 4a3 3 0 1 0 6 0a3 3 0 1 0-6 0",
  "M0 0h8M0 4h8M2 0v4m4 0v4",
  "M2 0v4M0 2h4m2 4h.2",
  "M1 6Q0 2 6 1Q6 6 1 6Z",
  "M0 4Q4-3 8 4Q4 11 0 4Z",
  "M0 8a8 8 0 0 1 8-8M3 8a5 5 0 0 1 5-5",
  "M-1 5l6-6M3 9l6-6",
  "M0 6Q4-2 8 6",
  "M1 1h3v3H1Z",
  "M4 1v2m0 2v2M1 4h2m2 0h2",
];

const scenes = [
  '<circle cx="49" cy="47" r="35" opacity=".3"/><circle cx="49" cy="47" r="39" fill="none" stroke="#fff"/>',
  '<path d="M0 54Q16 40 42 54T100 50V104H0Z" opacity=".4"/><path d="M0 64Q22 47 54 64T100 57V104H0Z" opacity=".32"/><path d="M0 60Q18 45 44 60T100 56" fill="none" stroke="#fff"/>',
  '<path d="M15 88Q34 51 13 26M85 90Q67 59 91 30" fill="none" stroke="#fff"/><path d="M21 59Q7 55 9 43Q21 48 21 59M21 50Q20 40 28 34Q30 45 21 50M21 73Q13 72 10 60Q19 62 21 73M79 62Q78 48 70 43Q68 54 79 62M81 53Q83 41 94 42Q91 51 81 53M79 76Q81 61 92 58Q91 70 79 76"/>',
  '<circle cx="21" cy="36" r="8"/><path d="M0 62Q17 37 59 53T100 38V100H0Z" opacity=".6"/><path d="M0 53Q22 71 53 57T100 53V100H0Z" opacity=".5"/>',
  '<g fill="none" stroke="#fff" transform="rotate(-32 50 50)"><ellipse cx="50" cy="50" rx="54" ry="26"/><ellipse cx="50" cy="50" rx="54" ry="22"/></g><circle cx="13" cy="52" r="2.6"/>',
  '<path d="M17 96V47a33 33 0 0 1 66 0v49" opacity=".44"/><path d="M13 96V47a37 37 0 0 1 74 0v49" stroke="#fff" fill="none"/>',
  '<path d="M23 24a12 12 0 1 0 8 20a13 13 0 0 1-8-20Z"/><path d="M0 61Q25 49 51 59T100 47V100H0Z" opacity=".44"/>',
  '<g fill="none" stroke="#fff"><circle cx="50" cy="52" r="39"/><circle cx="50" cy="52" r="34"/><circle cx="50" cy="52" r="29"/></g>',
];

const glints = [
  "M16 30Q16 36 11 36Q16 36 16 42Q16 36 21 36Q16 36 16 30M82 43v5m-2-3h4M78 27v4m-2-2h4",
  "M13 49Q20 43 20 31M17 43Q9 40 14 37ZM19 38Q26 32 24 37Z",
  "M16 40h2m-1-1v2m4-8h.6m-8 14h.5",
  "M13 39l4 2m2-10 2 4m6-10v4",
  "M19 32a4 4 0 1 0 1 7a5 5 0 0 1-1-7M16 43h.4",
  "M11 56Q8 35 27 23",
  "M16 37q-4-6 1-6t1 6q7-4 5 1t-5 1q3 7-2 5t0-5q-6 2-4-2Z",
  "M17 42Q9 35 15 35L18 37Q24 32 22 37Z",
  "M15 44Q10 35 21 31Q23 41 15 44",
  "M14 46Q14 32 22 30L20 36L17 38H20Z",
  "M13 45Q12 39 19 39ZM20 35Q17 29 24 28Z",
  "M14 46Q11 44 16 39Q19 45 14 46M19 36l2-4",
  "M13 47Q21 39 19 33M15 34l4 1 4-2m-4 1v-4",
  "M18 33a5 5 0 1 0 3 9Q15 41 18 33",
  "M11 43q3-3 6 0t6 0m-10 4q3-3 6 0",
  "M17 38h.3M17 32v2m0 8v2M11 38h2m8 0h2M14 35l-1-1m7 7 1 1m-7-1-1 1m7-7 1-1",
];

// Same four Bézier segments for every cut, so the chooser can interpolate
// the outline directly. The portrait itself always keeps its original aspect.
const cuts = [
  "M49 7 C79 3 94 25 96 49 C99 81 75 95 52 95 C21 95 5 79 4 54 C3 28 25 10 49 7Z",
  "M47 7 C71 8 95 21 95 49 C95 75 72 94 51 96 C22 98 4 78 5 49 C6 24 22 6 47 7Z",
  "M54 7 C84 5 94 26 95 54 C96 82 72 95 49 95 C25 95 2 79 4 55 C6 31 23 9 54 7Z",
  "M49 7 C76 6 94 32 96 52 C99 78 78 95 50 95 C23 95 4 81 5 49 C6 18 20 8 49 7Z",
];
const cut = person => cuts[person.emblemIndex % cuts.length];

export function paperDisc(persona, p, from) {
  const { backgroundIndex, patternIndex, accentIndex, paletteIndex } = persona;
  const [sun, shade] = paper[paletteIndex].split(" ");
  const [mirror, lift] = [
    [false, 0],
    [true, 0],
    [false, -5],
    [false, 6],
  ][backgroundIndex >> 3];
  const line = patternIndex === 0 ? 1.3 : 0.65;
  const light = 12 + backgroundIndex;
  // Animated SVG is used only when the user chooses a new, uncommitted
  // appearance. All stored identities and notification icons stay still.
  const tween = (name, start, end) => from && start !== end
    ? `<animate attributeName="${name}" from="${start}" to="${end}" dur=".4s" calcMode="spline" keySplines=".22 .1 .2 1" fill="freeze"/>`
    : "";
  const [oldSun, oldShade] = from ? paper[from.paletteIndex].split(" ") : [];
  return `<defs>
    <path id="cut" d="${cut(persona)}">${tween("d", from && cut(from), cut(persona))}</path>
    <linearGradient id="paper" x1="${light}%" y1="0" x2="${100 - light}%" y2="100%"><stop stop-color="#${sun}">${tween("stop-color", "#"+oldSun, "#"+sun)}</stop><stop offset="1" stop-color="#${shade}">${tween("stop-color", "#"+oldShade, "#"+shade)}</stop></linearGradient>
    <pattern id="grain" width="8" height="8" patternUnits="userSpaceOnUse"><path d="${textures[patternIndex]}" fill="none" stroke="${p.base}" stroke-width="${line}" stroke-linecap="round"/></pattern>
    <clipPath id="edge"><use href="#cut"/></clipPath></defs>
    <use href="#cut" transform="rotate(${mirror ? -21 : 21} 50 52) translate(0 3)" fill="${p.accent}" opacity=".32"/>
    <g clip-path="url(#edge)">
      <path fill="url(#paper)" d="M0 0h100v100H0z"/>
      <path fill="url(#grain)" opacity=".14" d="M0 0h100v100H0z"/>
      <g transform="translate(${mirror ? 100 : 0} ${lift}) scale(${mirror ? -1 : 1} 1)" fill="#fffdf4" opacity=".44">${scenes[backgroundIndex % 8]}</g>
      <path fill="${p.base}" opacity=".09" d="M-2 70Q24 49 65 68T102 50V100H-2Z"/>
      <ellipse cx="50" cy="91" rx="30" ry="6" fill="${p.ink}" opacity=".13"/>
      <path d="M11 52Q14 23 43 13M20 72Q32 88 46 89" stroke="#fff9e6" fill="none" opacity=".42" stroke-linecap="round"/>
      <path d="${glints[accentIndex]}" transform="${mirror ? "translate(100) scale(-1 1)" : "translate(0)"}" stroke="#fffdf4" stroke-width="1.35" stroke-linecap="round" fill="${[4, 6, 7, 8, 9, 10, 11, 13].includes(accentIndex) ? "#fffdf4" : "none"}" opacity=".74"/>
    </g>`;
}
