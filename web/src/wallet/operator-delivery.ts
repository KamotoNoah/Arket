import {coordinator} from "../service";
import {RecoveryReplicas, configuredRecoveryRelays} from "./recovery";
import {RecoveryOutbox} from "./recovery-outbox";
import {localRecovery, pendingReplication, saveRecoveryBundle, type SavedRecord} from "./recovery-store";
import {deliveryGroupID, wrapDisputeDelivery} from "./relay-delivery";
import type {BitcoinDisputeDelivery} from "./bitcoin-dispute";

// The operator's (arbiter tab's) side of relay delivery. It has no wallet and
// persists no signing key. One enqueue commits the COMPLETE encrypted bundle
// and its original relay route in a single recovery-store transaction before
// anything is publishable; the existing outbox/scheduler/connections retry
// those exact bytes across reloads and lost acknowledgements, always on the
// persisted route. A relay acknowledgement is transport evidence, never
// recipient receipt or settlement.
const ACTOR = "operator-deliveries";
// One outbox session PER ORIGINAL ROUTE: every pending record publishes only
// on the replicas its own pinned route names, and exact bytes plus
// acknowledgements stay scoped to that route. The generation counter makes a
// close during any awaited read final: no late work starts transport.
const sessions = new Map<string, { replicas: RecoveryReplicas; outbox: RecoveryOutbox }>();
let generation = 0;
const listeners = new Set<() => void>();
const enqueueing = new Map<string, Promise<{ events: number; reused?: true }>>();
export const onDeliveryChanged = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const changed = () => { for (const listener of listeners) listener(); };

// Only the initial enqueue consults the coordinator's advertised route; every
// retry and reopen uses the route persisted with the exact ciphertext.
export async function advertisedRoute(): Promise<string[]> {
  const config=await (await coordinator()).call<import("../api.gen").components["schemas"]["WalletNetwork"]>("configuration");
  const relays = Array.isArray(config?.recoveryRelays) ? config.recoveryRelays : [];
  if (!relays.length) throw new Error("The platform advertises no delivery relays.");
  return configuredRecoveryRelays(relays);
}

async function publish(route: readonly string[], alive: number) {
  const key = route.join(",");
  let session = sessions.get(key);
  if (!session) {
    const replicas = new RecoveryReplicas([...route]);
    if (alive !== generation) { replicas.close(); return; } // Closed while working.
    session = { replicas, outbox: new RecoveryOutbox(ACTOR, replicas, changed, async () => {},
      record => (record.route ?? []).join(",") === key) };
    sessions.set(key, session);
  }
  if (alive !== generation) return;
  session.outbox.wake();
}
export function closeOperatorDelivery() {
  generation++; // Late reads or route fetches cannot reopen a closed session.
  for (const session of sessions.values()) { session.outbox.close(); session.replicas.close(); }
  sessions.clear();
}

// Wrap and persist the complete encrypted bundle and its route in one
// transaction, then publish only those bytes on that route. Concurrent
// enqueues of the same package share one durable attempt.
export function enqueueDisputeDelivery(
  delivery: BitcoinDisputeDelivery, arbiterSecret: Uint8Array, recipientChat: string, tradeID: string, route: readonly string[],
): Promise<{ events: number; reused?: true }> {
  return enqueueWrappedDelivery(delivery,()=>wrapDisputeDelivery(delivery,arbiterSecret,recipientChat),tradeID,route);
}

export function enqueueWrappedDelivery(delivery:BitcoinDisputeDelivery,wrap:()=>ReturnType<typeof wrapDisputeDelivery>,tradeID:string,route:readonly string[]){
  const group = deliveryGroupID(delivery);
  const key = `${tradeID}:${group}`;
  const running = enqueueing.get(key);
  if (running) return running;
  const attempt = (async () => {
    const alive = generation;
    const prefix = `delivery:${tradeID}:`;
    const prior = (await localRecovery(ACTOR, prefix)).filter(record => record.digest === group);
    if (prior.length) {
      const stored = prior.find(record => record.route)?.route;
      await publish(stored ?? route, alive);
      return { events: prior.length, reused: true as const };
    }
    const wraps = wrap();
    const records: SavedRecord[] = wraps.map(wrap => ({
      entity: `${prefix}${wrap.id}`, event: wrap, digest: group, pending: 1 as const, background: 1 as const,
      route: [...route],
    }));
    await saveRecoveryBundle(ACTOR, records);
    if (alive !== generation) return { events: wraps.length }; // Persisted; transport stays closed.
    await publish(route, alive);
    return { events: wraps.length };
  })().finally(() => enqueueing.delete(key));
  enqueueing.set(key, attempt);
  return attempt;
}

// A reopened case resumes its persisted pending deliveries on the routes
// stored with those exact events. No coordinator request is made, and a close
// during the awaited storage read starts no transport.
export async function resumeOperatorDelivery(): Promise<void> {
  const alive = generation;
  const routes=new Set<string>();let after:string|undefined;
  for(;;){
    const pending=await pendingReplication(ACTOR,after);
    if(alive!==generation)return;
    for(const record of pending){
      if(!record.route?.length)continue;
      const route=record.route.join(",");if(routes.has(route))continue;
      routes.add(route);await publish(record.route,alive);
    }
    if(pending.length<4)break;
    after=pending.at(-1)!.entity;
  }
  if (!routes.size) for (const own of sessions.values()) own.outbox.wake();
}

export type DeliveryProgress = { events: number; pending: number; replicas: number };
// Progress for this case's wraps only; the routing p tag stays authenticated
// metadata and never needs scanning every stored delivery.
export async function deliveryProgress(tradeID: string): Promise<DeliveryProgress> {
  const records = await localRecovery(ACTOR, `delivery:${tradeID}:`).catch(() => []);
  const wraps = records.filter(record => record.event?.kind === 1059);
  return {
    events: wraps.length,
    pending: wraps.filter(record => record.pending).length,
    replicas: sessions.size ? [...sessions.values()][0]!.replicas.relays.length : (wraps.find(record => record.route?.length)?.route?.length ?? 0),
  };
}
