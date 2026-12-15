export type Guide = {
  id: string;
  title: string;
  intro: string;
  passages: string[];
  sections: string[];
  sectionIDs: string[];
  html: string;
};

const files = import.meta.glob<Guide>("./guides/*/*.md", { eager: true, import: "default", query: "?guide" });
const byID = new Map(Object.values(files).map(guide => [guide.id, guide]));

const redirects = new Map([
  ["start/trade-funds#why-settle-on-ark", "start/trade-funds#buying-bitcoin-on-ark"],
  ["start/trade-funds#the-payout-doesnt-need-lightning", "start/trade-funds#buying-bitcoin-on-ark"],
  ["start/trade-funds#who-holds-the-bitcoin-during-a-trade", "start/trade-funds#how-does-trade-escrow-work"],
  ["start/trade-funds#arket-cant-release-escrow-alone", "start/trade-funds#how-does-trade-escrow-work"],
  ["start/trade-funds#what-if-my-bank-takes-a-few-days", "start/trade-funds#instant-payments-and-bank-transfers"],
  ["start/trade-funds#when-a-bank-transfer-takes-days", "start/trade-funds#instant-payments-and-bank-transfers"],
  ["start/trade-funds#a-new-face-with-your-history-intact", "start/trade-funds#trade-personas-and-privacy"],
  ["start/trade-funds#two-names-one-trade-history", "start/trade-funds#trade-personas-and-privacy"],
  ["start/create-wallet", "wallet/backups"],
  ["market/find-offer", "market/create-offer"],
  ["wallet/send", "wallet/receive"],
  ["how/coordinator", "how/behind-a-trade"],
  ["market/buy", "start/first-trade"],
  ["market/sell", "start/first-trade"],
  ["market/trade-updates", "problems/trade-payment"],
  ["problems/timers", "problems/trade-payment"],
  ["problems/pending", "wallet/balance#did-my-wallet-payment-go-through"],
  ["problems/restore", "wallet/backups#move-to-a-new-device"],
  ["how/signing-permissions", "how/behind-a-trade#what-am-i-signing"],
  ["how/escrow-renewal", "how/behind-a-trade#what-happens-when-escrow-renews"],
]);

export function resolveGuide(route: string) {
  const [id, section] = (redirects.get(route) ?? route).split("#");
  const guide = byID.get(id);
  const index = section && guide ? guide.sectionIDs.indexOf(section) : -1;
  return { guide, sectionID: index >= 0 ? `guide-section-${index + 1}` : undefined };
}

function entry(id: string, summary: string, aliases: string[] = []) {
  const guide = byID.get(id);
  if (!guide) throw new Error(`Missing help guide: ${id}`);
  return { guide, summary, aliases };
}

export const overview = entry("start/trade-funds", "Follow a deposit, trade payout and withdrawal.",
  ["trade funds", "where does my payout go", "self custody", "non custodial", "self custodial", "custody", "inbound capacity", "lightning capacity", "payout invoice", "cold storage"]);

export const features = [
  { ...overview, art: "market-ark" },
  { ...entry("start/animal-names", "Keep your standing across new identities.",
    ["pseudonym", "pseudonymous", "can anyone link my trades", "who can see my name", "standing", "reputation", "animal", "change persona"]), art: "market-persona" },
];

const escrow = entry("how/behind-a-trade", "Who signs, what renews and what happens in a dispute.",
  ["escrow", "who controls escrow", "is my bitcoin safe", "what am I signing", "2 of 3", "escrow renewal", "renewal pending", "signing key", "key rotation", "multisig"]);

export const topics = [
  { id: "market", title: "Buying and selling", articles: [
    entry("start/first-trade", "From accepting an offer to paying and releasing Bitcoin.",
      ["buy bitcoin", "sell bitcoin", "pay a seller", "I’ve sent", "release bitcoin", "trade receipt", "how to get started",
        "no bitcoin", "buy bitcoin without bitcoin", "buy bitcoin with no deposit", "buy bitcoin without deposit", "why do I need a deposit"]),
    entry("market/create-offer", "Set the price, payment method and time limits.", ["post an offer", "no offers", "create an offer"]),
    entry("market/deposits-fees", "See what comes back after fees.", ["fees", "how much does it cost", "trade fees"]),
  ] },
  { id: "trade", title: "In a trade", articles: [
    entry("problems/trade-payment", "Late payments, missing Bitcoin, missed deadlines and expired offers.",
      ["where is my bitcoin", "missing payment", "paid but no bitcoin", "seller not responding", "seller won’t release",
        "seller hasn’t released bitcoin", "paid twice", "money stuck", "money missing", "trade stuck", "how long can I wait",
        "waiting for maker approval", "chat closed", "order expired", "I paid the seller", "trade updates",
        "android notifications", "trade sync", "reminders", "checking your saved contribution", "compensation pending"]),
    entry("problems/cancel-dispute", "Who decides and what you could lose.", ["cancel trade", "open dispute", "trade dispute"]),
    escrow,
  ] },
  { id: "wallet", title: "Your wallet", articles: [
    entry("wallet/receive", "Move Bitcoin on-chain, on Ark or over Lightning.", ["add funds", "top up", "shortfall", "deposit bitcoin", "fund my wallet", "withdraw", "withdraw bitcoin", "send bitcoin", "receive bitcoin", "qr code", "invoice", "lightning"]),
    entry("wallet/balance", "Find reserved, locked or incoming sats. Check a pending payment.",
      ["where are my sats", "balance wrong", "locked funds", "bitcoin missing", "missing bitcoin", "wallet payment missing", "lightning refund", "wallet payment stuck"]),
    entry("wallet/renewal", "Offline renewal and what it can cost.", ["offline renewal"]),
  ] },
  { id: "recovery", title: "Backup and recovery", articles: [
    entry("wallet/backups", "Lost phone, forgotten password, restore wallet, archive check or missing trades.",
      ["backup", "recovery phrase", "recover my account", "account recovery", "restore wallet", "reset password", "lost my phone", "forgot password"]),
    entry("problems/connection", "Reconnect your wallet or reset Tor.", ["connection failed", "offline", "not connected"]),
    entry("wallet/bitcoin-exit", "Recover eligible funds on the Bitcoin blockchain.", ["unilateral exit"]),
  ] },
];

export const insideArket = {
  id: "inside-arket",
  title: "Inside Arket",
  articles: [
    entry("how/ark", "How Ark handles on-chain payments and Lightning swaps.", ["what is Ark", "how does Ark work", "what is a VTXO"]),
    escrow,
    entry("how/escrow-movements", "Follow each transaction in a 100,000-sat sale.", ["PSBT"]),
    entry("how/checkpoints", "Why the wallet waits for the provider’s payout signature.",
      ["checkpoint", "checkpoint signatures", "one-shot submission", "two-phase submission", "operator reclaim", "Ark provider trust"]),
    entry("how/nostr", "What the relay, Arket and your partner can see.", ["is chat private", "privacy", "encrypted chat"]),
  ],
};

function normalize(text: string) {
  return text.toLowerCase().normalize("NFKD")
    .replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/\b(seed phrase|mnemonic phrase|seed|mnemonic|recovery words)\b/g, "recovery phrase")
    .replace(/\b(bonds?|collateral|deposits)\b/g, "deposit")
    .replace(/\breputation\b/g, "standing")
    .replace(/\bon chain\b/g, "onchain")
    .replace(/\b(buy|sell|send|post|withdraw)ing\b/g, "$1")
    .replace(/\breceiving\b/g, "receive")
    .replace(/\b(released|releasing)\b/g, "release")
    .replace(/\borders?\b/g, "offer")
    .replace(/\blose\b/g, "lost")
    .replace(/\bsees\b/g, "see")
    .replace(/\bmoney back\b/g, "deposit back")
    .replace(/\b(cannot|can t|hasn t|haven t|don t|didn t|isn t|won t)\b/g, " ")
    .replace(/\bavatars?\b/g, "portrait")
    .replace(/\b(stuck|pending|unconfirmed)\b/g, "pending")
    .replace(/\b(sats|satoshis?)\b/g, "sat")
    .replace(/\bfees\b/g, "fee")
    .replace(/\brefunds?\b/g, "return")
    .replace(/\bbtc\b/g, "bitcoin")
    .replace(/\b(back up|backups)\b/g, "backup")
    .replace(/\b(payments|trades|offers|timers|messages|disputes|premiums|vtxos|psbts|checkpoints)\b/g, word => word.slice(0, -1));
}

const entries = [
  ...features,
  ...topics.flatMap(topic => topic.articles),
  ...insideArket.articles.filter(article => article !== escrow),
];
const indexed = new Set(entries.map(({ guide }) => guide.id));
if (indexed.size !== byID.size || indexed.size !== entries.length)
  throw new Error("List each help guide once in the directory.");

const stopWords = new Set(
  "a an the i my to how why where do does is are what can in on for me it s t of and did has have ve when you we both but with will if want".split(" "),
);

function terms(phrase: string) {
  return phrase.split(" ").filter(word => word && !stopWords.has(word));
}

const index = entries.map(({ guide, summary, aliases }) => ({
  aliases: aliases.map(alias => terms(normalize(alias)).join(" ")),
  guide,
  title: normalize(guide.title),
  sections: guide.sections.map(normalize),
  keywords: normalize(guide.id.replace("how/", "Inside Arket technical guides ") + " " + summary),
  intro: normalize(guide.intro),
  passages: guide.passages.map(normalize),
}));

// Prefer whole words over prefixes. In particular, “Ark” and “Arket” are different.
function matches(line: string, word: string) {
  return (" " + line + " ").includes(" " + word + " ");
}

export function searchGuides(query: string) {
  const phrase = normalize(query);
  const words = terms(phrase);
  if (!words.length) return [];
  const key = words.join(" ");
  return index.flatMap(({ guide, aliases, title, sections, keywords, intro, passages }) => {
    const alias = aliases.includes(key);
    let score = alias ? 100 : 0;
    for (const word of words) {
      if (matches(title, word)) score += 8;
      else if (matches(keywords, word)) score += 6;
      else if (sections.some(section => matches(section, word))) score += 5;
      else if (matches(intro, word)) score += 4;
      else if (passages.some(line => matches(line, word))) score++;
      else if (word.length >= 3 && [title, keywords, intro, ...passages].some(line => (" " + line).includes(" " + word))) score++;
      else if (!alias) return [];
    }
    if (matches(title, phrase) || sections.some(section => matches(section, phrase))) score += 12;
    const hits = (line: string) => words.filter(word => matches(line, word)).length;
    const passageScores = passages.map(line => sections.includes(line) ? 0 : hits(line));
    const best = Math.max(0, ...passageScores);
    const snippet = best > hits(intro) && (!alias || best === words.length)
      ? guide.passages[passageScores.indexOf(best)] : guide.intro;
    return [{ guide, score, snippet }];
  }).sort((a, b) => b.score - a.score);
}
