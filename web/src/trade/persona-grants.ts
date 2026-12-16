const batchSize = 4;

// One observer pass schedules persona grants. The channel still owns challenge
// signing, token replacement and authorization for each private read.
export function personaGrants(options: {
  current: () => boolean;
  authorize: (id: string) => Promise<string>;
  accepted: (personas: ReadonlyMap<string, string>) => void;
  failures: (errors: ReadonlyMap<string, unknown>) => void;
  checkUpdates?: (ids: string[]) => Promise<void>;
}) {
  const granted = new Set<string>();
  const failures = new Map<string, unknown>();
  let tail = Promise.resolve(), opening = Promise.resolve(), updates = Promise.resolve();

  function batch(ids: string[]) {
    const work = tail.then(async () => {
      if (!options.current()) return;
      // A queued history or room request can overlap a grant in flight.
      const needed = ids.filter(id => !granted.has(id));
      if (!needed.length) return;
      const results = await Promise.allSettled(needed.map(async id => options.authorize(id)));
      if (!options.current()) return;
      const accepted = new Map<string, string>();
      let changed = false;
      for (const [index, result] of results.entries()) {
        const id = needed[index];
        if (result.status === "rejected") {
          failures.set(id, result.reason);
          changed = true;
        } else {
          if (failures.delete(id)) changed = true;
          granted.add(id);
          accepted.set(id, result.value);
        }
      }
      if (changed) options.failures(failures);
      if (!accepted.size) return;
      options.accepted(accepted);
      // A slow update head must not hold up the next grant or snapshot.
      const check = options.checkUpdates;
      if (check) updates = updates.then(() => {
        if (options.current()) return check([...accepted.keys()]);
      });
    });
    tail = work;
    return work;
  }

  function active(priority: ReadonlySet<string>, snapshot: () => Promise<void>) {
    const ids = [...priority];
    opening = (async () => {
      // Show a provisional page after the first batch, then replace it once
      // all active grants settle. An empty account still needs a snapshot.
      for (let i = 0; i < Math.max(1, ids.length) && options.current(); i += batchSize) {
        await batch(ids.slice(i, i + batchSize));
        if (options.current() && (i === 0 || i + batchSize >= ids.length)) await snapshot();
      }
    })();
    return opening;
  }

  async function request(ids: readonly string[], visit?: (id: string) => Promise<void>) {
    await opening;
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length && options.current(); i += batchSize) {
      const group = unique.slice(i, i + batchSize);
      await batch(group);
      if (visit && options.current()) await Promise.all(group.filter(id => granted.has(id)).map(id => visit(id)));
    }
    return options.current() && unique.every(id => granted.has(id));
  }

  return {active, request, granted: granted as ReadonlySet<string>};
}
