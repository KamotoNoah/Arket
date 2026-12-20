// A route change can kill the WebView process immediately. Commit the result
// of both negative probes before switching, and consume it on the next Direct
// launch. The server seeing /cut alone cannot prove the probes finished.
function interruptionResult(action) {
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

(async () => {
  const invoke = window.__TAURI__.core.invoke;
  const select = choice => invoke("set_connection", {choice, retry: false});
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
  const origin = "https://route.arket.test:19650";
  if (!tor && await interruptionResult("consume")) {
    await fetch(origin + "/finished");
    return;
  }
  const worker = new Worker("probe.js");
  function check(phase, expected) {
    return new Promise((resolve, reject) => {
      worker.onerror = event => reject(new Error(phase + ": " + event.message));
      worker.onmessage = ({data}) => data.length === 2 && data.every(value => value === expected)
        ? resolve() : reject(new Error(phase + " " + JSON.stringify(data)));
      worker.postMessage(phase);
    });
  }
  if (tor) {
    await check("proxied", true);
    const cut = await fetch(origin + "/cut");
    if (await cut.text() !== "cut") throw new Error("Proxy interruption failed");
    await check("interrupted", false);
    await interruptionResult("record");
    await select("direct");
  } else {
    await check("direct", true);
    await select("tor");
  }
})().catch(error => { document.title = "Failed: " + error.message; console.error(error); });
