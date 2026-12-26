// Named options keep their full ID in the signed terms. Only the policy
// lookup and the broad Custom filter use the catalog ID instead.
const prefix = "custom:";
export const CUSTOM_NAME_LIMIT = 40;

export function validCustomName(name: string) {
  // Match the coordinator. A pipe separates fields in the trade proofs.
  return name === name.trim() && Array.from(name).length <= CUSTOM_NAME_LIMIT &&
    !/[|\uFFFD\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name) &&
    /[\p{L}\p{N}\p{P}\p{S}]/u.test(name);
}

export function customPaymentID(name: string) {
  return validCustomName(name) ? prefix + name : undefined;
}

export function customPaymentName(method: string) {
  if (typeof method !== "string" || !method.startsWith(prefix)) return;
  const name = method.slice(prefix.length);
  if (validCustomName(name)) return name;
}

export function paymentPolicyID(method: string) {
  return customPaymentName(method) ? "custom" : method;
}

export function matchesPaymentFilter(method: string, filter: string) {
  return !!filter && (method === filter ||
    (filter === "amazon-giftcard" && method.startsWith("amazon-giftcard-")) ||
    (filter === "custom" && !!customPaymentName(method)));
}
