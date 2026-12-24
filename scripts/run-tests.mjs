import {relative} from "node:path";
import {run} from "node:test";
import {spec} from "node:test/reporters";
import {parseArgs} from "node:util";

// Run the same isolated Node workers as --test. A test's own timeout takes
// precedence. The parent can still interrupt a blocked worker or leaked server.
export function runTests(options, timeout = 180_000, stalled = 240_000) {
  const controller = new AbortController();
  const timers = new Map();
  const setup = options.globalSetupPath;

  function stop(message) {
    if (controller.signal.aborted) return;
    console.error(message);
    process.exitCode = 1;
    controller.abort();
    // An interrupted global hook can itself hold the runner open.
    setTimeout(() => process.exit(1), 5000).unref();
  }

  function watch(file, stage) {
    clearTimeout(timers.get(file));
    timers.delete(file);
    if (!stage || controller.signal.aborted) return;
    const timer = setTimeout(() => {
      stop(`No progress for ${stalled}ms in ${relative(process.cwd(), file)} — ${stage}`);
    }, stalled);
    timers.set(file, timer.unref());
  }

  if (setup) watch(setup, "global setup");
  const tests = run({
    ...options, concurrency: 2, timeout, signal: controller.signal,
    execArgv: ["--import", new URL("./test-worker.mjs", import.meta.url).href],
  });
  // Pass/fail output is buffered in file order. These two events arrive in
  // execution order, including when the other worker has yet to finish.
  tests.on("test:dequeue", ({entryFile, file, name}) => {
    if (!entryFile && setup) watch(setup, null);
    watch(entryFile ?? file, entryFile ? `running ${name}` : "loading test file");
  });
  tests.on("test:complete", ({entryFile, file, name, details}) => {
    if (details.error?.failureType === "testTimeoutFailure")
      stop(`${relative(process.cwd(), entryFile ?? file)} — ${name} — ${details.error.message}`);
    watch(entryFile ?? file, entryFile ? `after ${name} (check fixture cleanup and open handles)` : null);
    if (!timers.size && setup) watch(setup, "global teardown");
  });
  tests.on("test:summary", ({file, success, counts}) => {
    if (file) return;
    if (!counts.tests) console.error("No tests ran.");
    if (!success || !counts.tests) process.exitCode = 1;
  });
  tests.compose(spec).pipe(process.stdout);
}

if (import.meta.main) {
  const {positionals, values} = parseArgs({
    options: {"test-global-setup": {type: "string"}}, allowPositionals: true,
  });
  if (!positionals.length) throw Error("Supply at least one test file or pattern.");
  const selection = positionals.some(path => path.includes("*")) ? {globPatterns: positionals} : {files: positionals};
  runTests({...selection, globalSetupPath: values["test-global-setup"]});
}
