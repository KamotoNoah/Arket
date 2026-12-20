// A route change can kill the WebView process immediately. Commit the result
// of both negative probes before switching, and consume it on the next Direct
// launch. The server seeing /cut alone cannot prove the probes finished.
function interruptionResult(action) {
  // iOS replaces WKWebViews in the same app and website data store. Use
  // their shared synchronous storage so even the first Direct probe can
  // start without waiting for an IndexedDB open on arket://localhost.
  if (window.arketMobileShell === true) {
    const key = "arket-route-interrupted";
    if (action === "record") {
      localStorage.setItem(key, "true");
      return;
    }
    const interrupted = localStorage.getItem(key) === "true";
    localStorage.removeItem(key);
    return interrupted;
  }
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("arket-route-test", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("checks");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("checks", "readwrite", {durability: "strict"});
      const store = tx.objectStore("checks");
      let result;
      if (action === "record") {
        store.put(true, "interrupted");
      } else {
        result = store.get("interrupted");
        store.delete("interrupted");
      }
      tx.oncomplete = () => resolve(result?.result === true);
      tx.onabort = () => reject(tx.error || new Error("Interruption result was not committed"));
      db.close();
    };
  });
}

let stage = "connection";
// The worker's own deadline starts only after the page, bridge, storage
// and worker script are all ready. Surface stalls before then as well.
const deadline = setTimeout(() => {
  window.reportRouteError(new Error("Page deadline exceeded"), stage);
}, 35000);
(async () => {
  const invoke = window.__TAURI__.core.invoke;
  const select = choice => {
    stage = "switch to " + choice;
    return invoke("set_connection", {choice, retry: false});
  };
  const {saved, status, processRoute} = await invoke("connection_choice");
  if (location.pathname === "/connection.html") {
    // iOS returns here to start the saved Tor route after leaving Direct.
    if (status === "first" && !saved) await select("direct");
    else if (status === "starting" && saved === "tor") await select("tor");
    else throw new Error("Unexpected connection screen: " + status);
    return;
  }
  const tor = window.arketTorRoute === true;
  if (status !== "running" || processRoute !== (tor ? "tor" : "direct")) {
    throw new Error("Wallet route does not match the native connection");
  }
  let worker;
  function check(phase) {
    stage = phase;
    return new Promise((resolve, reject) => {
      worker ??= new Worker("probe.js");
      worker.onerror = event => reject(new Error(event.message || "Worker failed to load"));
      worker.onmessageerror = () => reject(new Error("Unreadable worker result"));
      worker.onmessage = ({data}) => data?.phase === phase && data.ok === true
        ? resolve() : reject(new Error(data?.error || "Invalid worker result"));
      worker.postMessage(phase);
    });
  }
  if (tor) {
    await check("proxied");
    await check("interrupted");
    stage = "save interruption";
    await interruptionResult("record");
    await select("direct");
  } else {
    stage = "read interruption";
    if (await interruptionResult("consume")) {
      await check("recovered");
      stage = "finished";
      await fetch("https://route.arket.test:19650/finished", {cache: "no-store"});
    } else {
      await check("direct");
      await select("tor");
    }
  }
})().catch(error => {
  window.reportRouteError?.(error, stage);
  console.error(error);
}).finally(() => clearTimeout(deadline));
