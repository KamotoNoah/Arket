export type Guide = {
  id: string;
  title: string;
  intro: string;
  passages: string[];
  html: string;
};

export const topics = [
  { id: "start", title: "Getting started", first: "first-trade" },
  { id: "how", title: "How Arket works", first: "behind-a-trade" },
  { id: "wallet", title: "Using your wallet", first: "receive" },
  { id: "market", title: "Buying and selling", first: "buy" },
  { id: "problems", title: "When something goes wrong", first: "pending" },
] as const;

const files = import.meta.glob<Guide>("./guides/*/*.md", { eager: true, import: "default", query: "?guide" });
const guides = Object.values(files).sort((a, b) => a.title.localeCompare(b.title, "en"));
export const byID = new Map(guides.map(guide => [guide.id, guide]));

export function topicGuides(topic: typeof topics[number]) {
  const first = topic.id + "/" + topic.first;
  return guides.filter(guide => guide.id.startsWith(topic.id + "/"))
    .sort((a, b) => Number(b.id === first) - Number(a.id === first));
}

function normalize(text: string) {
  return text.toLowerCase().normalize("NFKD")
    .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/\b(seed phrase|mnemonic phrase|seed|mnemonic)\b/g, "recovery phrase")
    .replace(/\b(bonds?|collateral)\b/g, "deposit")
    .replace(/\bavatars?\b/g, "portrait")
    .replace(/\brefunds?\b/g, "return");
}

const index = guides.map(guide => ({
  guide,
  title: normalize(guide.title),
  intro: normalize(guide.intro),
  passages: guide.passages.map(normalize),
}));

export function searchGuides(query: string) {
  const phrase = normalize(query);
  const words = phrase.split(" ").filter(word => word && !/^(a|an|the|i|my|to|how|why|where|do|does|is|are|what|can)$/.test(word));
  if (!words.length && phrase) words.push(phrase);
  if (!words.length) return [];
  return index.flatMap(({ guide, title, intro, passages }) => {
    const passageScores = passages.map(line => words.filter(word => line.includes(word)).length);
    let score = 0;
    for (const word of words) {
      if (title.includes(word)) score += 8;
      else if (intro.includes(word)) score += 4;
      else if (passages.some(line => line.includes(word))) score++;
      else return [];
    }
    if (title.includes(phrase)) score += 12;
    const best = Math.max(0, ...passageScores);
    const snippet = best && !words.some(word => intro.includes(word) || title.includes(word))
      ? guide.passages[passageScores.indexOf(best)] : guide.intro;
    return [{ guide, score, snippet }];
  }).sort((a, b) => b.score - a.score);
}
