import { installed } from "./installed";
import { nativeTor } from "./tor-capability";
import { onionWebSocket, type OnionReply, type OnionRequest, type RelayPurpose } from "./onion-socket";
import { parseRelayURL } from "./relay-url";

// Only the admitted Tor wallet page can own sockets. The worker supplies
// neither native command names nor IDs, proxy addresses, headers or credentials.
export function bindOnionRelays(worker: Worker): () => void {
  const shell = installed;
  if (!nativeTor || !shell) return () => {};
  const active = new Set<()=>void>();
  const connect = (event:MessageEvent<{onionRelay?:{url:string;purpose:RelayPurpose}}>) => {
    const relay = event.data?.onionRelay;
    const port = event.ports[0];
    if (!relay || !port) return;
    const {url,purpose} = relay;
    const id = crypto.randomUUID();
    const reply = (message:OnionReply) => port.postMessage(message);
    const release = async () => {
      try { await shell.invoke("onion_relay",{request:{op:"close",id}}); }
      catch { /* The native session may have ended already. */ }
    };
    const close = () => {
      if (!active.delete(close)) return;
      reply({op:"close"});
      port.close();
      void release();
    };
    active.add(close);
    port.onmessageerror = close;
    let opened = false;
    port.onmessage = async ({data}:MessageEvent<OnionRequest>) => {
      if (!active.has(close)) return;
      try {
        if (!opened || data.op === "close") return close();
        if (data.op === "send" && typeof data.text === "string") {
          await shell.invoke("onion_relay",{request:{op:"send",id,text:data.text}});
          if (active.has(close)) reply({op:"sent"});
        } else if (data.op === "receive") {
          const messages = await shell.invoke<string[]>("onion_relay",{request:{op:"receive",id}});
          if (!Array.isArray(messages) || !messages.length || messages.some(m=>typeof m!=="string"))
            return close();
          if (active.has(close)) reply({op:"messages",messages});
        } else close();
      } catch { close(); }
    };
    void (async () => {
      if ((purpose !== "coordinator" && purpose !== "recovery") || !onionWebSocket(parseRelayURL(url)))
        return close();
      await shell.invoke("onion_relay",{request:{op:"open",id,url,purpose}});
      // A timeout or worker replacement may have raced native registration.
      if (!active.has(close)) return release();
      opened = true;
      reply({op:"open"});
    })().catch(close);
  };
  const disconnect = () => { for (const close of active) close(); };
  worker.addEventListener("message",connect);
  globalThis.addEventListener("pagehide",disconnect);
  return () => {
    worker.removeEventListener("message",connect);
    globalThis.removeEventListener("pagehide",disconnect);
    disconnect();
  };
}
