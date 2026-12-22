// A route change can kill the WebView process immediately. Commit the result
// of all negative probes before switching, and consume it on the next Direct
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
function progress(next) {
  stage = next;
  // Survives a dead proxy and a blocked IPC call on the emulator.
  if (window.arketAndroidShell) document.title = "ARKET_ROUTE_STAGE " + next;
}
// The worker's own deadline starts only after the page, bridge, storage
// and worker script are all ready. Surface stalls before then as well.
const deadline = setTimeout(() => {
  window.reportRouteError(new Error("Page deadline exceeded"), stage);
}, 35000);
(async () => {
  const invoke = window.__TAURI__.core.invoke;
  const select = choice => {
    progress("switch to " + choice);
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
    progress(phase);
    return new Promise((resolve, reject) => {
      worker ??= new Worker("probe.js");
      worker.onerror = event => reject(new Error(event.message || "Worker failed to load"));
      worker.onmessageerror = () => reject(new Error("Unreadable worker result"));
      worker.onmessage = ({data}) => data?.phase === phase && data.ok === true
        ? resolve() : reject(new Error(data?.error || "Invalid worker result"));
      worker.postMessage(phase);
    });
  }
  // Only real shells issue native commands. The Linux Chromium preflight
  // has a mock bridge and a separate server expectation for HTTPS/WSS only.
  const native = window.routeWebViewOnly !== true;
  const relay = (op, fields) => invoke("onion_relay", {request: {id: "fixture", op, ...fields}});
  async function refused(attempt, expected) {
    try {
      await attempt;
    } catch (error) {
      if (String(error?.message ?? error).endsWith(expected)) return;
      throw error;
    }
    throw new Error("Native onion relay unexpectedly available");
  }
  let route;
  if (native) {
    progress("onion descriptor");
    const {torRelays} = await (await fetch("/service.json")).json();
    route = {url: torRelays[0], purpose: "coordinator"};
  }
  if (tor) {
    if (native) {
      progress("native onion");
      await relay("open", route);
      await relay("send", {text: '["REQ","probe",{}]'});
      const batch = await relay("receive");
      if (batch?.length !== 1 || batch[0] !== '["EOSE","probe"]') throw new Error("Wrong onion relay reply");
      await Promise.all([
        refused(relay("receive"), "Onion relay closed.").then(() => progress("waiting for worker after cut")),
        check("proxied").then(() => progress("waiting for onion EOF")),
      ]);
      progress("onion after cut");
      await relay("close");
      await refused(relay("open", route), "Tor connection failed.");
    } else {
      await check("proxied");
    }
    await check("interrupted");
    progress("save interruption");
    await interruptionResult("record");
    await select("direct");
  } else {
    if (native) {
      progress("Direct onion guard");
      await refused(relay("open", route), "Open the Tor wallet first.");
    }
    progress("read interruption");
    if (await interruptionResult("consume")) {
      await check("recovered");
      progress("finished");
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
