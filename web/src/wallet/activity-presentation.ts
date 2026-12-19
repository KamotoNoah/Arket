import type {ActivityList,WalletActivity,WalletActivityPage} from "./activity";

// Group only the transfers covered by this account's verified trade details.
export function uncoveredActivity(rows:WalletActivity[],covered:ReadonlySet<string>){
  return rows.filter(row=>!row.txid||!covered.has(row.txid));
}

// Only observed ordinary payments celebrate; submitted work and maintenance do not.
export function celebratable(row:WalletActivity):boolean {
  return ["observed","completed"].includes(row.status) &&
    ["Ark transfer","Lightning receive","Lightning send"].includes(row.kind);
}

// A raw Ark credit can later be grouped under its Lightning receipt. Keep
// both identifiers so adding the missing metadata doesn't announce it twice.
export function markPaymentSeen(seen:Set<string>,row:WalletActivity):boolean {
  const credit=row.direction==="in"&&row.txid ? "credit:"+row.txid : undefined;
  const known=seen.has(row.id)||!!credit&&seen.has(credit);
  seen.add(row.id);
  if(credit)seen.add(credit);
  return !known;
}

// Preserve provider ordering for tied observations unless both are committed
// trade updates with an event sequence.
export function activityOrder(a:WalletActivity,b:WalletActivity){
  const time=(b.createdAt??0)-(a.createdAt??0);if(time)return time;
  if(a.eventSequence&&b.eventSequence){const left=BigInt(a.eventSequence),right=BigInt(b.eventSequence);return left===right?0:left>right?-1:1;}
  return 0;
}

// Only completed payments and observed trade movements have a signed amount.
// A quoted send amount excludes fees. Keep fee and total information separate.
export function activitySign(row: WalletActivity): "+" | "−" | "" {
  if (!row.amount || row.kind === "Trade lock" || row.kind === "Ark renewal") return "";
  if (row.kind === "Trade") return !row.net ? "" : row.net > 0 ? "+" : "−";
  if (row.kind === "Bitcoin withdrawal" && row.status === "observed") return "";
  if (!["observed", "completed", "confirmed"].includes(row.status)) return "";
  return row.direction === "in" ? "+" : "−";
}

function sameEntry(a: WalletActivity, b: WalletActivity) {
  const keys = Object.keys(a) as (keyof WalletActivity)[];
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => a[key] === b[key])
  );
}

export function mergeActivityPage(
  current: ActivityList,
  page: WalletActivityPage,
): ActivityList {
  const changed = new Map(
    [...page.items, ...page.updates].map((row) => [row.id, row]),
  );
  const removed = new Set(page.removed);
  const items = current.items.filter((row) => !removed.has(row.id)).map((row) => {
    const update = changed.get(row.id);
    return update && !sameEntry(row, update) ? update : row;
  });
  const known = new Set(items.map((row) => row.id));
  for (const row of page.items)
    if (!known.has(row.id)) {
      items.push(row);
      known.add(row.id);
    }
  return { items, next: page.next };
}
