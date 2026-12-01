import type {WalletActivity} from "./activity";

// Only observed ordinary payments celebrate; submitted work and maintenance do not.
export function celebratable(row:WalletActivity):boolean {
  return ["observed","completed"].includes(row.status) &&
    ["Ark transfer","Lightning receive","Lightning send"].includes(row.kind);
}

// Preserve provider ordering for tied observations unless both are committed
// trade updates with an event sequence.
export function activityOrder(a:WalletActivity,b:WalletActivity){
  const time=(b.createdAt??0)-(a.createdAt??0);if(time)return time;
  if(a.eventSequence&&b.eventSequence){const left=BigInt(a.eventSequence),right=BigInt(b.eventSequence);return left===right?0:left>right?-1:1;}
  return 0;
}
