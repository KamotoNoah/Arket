// Executed as a worker, just like remote requests made by the wallet.
const host = "route.arket.test:19650";
async function probe(phase) {
  const response = await fetch(`https://${host}/${phase}/http`, {
    cache: "no-store", signal: AbortSignal.timeout(6000),
  });
  return await response.text() === "ok";
}
function socket(phase) {
  return new Promise(resolve => {
    const ws = new WebSocket(`wss://${host}/${phase}/ws`);
    const finish = ok => { clearTimeout(timer); ws.close(); resolve(ok); };
    const timer = setTimeout(() => finish(false), 6000);
    ws.onmessage = event => finish(event.data === "ok");
    ws.onerror = () => finish(false);
  });
}
onmessage = async ({data}) => {
  const results = await Promise.allSettled([probe(data), socket(data)]);
  postMessage(results.map(result => result.status === "fulfilled" && result.value));
};
