import type {WalletActivity} from "./activity";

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
