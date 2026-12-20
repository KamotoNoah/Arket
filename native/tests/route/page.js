(async () => {
  const invoke = window.__TAURI__.core.invoke;
  const select = choice => invoke("set_connection", {choice, retry: false});
  // Android kills the process when changing routes. Its first Direct page
  // shares a WebView with setup, while the final Direct launch starts fresh.
  const android = window.arketAndroidShell;
  const stage = android
    ? (window.arketTorRoute ? "tor" : sessionStorage.getItem("route-test") || "finished")
    : localStorage.getItem("route-test");
  if (location.pathname === "/connection.html") {
    if (android) sessionStorage.setItem("route-test", "direct");
    await select(stage === "tor" ? "tor" : "direct");
    return;
  }
  const origin = "https://route.arket.test:19650";
  if (stage === "finished") {
    await fetch(origin + "/finished");
    return;
  }
  const worker = new Worker("probe.js");
  function check(phase, expected) {
    return new Promise((resolve, reject) => {
      worker.onmessage = ({data}) => data.length === 2 && data.every(value => value === expected)
        ? resolve() : reject(new Error(phase + " " + JSON.stringify(data)));
      worker.postMessage(phase);
    });
  }
  if (stage === "tor") {
    await check("proxied", true);
    const cut = await fetch(origin + "/cut");
    if (await cut.text() !== "cut") throw new Error("Proxy interruption failed");
    await check("interrupted", false);
    if (!android) localStorage.setItem("route-test", "finished");
    await select("direct");
  } else {
    await check("direct", true);
    if (!android) localStorage.setItem("route-test", "tor");
    await select("tor");
  }
})().catch(error => { document.title = "Failed: " + error.message; console.error(error); });
