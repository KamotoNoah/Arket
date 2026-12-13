import { finalizeEvent, type Event } from "nostr-tools/pure";
import { NETWORK, type Trade } from "../protocol";
import { details, participant, roleOf, type TradeMember } from "../trade/model";
import { read } from "../trade/storage";
import type { BitcoinDisputeDelivery } from "./bitcoin-dispute";
import { tradeActor, tradeChatKey, tradeIdentity, type WalletKeys } from "./keys";
import { decodeRecovery, type RecoveryReplicas } from "./recovery";
import { recoveryRecord, recoveryRecordKeys } from "./recovery-store";
import { DisputeDeliveryStorageError, assembleDelivery, DeliveryAssembly, unwrapDeliveryWrap } from "./relay-delivery";

type ReplicaRoutes = Pick<RecoveryReplicas, "relays" | "watchDeliveries">;
type Route = { trade: string; arbiter: string };
type DeliveryStatus = "pending" | "saved" | "failed" | "incomplete";

class MissingTradeContext extends Error {
  constructor() {
    super("Restore the saved trade before continuing the unilateral exit.");
  }
}

async function readStorage<T>(read: () => Promise<T>) {
  try { return await read(); }
  catch (cause) { throw new DisputeDeliveryStorageError("Could not read the dispute recovery records.", { cause }); }
}

export async function readDisputeTrade(keys: WalletKeys, tradeID: string, current: () => void) {
  const context = await readStorage(() => recoveryRecord(keys.accountID, `trade-context:${tradeID}`));
  current();
  if (!context) return undefined;
  const record = decodeRecovery(keys.recovery, context.event, context.parts);
  const trade = record.payload.trade as Trade | undefined;
  return record.payload.kind === "trade-context" && trade?.id === tradeID ? trade : undefined;
}

// One recipient session owns the subscriptions, bounded assembly, and local
// admission retries. Both file and relay imports use the same recovery record.
export class DisputeDeliveries {
  private closed = false;
  private routes = new Map<string, Route>();
  private subscription?: { replicas: ReplicaRoutes; stop: ReturnType<ReplicaRoutes["watchDeliveries"]> };
  private requested?: ReplicaRoutes;
  private refreshAgain = false;
  private refreshing?: Promise<void>;
  private assembly = new DeliveryAssembly();
  private saved = new Set<string>();
  private statuses = new Map<string, DeliveryStatus>();
  private imports = new Map<string, Promise<void>>();

  constructor(
    private keys: WalletKeys,
    private current: () => boolean,
    private changed: (trade: string, status: DeliveryStatus | undefined, note?: string) => void,
    private retained: (newRecord: boolean) => void,
  ) {}

  private active() { return !this.closed && this.current(); }

  private report(trade: string, status: DeliveryStatus | undefined, note?: string) {
    // A relay gap is only about discovery. It must never replace a package
    // result, and a successful read can only clear a previous gap.
    if (status === undefined) {
      if (this.statuses.get(trade) !== "incomplete") return;
      this.statuses.delete(trade);
    } else {
      if (status === "incomplete" && (this.saved.has(trade) || this.statuses.has(trade))) return;
      this.statuses.set(trade, status);
    }
    this.changed(trade, status, note);
  }

  private guard = () => {
    if (!this.active()) throw new Error("Wallet session changed.");
  };

  private invited = new Set<string>();

  include(trade: string) {
    this.invited.add(trade);
  }

  refresh(replicas: ReplicaRoutes): Promise<void> {
    if (!this.active() || !this.invited.size) return Promise.resolve();
    this.requested = replicas;
    this.refreshAgain = true;
    return this.refreshing ??= this.installRequested();
  }

  private async installRequested() {
    try {
      while (this.refreshAgain && this.active()) {
        this.refreshAgain = false;
        const replicas = this.requested!;
        try {
          await this.install(replicas);
        } catch (error) {
          if (!this.refreshAgain && this.active()) throw error;
        }
      }
    } finally {
      this.refreshing = undefined;
    }
  }

  private async install(replicas: ReplicaRoutes) {
    const members = await Promise.all(Array.from(this.invited, id => read<TradeMember>("members", id)));
    if (!this.active() || this.requested !== replicas) return;
    const routes = new Map<string, Route>();
    for (const member of members) {
      if (!member || member.protocol !== "arket.market.v1" || member.coordinator.network !== NETWORK || !member.coordinator.authority) continue;
      const identity = tradeIdentity(this.keys, member.id);
      if (member.actor === identity.actor)
        routes.set(identity.chatPublicKey, { trade: member.id, arbiter: member.coordinator.authority });
    }
    // Each subscription closes over its own authenticated routes. Replacing
    // a replica owner requires a fresh subscription even at identical URLs.
    if (this.subscription?.replicas === replicas && routes.size === this.routes.size &&
      [...routes].every(([chat, route]) => {
        const installed = this.routes.get(chat);
        return installed?.trade === route.trade && installed.arbiter === route.arbiter;
      })) return;
    for (const {trade} of routes.values()) {
      if (this.saved.has(trade)) continue;
      const saved = await this.hasSaved(trade);
      if (!this.active() || this.requested !== replicas) return;
      if (saved) this.saved.add(trade);
    }
    this.subscription?.stop();
    this.subscription = undefined;
    this.routes = new Map();
    if (!routes.size) return;

    const receives = () => this.active() && this.routes === routes;
    const coverage = (recipients: string[], status: "incomplete" | undefined) => {
      if (!receives()) return;
      for (const recipient of recipients) {
        const route = routes.get(recipient);
        if (route) this.report(route.trade, status);
      }
    };
    this.routes = routes;
    try {
      const stop = replicas.watchDeliveries([...routes.keys()], wrap => {
        if (!receives()) return true;
        const recipient = wrap.tags.find(tag => tag[0] === "p")?.[1];
        const route = recipient ? routes.get(recipient) : undefined;
        return route ? this.receive(wrap, route) : true;
      }, recipients => coverage(recipients, "incomplete"), async (recipient, event) => {
        const route = routes.get(recipient);
        if (!receives() || !route || event.kind !== 22242 || event.content !== "" || event.tags.length !== 2 ||
          !event.tags.some(tag => tag[0] === "relay" && replicas.relays.includes(tag[1])) ||
          !event.tags.some(tag => tag[0] === "challenge" && tag.length === 2))
          throw new Error("Delivery authentication differs from its trade route.");
        const chat = tradeChatKey(this.keys, route.trade);
        try { return finalizeEvent(event, chat); } finally { chat.fill(0); }
      }, recipients => coverage(recipients, undefined));
      this.subscription = {replicas, stop};
    } catch {
      this.routes = new Map();
      this.report([...routes.values()].at(-1)!.trade, "failed", "This wallet has more known trades than delivery subscriptions support.");
    }
  }

  private hasSaved(trade: string) {
    return recoveryRecordKeys(this.keys.accountID, `bitcoin-outcome:${trade}:`).then(records => records.length > 0);
  }

  async state(trade: string): Promise<{ status: "none" | "pending" | "saved" }> {
    this.guard();
    const saved = await this.hasSaved(trade);
    this.guard();
    return { status: saved ? "saved" : this.assembly.pendingTrades().includes(trade) ? "pending" : "none" };
  }

  async importFile(trade: Trade, delivery: BitcoinDisputeDelivery) {
    const summary = await this.admit(trade, delivery);
    this.guard();
    this.markSaved(trade.id, false);
    return summary;
  }

  private async admit(trade: Trade, delivery: BitcoinDisputeDelivery) {
    this.guard();
    const d = details(trade);
    const member = await readStorage(() => read<TradeMember>("members", trade.id));
    this.guard();
    const role = roleOf(trade, tradeActor(this.keys, trade.id));
    if (!member || !role || member.protocol !== "arket.market.v1" || member.generation !== d.generation ||
      member.actor !== participant(trade, role).actor || member.address !== participant(trade, role).address ||
      member.coordinator.network !== NETWORK || member.coordinator.authority !== d.arbiter)
      throw new MissingTradeContext();
    const {retainBitcoinDispute} = await import("./bitcoin-dispute");
    this.guard();
    return (await retainBitcoinDispute(trade, delivery, this.keys, this.guard)).summary;
  }

  private markSaved(trade: string, newRecord: boolean) {
    this.saved.add(trade);
    this.retained(newRecord);
    this.report(trade, "saved");
  }

  private receive(wrap: Event, route: Route): boolean {
    const chat = tradeChatKey(this.keys, route.trade);
    let chunk;
    try { chunk = unwrapDeliveryWrap(wrap, chat, route.arbiter); } finally { chat.fill(0); }
    if (!chunk) return true;
    const added = this.assembly.add(chunk, route.trade);
    if (added.backpressure) return false;
    if (added.ready) void this.admitGroup(chunk.group, route.trade, added.ready);
    else if (added.pending && !this.saved.has(route.trade)) this.report(route.trade, "pending");
    return true;
  }

  private admitGroup(group: string, tradeID: string, complete?: BitcoinDisputeDelivery): Promise<void> {
    const running = this.imports.get(group);
    if (running) return running;
    const pass = this.retainGroup(group, tradeID, complete).finally(() => { this.imports.delete(group); });
    this.imports.set(group, pass);
    return pass;
  }

  private async retainGroup(group: string, tradeID: string, complete?: BitcoinDisputeDelivery) {
    try {
      const trade = await readDisputeTrade(this.keys, tradeID, this.guard);
      this.guard();
      if (!trade) throw new MissingTradeContext();
      const delivery = complete ?? assembleDelivery(group, this.assembly.groupFor(group)!.chunks);
      if (delivery) {
        const summary = await this.admit(trade, delivery);
        this.guard();
        this.markSaved(tradeID, !!summary);
      }
    } catch (error) {
      if (!this.active()) return;
      if (error instanceof MissingTradeContext || error instanceof DisputeDeliveryStorageError) {
        if (!this.saved.has(tradeID)) this.report(tradeID, "pending");
        return; // Retry this exact group when trade context or storage recovers.
      }
      this.report(tradeID, "failed", (error instanceof Error && error.message.slice(0, 160)) || "This delivery could not be verified.");
    }
    this.assembly.commit(group);
    this.subscription?.stop.wake();
  }

  async retry(trade?: string) {
    for (const entry of this.assembly.completeGroups(trade)) {
      if (!this.active()) return;
      await this.admitGroup(entry.group, entry.trade);
    }
  }

  close() {
    this.closed = true;
    this.requested = undefined;
    this.subscription?.stop();
    this.subscription = undefined;
    this.routes.clear();
    this.assembly.close();
    this.saved.clear();
    this.statuses.clear();
  }
}
