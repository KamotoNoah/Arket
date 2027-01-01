import { WebSocketServer, type WebSocket } from "ws";
import {EventEmitter,once} from "node:events";
import { matchFilter } from "nostr-tools/filter";
import type { Filter } from "nostr-tools/filter";
import { verifyEvent, type Event } from "nostr-tools/pure";
import type {Socket} from "node:net";

export async function relayFixture(options:{stallHandshake?:boolean}={}) {
  const handshakes=new Map<Socket,()=>void>();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0,verifyClient:(info,done)=>{
    if(!fixture.stallHandshake){done(true);return;}
    fixture.handshakeTimes.push(performance.now());
    const socket=info.req.socket;
    handshakes.set(socket,()=>done(true));socket.once("close",()=>handshakes.delete(socket));
  }});
  await once(server, "listening");
  const address = server.address();
  if (typeof address === "string" || address === null)
    throw new Error("No fixture relay address.");
  const records = new Map<string, Event>();
  const pending = new Map<WebSocket, Map<string, Filter[]>>();
  const changes = new EventEmitter();
  const broadcast = (event: Event) => {
    for (const [socket, requests] of pending)
      for (const [id, request] of requests)
        if (socket.readyState === 1 && request.some(filter => matchFilter(filter, event)))
          socket.send(JSON.stringify(["EVENT", id, event]));
  };
  const fixture = {
    url: `ws://127.0.0.1:${address.port}`,
    records,
    stallHandshake:options.stallHandshake??false,
    handshakeTimes:[] as number[],
    get handshakeAttempts(){return this.handshakeTimes.length;},
    resumeHandshakes(){fixture.stallHandshake=false;for(const accept of handshakes.values())accept();handshakes.clear();},
    connections: 0,
    eoses:0,
    get activeSockets(){return [...server.clients].filter(client=>client.readyState===1).length;},
    get activeSubscriptions(){return [...pending.values()].reduce((count,requests)=>count+requests.size,0);},
    hideRecords: false,
    disconnectOnRead: false,
    rejectWrites: false,
    requireAuth: false,
    rotateOnNextRead: undefined as "before"|"after"|undefined,
    denyAuthenticatedRead: false,
    beforeAuth: undefined as (()=>Promise<void>)|undefined,
    authRequiredReason: "ERROR: auth-required: requested filter requires authentication",
    rejectAuth: false,
    authAttempts:0,
    auths: [] as {connection:number;event:Event}[],
    // Stored but never acknowledged: the coordinator-committed transport whose
    // OK reply is lost. Retries must resend the identical event bytes.
    loseAcks: false,
    // Drop the socket instead of any reply once the event is stored.
    disconnectOnLostAck: false,
    maxEventBytes: Infinity,
    reads: [] as Filter[],
    writes: [] as string[],
    changes,
    beforeRead: undefined as ((filter: Filter) => Promise<void>) | undefined,
    beforeMessage: undefined as ((message:unknown[])=>Promise<void|boolean>)|undefined,
    publish(event: Event) { records.set(event.id, event); broadcast(event); },
    closeSubscription(id:string) {
      for(const [socket,requests] of pending)if(requests.delete(id))
        socket.send(JSON.stringify(["CLOSED",id,"error: live subscription interrupted"]));
    },
    disconnect() { for (const client of server.clients) client.terminate(); },
    evictOnPublish: new Set<string>(),
    disconnectOnReadNumber: 0,
    async close() {
      for(const socket of handshakes.keys())socket.destroy();handshakes.clear();
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  server.on("connection", (socket) => {
    fixture.connections++;
    const connection=fixture.connections;let challenge=crypto.randomUUID();let authenticated:string|undefined;
    if(fixture.requireAuth)socket.send(JSON.stringify(["AUTH",challenge]));
    changes.emit("change");
    socket.on("close", () => { pending.delete(socket); changes.emit("change"); });
    socket.on("message", async (raw) => {
      const message = JSON.parse(raw.toString());
      if((message[0]==="EVENT"||message[0]==="REQ")&&await fixture.beforeMessage?.(message)===false)return;
      if(socket.readyState!==1)return;
      if(message[0]==="AUTH"){
        fixture.authAttempts++;
        await fixture.beforeAuth?.();
        if(socket.readyState!==1)return;
        const event=message[1] as Event;
        const accepted=!fixture.rejectAuth&&verifyEvent(event)&&event.kind===22242&&event.content===""&&
          event.tags.some(tag=>tag[0]==="challenge"&&tag[1]===challenge)&&
          event.tags.some(tag=>tag[0]==="relay"&&tag[1].replace(/\/$/,"")===fixture.url);
        if(accepted){authenticated=event.pubkey;fixture.auths.push({connection,event});}
        socket.send(JSON.stringify(["OK",event.id,accepted,accepted?"":"invalid: authentication"]));
      }else if (message[0] === "EVENT") {
        const event = message[1] as Event;
        fixture.writes.push(event.id);
        changes.emit("change");
        const stored = !fixture.rejectWrites && Buffer.byteLength(JSON.stringify(event))<=fixture.maxEventBytes && verifyEvent(event);
        if (stored) {
          records.set(event.id, event);
          for (const id of fixture.evictOnPublish)
            if (id !== event.id) records.delete(id);
          broadcast(event);
          changes.emit("event",event);
        }
        // A lost acknowledgement is a committed store whose reply never
        // arrives: suppress the OK entirely (and optionally drop the socket)
        // instead of sending a rejection, which would be a different case.
        const lost = stored && fixture.loseAcks;
        if (lost) {
          if (fixture.disconnectOnLostAck) socket.close();
          return;
        }
        socket.send(JSON.stringify(["OK",event.id,stored,stored ? "" : "blocked: fixture unavailable"]));
      } else if (message[0] === "REQ") {
        // One request may carry several filters; a relay matches any of them.
        const request = message.slice(2) as Filter[];
        for (const filter of request) fixture.reads.push(filter);
        const rotate=fixture.rotateOnNextRead;
        if(rotate){
          fixture.rotateOnNextRead=undefined;
          authenticated=undefined;
          challenge=crypto.randomUUID();
          if(rotate==="before")socket.send(JSON.stringify(["AUTH",challenge]));
        }
        if(fixture.requireAuth&&request.some(filter=>filter.kinds?.includes(78)&&
          (!authenticated||fixture.denyAuthenticatedRead||filter.authors?.length!==1||filter.authors[0]!==authenticated))){
          socket.send(JSON.stringify(["CLOSED",message[1],fixture.authRequiredReason]));
          if(rotate==="after")socket.send(JSON.stringify(["AUTH",challenge]));
          return;
        }
        let own = pending.get(socket);
        if (!own) { own = new Map(); pending.set(socket, own); }
        own.set(message[1], request);
        changes.emit("change");
        if (fixture.disconnectOnRead || fixture.reads.length === fixture.disconnectOnReadNumber) {
          socket.close();
          return;
        }
        for (const filter of request) await fixture.beforeRead?.(filter);
        if (socket.readyState !== 1) return;
        const result = [...records.values()]
          .filter((event) => request.some(filter => matchFilter(filter, event)))
          .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))
          .slice(0, Math.max(...request.map(filter => filter.limit ?? Infinity)));
        if (!fixture.hideRecords)
          for (const event of result)socket.send(JSON.stringify(["EVENT", message[1], event]));
        fixture.eoses++;socket.send(JSON.stringify(["EOSE", message[1]]));
      } else if (message[0] === "CLOSE") {
        // Remove this request id from its own socket's subscriptions.
        pending.get(socket)?.delete(message[1]);
      }
    });
  });
  return fixture;
}
