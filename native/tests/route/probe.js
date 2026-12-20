// Run in a worker, like wallet traffic. Catch only network rejections from
// fetch and stream reads. Synchronous exceptions and our own deadline fail.
const host = "route.arket.test:19650";

function disconnected(operation, expected) {
  return operation.catch(error => {
    if (!expected() || !(error instanceof TypeError || error?.name === "NetworkError")) throw error;
    return null;
  });
}

async function http(phase, ready, expectDrop) {
  const request = fetch(`https://${host}/${phase}/http`, {cache: "no-store"});
  if (phase === "interrupted") {
    if (await disconnected(request, expectDrop) !== null) throw new Error("HTTP answered after cut");
    return;
  }
  const response = await request;
  if (response.status !== 200) throw new Error("HTTP status " + response.status);
  if (phase !== "proxied") {
    if (await response.text() !== "ok") throw new Error("Wrong HTTP body");
    return;
  }

  // The origin sends a prefix, then holds the rest of the body until /cut.
  const length = Number(response.headers.get("Content-Length"));
  if (!Number.isSafeInteger(length) || length <= 0) throw new Error("Missing HTTP stream length");
  const reader = response.body.getReader();
  let bytes = 0;
  while (true) {
    const chunk = await disconnected(reader.read(), expectDrop);
    if (chunk === null) return;
    if (chunk.done) {
      // WebKit can report EOF instead of rejecting a truncated response.
      if (expectDrop() && bytes > 0 && bytes < length) return;
      throw new Error("HTTP stream finished without interruption");
    }
    if (chunk.value.some(byte => byte !== 120)) throw new Error("Wrong HTTP stream data");
    if (bytes + chunk.value.length >= length) throw new Error("HTTP stream completed");
    if (!bytes && chunk.value.length) ready();
    bytes += chunk.value.length;
  }
}

function socket(phase, ready, expectDrop) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://${host}/${phase}/ws`);
    let received = false;
    ws.onopen = () => {
      if (phase === "interrupted") reject(new Error("WebSocket opened after cut"));
    };
    ws.onmessage = event => {
      if (phase === "interrupted" || received || event.data !== "ok") {
        reject(new Error("Unexpected WebSocket frame"));
      } else if (phase === "proxied") {
        received = true;
        ready();
      } else {
        resolve();
        ws.close();
      }
    };
    ws.onerror = () => expectDrop() ? resolve() : reject(new Error("WebSocket error before cut"));
    ws.onclose = event => {
      if (event.code === 1006 && expectDrop()) resolve();
      else reject(new Error("Unexpected WebSocket close " + event.code));
    };
  });
}

async function probe(phase) {
  let active = 0;
  let ready;
  const bothLive = new Promise(resolve => {
    ready = () => { if (++active === 2) resolve(); };
  });
  let cutting = false;
  const expectDrop = () => cutting || phase === "interrupted";
  const checks = [http(phase, ready, expectDrop), socket(phase, ready, expectDrop)];
  if (phase === "proxied") {
    checks.push(bothLive.then(async () => {
      cutting = true;
      const response = await fetch(`https://${host}/cut`, {cache: "no-store"});
      if (response.status !== 200 || await response.text() !== "cut") throw new Error("Proxy interruption failed");
    }));
  }
  await Promise.all(checks);
}

onmessage = async ({data: phase}) => {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Transport deadline exceeded")), 12000);
  });
  try {
    await Promise.race([probe(phase), deadline]);
    postMessage({phase, ok: true});
  } catch (error) {
    postMessage({phase, error: String(error?.message ?? error)});
  } finally {
    clearTimeout(timer);
  }
};
