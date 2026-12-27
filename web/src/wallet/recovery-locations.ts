import type { FinancialJournal } from "./financial";
import { RecoveryReplicas, validateReplicas, type RecoveryHead } from "./recovery";
import type { RecoveryOutbox } from "./recovery-outbox";
import { saveReplicas } from "./storage";

type Archive = { journal: FinancialJournal; heads: Map<string, RecoveryHead> };

// A wallet keeps its authenticated journal through the entire optional audit.
// Only a verified, durably saved replacement changes where the outbox writes.
export class RecoveryLocations {
  #active?: RecoveryReplicas;
  #temporary = new Set<RecoveryReplicas>();
  #outbox?: RecoveryOutbox;
  #stopWatch?: () => void;
  #checking = false;
  #closed = false;
  #journal: FinancialJournal;

  constructor(
    private readonly backupKey: Uint8Array,
    journal: FinancialJournal,
    private saved: string[] | undefined,
    private readonly defaults: () => string[] | undefined,
    private readonly createOutbox: (journal: FinancialJournal, reader: RecoveryReplicas) => RecoveryOutbox,
  ) {
    this.#journal = journal;
    const relays = saved ?? defaults();
    if (relays) this.#active = new RecoveryReplicas(relays, backupKey);
  }

  get journal() { return this.#journal; }
  get active() { return this.#active; }
  get outbox() { return this.#outbox; }

  attach() {
    if (this.#closed || this.#checking || this.#outbox) return;
    if (!this.#active) {
      const relays = this.defaults();
      if (!relays) return;
      this.#active = new RecoveryReplicas(relays, this.backupKey);
      this.#journal.invalidateFinalize();
    }
    this.#outbox = this.createOutbox(this.#journal, this.#active);
    this.#outbox.wake();
  }

  borrow(relays: string[]) {
    const urls = validateReplicas(relays);
    const active = this.#active;
    const reader = active?.matches(urls) ? active : new RecoveryReplicas(urls, this.backupKey);
    if (reader !== active) this.#temporary.add(reader);
    return {
      reader,
      release: () => { if (this.#temporary.delete(reader)) reader.close(); },
    };
  }

  #pause() {
    this.#outbox?.close();
    this.#outbox = undefined;
    this.#stopWatch?.();
    this.#stopWatch = undefined;
  }

  async audit(
    relays: string[],
    check: (reader: RecoveryReplicas, original?: string[]) => Promise<Archive>,
    restore: (locations: { relays: string[]; recoveryLocations: string[] }, heads: Archive["heads"]) => Promise<void>,
    invalidate: () => void,
  ) {
    const { reader, release } = this.borrow(relays);
    const current = () => { if (this.#closed) throw new Error("Recovery wallet session changed."); };
    this.#checking = true;
    try {
      // Let an admitted financial phase finish before stopping its outbox.
      this.#journal.invalidateFinalize();
      await this.#journal.run(async () => {});
      current();
      this.#pause();
      const original = this.saved && !reader.matches(this.saved) ? this.saved : undefined;
      const { journal, heads } = await check(reader, original);
      current();
      const recoveryLocations = await saveReplicas(reader.relays, current);
      current();

      // From this point even a failed Lightning restore must resume on the
      // committed locations and their journal. No asynchronous work in between.
      if (this.#temporary.delete(reader)) {
        this.#active?.close();
        this.#active = reader;
      }
      this.saved = reader.relays;
      this.#journal = journal;
      await restore({ relays: reader.relays, recoveryLocations }, heads);
      current();
      const watching = () => !this.#closed && !this.#checking && this.#journal === journal;
      const hint = () => { if (watching()) invalidate(); };
      this.#stopWatch = reader.watch(hint, hint, () => { if (watching()) journal.invalidateFinalize(); });
    } finally {
      release();
      this.#checking = false;
      this.attach();
    }
  }

  close() {
    this.#closed = true;
    this.#pause();
    this.#active?.close();
    this.#active = undefined;
    for (const reader of this.#temporary) reader.close();
    this.#temporary.clear();
  }
}
