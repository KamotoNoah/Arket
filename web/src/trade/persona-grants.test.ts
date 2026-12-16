import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate} from "node:timers/promises";
import {personaGrants} from "./persona-grants";

function hold() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {release = resolve;});
  return {promise, release};
}

test("active grants lead history, with one provisional and one complete snapshot", async () => {
  const first = hold(), heads = hold();
  const attempts: string[] = [], checked: string[] = [], snapshots: number[] = [];
  const active = new Set(Array.from({length: 9}, (_, i) => "trade-" + i));
  let busy = 0, peak = 0;
  const grants = personaGrants({
    current: () => true,
    async authorize(id) {
      attempts.push(id);
      peak = Math.max(peak, ++busy);
      await first.promise;
      busy--;
      return "actor-" + id;
    },
    accepted: () => {},
    failures: () => assert.fail("unexpected grant failure"),
    async checkUpdates(ids) {
      checked.push(...ids);
      await heads.promise;
    },
  });
  const opening = grants.active(active, async () => {snapshots.push(grants.granted.size);});
  const history = grants.request(["history", "trade-4", "history"]);
  const room = grants.request(["history"]);
  await setImmediate();
  assert.deepEqual(attempts, [...active].slice(0, 4));
  first.release();
  await opening;
  assert.ok(await history);
  assert.ok(await room);
  assert.equal(peak, 4);
  assert.deepEqual(snapshots, [4, 9]);
  assert.deepEqual(attempts, [...active, "history"]);
  assert.deepEqual(checked, [...active].slice(0, 4));
  heads.release();
  await setImmediate();
  assert.deepEqual(checked, attempts);
});

test("recent, history and room retries clear only their own failures, even with identical causes", async () => {
  const offline = new Error("offline");
  const denied = new Set(["a", "b", "c"]);
  const checked: string[] = [], visited: string[] = [];
  let unresolved: string[] = [];
  const personas = new Map<string, string>();
  const grants = personaGrants({
    current: () => true,
    async authorize(id) {
      if (denied.has(id)) throw offline;
      return id + "-actor";
    },
    accepted: batch => batch.forEach((actor, id) => personas.set(id, actor)),
    failures: errors => {unresolved = [...errors.keys()];},
    checkUpdates: async ids => {checked.push(...ids);},
  });
  let snapshots = 0;
  await grants.active(new Set(["a", "b", "c", "known"]), async () => {snapshots++;});
  assert.equal(snapshots, 1);
  assert.deepEqual(unresolved, ["a", "b", "c"]);
  denied.delete("a");
  assert.equal(await grants.request(["a", "known"]), true);
  assert.deepEqual(unresolved, ["b", "c"]);
  denied.delete("b");
  assert.equal(await grants.request(["b", "c"]), false);
  assert.deepEqual(unresolved, ["c"]);
  assert.deepEqual([...grants.granted], ["known", "a", "b"]);
  assert.equal(await grants.request(["a", "b", "c"], async id => {visited.push(id);}), false);
  assert.deepEqual(visited, ["a", "b"]);
  denied.delete("c");
  assert.equal(await grants.request(["c"]), true);
  assert.deepEqual(unresolved, []);
  assert.equal(personas.get("c"), "c-actor");
  assert.deepEqual(checked, ["known", "a", "b", "c"]);
});

test("an empty active pass still takes its snapshot", async () => {
  let snapshots = 0;
  const grants = personaGrants({
    current: () => true,
    authorize: async () => assert.fail("unexpected grant"),
    accepted: () => assert.fail("unexpected persona"),
    failures: () => assert.fail("unexpected warning"),
  });
  await grants.active(new Set(), async () => {snapshots++;});
  assert.equal(snapshots, 1);
});

test("replacing an observer discards late successes, errors, visits and queued work", async () => {
  const held = hold(), firstHead = hold();
  const attempts: string[] = [], checked: string[] = [], actors: string[] = [];
  let current = true;
  const grants = personaGrants({
    current: () => current,
    async authorize(id) {
      attempts.push(id);
      if (id.startsWith("late")) await held.promise;
      if (id === "late-error") throw Error("offline");
      return id;
    },
    accepted: batch => actors.push(...batch.values()),
    failures: () => assert.fail("stale warning"),
    checkUpdates: async ids => {checked.push(...ids); await firstHead.promise;},
  });
  await grants.active(new Set(["a"]), async () => {});
  await grants.request(["b"]);
  const pending = grants.request(["late-success", "late-error"], async () => assert.fail("stale visit"));
  const queued = grants.request(["other"]);
  await setImmediate();
  current = false;
  firstHead.release();
  held.release();
  assert.equal(await pending, false);
  assert.equal(await queued, false);
  assert.deepEqual(actors, ["a", "b"]);
  assert.deepEqual(checked, ["a"]);
  assert.deepEqual(attempts, ["a", "b", "late-success", "late-error"]);
});
