import { parseRelayURL } from "./relay-url";
import { nativeTor } from "./tor-capability";

export type RelayPurpose = "coordinator" | "recovery";
export type OnionRequest = {op:"send";text:string} | {op:"receive"} | {op:"close"};
export type OnionReply = {op:"open"} | {op:"sent"} | {op:"messages";messages:string[]} | {op:"close"};

export const onionWebSocket = (url: URL) =>
  url.protocol === "ws:" && /^[a-z2-7]{56}\.onion$/.test(url.hostname);

const maxMessage = 256 * 1024; // strfry's WebSocket payload limit
type Write = {text:string; bytes:number; signal?:AbortSignal; resolve:()=>void; reject:(error:Error)=>void};

// The wallet worker owns Nostr, including authentication and retries. Each
// socket gets a private port to the page, the sole owner of the native bridge.
export class OnionSocket {
  readyState: number = WebSocket.CONNECTING;
  onopen: (()=>void) | null = null;
  onmessage: ((event:{data:string})=>void) | null = null;
  onerror: (()=>void) | null = null;
  onclose: ((event:{code:number})=>void) | null = null;
  private readonly port: MessagePort;
  private readonly writes: Write[] = [];
  private queuedBytes = 0;

  constructor(url: string, purpose: RelayPurpose) {
    if (!nativeTor || !onionWebSocket(parseRelayURL(url)))
      throw new Error("An onion relay requires Tor mode.");
    const {port1,port2} = new MessageChannel();
    this.port = port1;
    port1.onmessage = (event:MessageEvent<OnionReply>) => this.reply(event.data);
    port1.onmessageerror = () => this.finish(true);
    self.postMessage({onionRelay:{url,purpose}}, [port2]);
  }

  private post(request: OnionRequest) {
    this.port.postMessage(request);
  }

  private reply(reply: OnionReply) {
    if (this.readyState === WebSocket.CLOSED) return;
    switch (reply.op) {
      case "open":
        this.readyState = WebSocket.OPEN;
        this.onopen?.();
        break;
      case "sent": {
        const sent = this.writes.shift();
        if (!sent) return this.finish(true);
        this.queuedBytes -= sent.bytes;
        sent.resolve();
        this.flush();
        return;
      }
      case "messages":
        for (const data of reply.messages) {
          if (this.readyState !== WebSocket.OPEN) return;
          this.onmessage?.({data});
        }
        break;
      case "close":
        return this.finish(true);
    }
    // Pull just one batch at a time, even during a large recovery read.
    if (this.readyState === WebSocket.OPEN) this.post({op:"receive"});
  }

  // nostr-tools expects synchronous send(). The coordinator can also wait for
  // the actual write before producing its next chunk, keeping large runs bounded.
  send(text:string) {
    void this.write(text).catch(()=>{}); // failures close the relay
  }

  write(text:string, signal?:AbortSignal): Promise<void> {
    const bytes = new TextEncoder().encode(text).length;
    if (this.readyState !== WebSocket.OPEN || bytes > maxMessage ||
        this.queuedBytes + bytes > 16 * maxMessage || this.writes.length >= 256) {
      this.finish(true);
      return Promise.reject(new Error("Onion relay write unavailable."));
    }
    return new Promise<void>((resolve,reject) => {
      this.queuedBytes += bytes;
      this.writes.push({text,bytes,signal,resolve,reject});
      if (this.writes.length === 1) this.flush();
    });
  }

  private flush() {
    // A lock or another relay's response may finish a request while this
    // transport stays warm. Never submit its queued frame after cancellation.
    while (this.writes.length) {
      const next = this.writes[0];
      if (!next.signal?.aborted) return this.post({op:"send",text:next.text});
      this.writes.shift();
      this.queuedBytes -= next.bytes;
      next.reject(next.signal.reason);
    }
  }

  close() { this.finish(false); }

  private finish(failed:boolean) {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.post({op:"close"});
    this.port.close();
    for (const write of this.writes.splice(0)) write.reject(new Error("Onion relay closed."));
    if (failed) this.onerror?.();
    this.onclose?.({code:failed ? 1006 : 1000});
  }
}
