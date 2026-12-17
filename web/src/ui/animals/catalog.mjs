export const VERSION = "ark-animals-v7";
export const ANIMALS = Object.freeze([
  "Fox",
  "Lynx",
  "Otter",
  "Bear",
  "Wolf",
  "Deer",
  "Rabbit",
  "Owl",
  "Raven",
  "Heron",
  "Koi",
  "Tortoise",
  "Capybara",
  "Raccoon",
  "Elephant",
  "Cat",
]);
export const EXPRESSIONS = Object.freeze(["Attentive", "Curious", "Serene"]);
export const PORTRAIT_COUNT = ANIMALS.length * EXPRESSIONS.length;

// A single palette index determines the name, ink and both paper tones.
export const PALETTES = Object.freeze([
  ["Green", "#293a2d", "#efbd66", "#1b241c", "#dfe8b7", "#91b38a"],
  ["Navy", "#283544", "#f3a18c", "#182632", "#cadbea", "#809ac0"],
  ["Plum", "#493342", "#edb183", "#30232b", "#eed0e3", "#c78eba"],
  ["Teal", "#204744", "#e7d9ae", "#162d2b", "#c2efda", "#74b9b3"],
  ["Brown", "#5d3d31", "#c9b0de", "#39271f", "#f3d6ac", "#c18e6d"],
  ["Indigo", "#343952", "#ded485", "#25283b", "#d4d9fe", "#8e97da"],
  ["Rose", "#593f48", "#b6ca9b", "#33252c", "#ffdbde", "#ed9eaa"],
  ["Grey", "#333738", "#e8c478", "#202425", "#dedfdd", "#9babb1"],
  ["Teal", "#183c49", "#f4d77c", "#102a34", "#c1ebf1", "#67b0c5"],
  ["Rust", "#593331", "#9bcbd4", "#36221f", "#ffd3b2", "#dc8661"],
  ["Navy", "#232b43", "#ec9da9", "#151b2d", "#c0d1ef", "#7e92bb"],
  ["Green", "#284437", "#f2e4c5", "#182b20", "#dbedbe", "#90bf82"],
  ["Red", "#4a2836", "#edca7b", "#301a25", "#ffc9c6", "#df838e"],
  ["Tan", "#4d4537", "#94c6da", "#302b23", "#f2e7cc", "#d4b48b"],
  ["Teal", "#1d4143", "#efb6c1", "#142a2d", "#bbefe2", "#63b6b4"],
  ["Gold", "#4b3e22", "#abc28e", "#302817", "#ffe6ac", "#e3b65f"],
  ["Slate", "#364550", "#f2c982", "#202b33", "#e2ebf2", "#9cb8ca"],
  ["Purple", "#40304d", "#a6d7dc", "#281e32", "#ded4fa", "#b19ada"],
  ["Green", "#254031", "#eea56a", "#18291e", "#d1e6ae", "#76ae87"],
  ["Slate", "#303d47", "#e7bf72", "#1d2830", "#d0dfe4", "#8ea9b4"],
  ["Rose", "#50323e", "#f1dfb7", "#32202a", "#fbd0db", "#d893ad"],
  ["Brown", "#523d35", "#a8c5a4", "#332720", "#f3d9c8", "#c6937b"],
  ["Blue", "#1c3948", "#dedfce", "#122632", "#c2e0ef", "#73a9cc"],
  ["Brown", "#413329", "#a6cfdd", "#2b211b", "#ecd4b6", "#b38c74"],
  ["Purple", "#3b3047", "#e7d982", "#261e30", "#e9d5ff", "#b59dde"],
  ["Sage", "#324535", "#eab4b6", "#202d23", "#e0ebc8", "#a4bd96"],
  ["Rust", "#56352d", "#ece0ba", "#35211d", "#ffdfb0", "#e79560"],
  ["Blue", "#293a56", "#e4dfcc", "#1b2739", "#d1e5fb", "#89afe2"],
  ["Green", "#25423b", "#e7db82", "#182b26", "#cbecd6", "#89c19c"],
  ["Indigo", "#3a3b4c", "#edbd94", "#252633", "#d8ddf9", "#999aca"],
  ["Gold", "#514327", "#8fcbd1", "#332b1a", "#ffeab6", "#efc171"],
  ["Grey", "#3b4140", "#e2a4ad", "#252b29", "#dfe5e1", "#9dadad"],
].map(([colour, base, accent, ink, sun, shade]) =>
  Object.freeze({ colour, base, accent, ink, sun, shade }),
));

export const FRAMINGS = Object.freeze([
  { angle: 0, width: 95 },
  { angle: 0, width: 100 },
  { angle: -4, width: 95 },
  { angle: 4, width: 95 },
]);
export const EMBLEM_COUNT = 32;
