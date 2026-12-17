import { RecoveryReplicas, validateReplicas } from "./recovery";
import { saveReplicas } from "./storage";

export class RecoveryReaders {
  #active?: RecoveryReplicas;
  #temporary = new Set<RecoveryReplicas>();

  constructor(private readonly backupKey: Uint8Array) {}

  get active() { return this.#active; }

  ensure(relays: string[]) {
    return this.#active ??= new RecoveryReplicas(relays, this.backupKey);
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

  async adopt(reader: RecoveryReplicas) {
    const locations=await saveReplicas(reader.relays);
    if (reader !== this.#active && this.#temporary.delete(reader)) {
      this.#active?.close();
      this.#active = reader;
    }
    return locations;
  }

  close() {
    this.#active?.close();
    this.#active = undefined;
    for (const reader of this.#temporary) reader.close();
    this.#temporary.clear();
  }
}
