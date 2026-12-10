export type Guide = {
  id: string;
  title: string;
  intro: string;
  passages: string[];
  sections: string[];
  html: string;
};

export const topics = [
  { id: "basics", title: "Getting started", folders: ["start"], order: ["first-trade", "animal-names"] },
  { id: "market", title: "Buying and selling", folders: ["market"], order: ["find-offer", "buy", "sell", "deposits-fees", "create-offer", "trade-updates"] },
  { id: "wallet", title: "Your wallet", folders: ["wallet"], order: ["receive", "send", "balance", "backups", "bitcoin-exit"] },
  { id: "problems", title: "Troubleshooting", folders: ["problems"], order: ["pending", "timers", "cancel-dispute", "connection", "restore"] },
];

export const insideArket = {
  id: "inside-arket",
  title: "Inside Arket",
  articles: [
    { id: "how/escrow-movements", summary: "Track a 5,000-sat deposit through a sale and see where every sat ends up." },
    { id: "how/behind-a-trade", summary: "Who signs each move, including a release, a return or a dispute payout." },
    { id: "how/signing-permissions", summary: "Read the signer and spending rules in an approval popup." },
    { id: "how/coordinator", summary: "Where the platform can act for you, and where it needs a trader’s signature." },
    { id: "how/escrow-renewal", summary: "Why escrow expires, what a renewal preserves and when you pay a fee." },
    { id: "how/nostr", summary: "See who can read a market request, a trade chat or a recovery copy." },
  ],
};

const files = import.meta.glob<Guide>("./guides/*/*.md", { eager: true, import: "default", query: "?guide" });
const guides = Object.values(files).sort((a, b) => a.title.localeCompare(b.title, "en"));
const byID = new Map(guides.map(guide => [guide.id, guide]));

export const technicalGuides = insideArket.articles.map(({ id, summary }) => {
  const guide = byID.get(id);
  if (!guide) throw new Error(`Missing technical guide: ${id}`);
  return { guide, summary };
});

export function topicGuides(topic: typeof topics[number]) {
  const order = new Map(topic.order.map((slug, index) => [slug, index]));
  const rank = (guide: Guide) => order.get(guide.id.split("/")[1]) ?? order.size;
  return guides.filter(guide => topic.folders.includes(guide.id.split("/")[0]))
    .sort((a, b) => rank(a) - rank(b));
}

// Keep previously shared links useful after retiring the setup walkthrough.
export function resolveGuide(route: string) {
  return byID.get(route === "start/create-wallet" ? "wallet/backups" : route);
}

function normalize(text: string) {
  return text.toLowerCase().normalize("NFKD")
    .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/\b(seed phrase|mnemonic phrase|seed|mnemonic)\b/g, "recovery phrase")
    .replace(/\b(bonds?|collateral)\b/g, "deposit")
    .replace(/\bavatars?\b/g, "portrait")
    .replace(/\b(stuck|pending|unconfirmed)\b/g, "pending")
    .replace(/\b(sats|satoshis?)\b/g, "sat")
    .replace(/\bdeposits\b/g, "deposit")
    .replace(/\bfees\b/g, "fee")
    .replace(/\brefunds?\b/g, "return");
}

const index = guides.map(guide => ({
  guide,
  title: normalize(guide.title),
  sections: guide.sections.map(normalize),
  keywords: normalize(guide.id.replace("how/", "Inside Arket technical guides ")),
  intro: normalize(guide.intro),
  passages: guide.passages.map(normalize),
}));

export function searchGuides(query: string) {
  const phrase = normalize(query);
  const words = phrase.split(" ").filter(word => word && !/^(a|an|the|i|my|to|how|why|where|do|does|is|are|what|can|in|on|for|me|it|s|t|of|and)$/.test(word));
  if (!words.length && phrase) words.push(phrase);
  if (!words.length) return [];
  return index.flatMap(({ guide, title, sections, keywords, intro, passages }) => {
    const passageScores = passages.map(line => words.filter(word => line.includes(word)).length);
    let score = 0;
    for (const word of words) {
      if (title.includes(word)) score += 8;
      else if (keywords.includes(word)) score += 6;
      else if (sections.some(section => section.includes(word))) score += 5;
      else if (intro.includes(word)) score += 4;
      else if (passages.some(line => line.includes(word))) score++;
      else return [];
    }
    if (title.includes(phrase) || sections.some(section => section.includes(phrase))) score += 12;
    const best = Math.max(0, ...passageScores);
    const snippet = best && !words.some(word => intro.includes(word) || title.includes(word))
      ? guide.passages[passageScores.indexOf(best)] : guide.intro;
    return [{ guide, score, snippet }];
  }).sort((a, b) => b.score - a.score);
}
