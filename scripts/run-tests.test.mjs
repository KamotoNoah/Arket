import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";

function probe(t, body) {
  const cwd = mkdtempSync(join(tmpdir(), "arket-test-runner-"));
  t.after(() => rmSync(cwd, {recursive: true, force: true}));
  const runner = new URL("./run-tests.mjs", import.meta.url);
  writeFileSync(join(cwd, "run.mjs"), `
    import {runTests} from ${JSON.stringify(runner.href)};
    runTests({files: ["fixture.mjs"]}, 500, 2000);
  `);
  writeFileSync(join(cwd, "fixture.mjs"), `import {test} from "node:test";\n${body}`);
  // The probe starts a fresh test runner, independent of this test worker.
  const env = {...process.env};
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["run.mjs"], {cwd, env, encoding: "utf8", timeout: 10_000});
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  return result.stdout + result.stderr;
}

test("ordinary failures still fail the suite", t => {
  const diagnostic = probe(t, 'test("assertion", () => { throw Error("wrong result"); });');
  assert.match(diagnostic, /wrong result/);
});

test("a blocked test reports its own name before the file can exit", t => {
  const diagnostic = probe(t, `
    test("waiting for relay", () => new Promise(resolve => setTimeout(resolve, 15_000)));
  `);
  assert.match(diagnostic, /fixture\.mjs.*waiting for relay.*timed out after 500ms/);
});

test("a synchronous lock wait cannot block the parent watchdog", t => {
  const diagnostic = probe(t, `
    test("waiting for lock", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000));
  `);
  assert.match(diagnostic, /No progress.*fixture\.mjs.*running waiting for lock/);
});

test("a passing test that leaves a worker alive fails during cleanup", t => {
  const diagnostic = probe(t, `
    test("opened relay", () => { setTimeout(() => {}, 15_000); });
  `);
  assert.match(diagnostic, /No progress.*fixture\.mjs.*after opened relay.*cleanup/);
});
