// Native WSS ingress for the same Arket relay served by the browser preview.
import { createServer } from "node:https";
import { request } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [directory, port, bind] = process.argv.slice(2);
// Existing signed routes include the Direct listener's root path.
const server = createServer({
  key: readFileSync(join(directory, "relay.key")),
  cert: readFileSync(join(directory, "relay-chain.crt")),
}, (_request, response) => response.writeHead(404).end());
server.on("upgrade", (incoming, client, head) => {
  if (incoming.url !== "/" && incoming.url !== "/relay") { client.destroy(); return; }
  const upstream = request({ hostname: "127.0.0.1", port: 8196, headers: incoming.headers });
  client.on("error", () => upstream.destroy());
  client.on("close", () => upstream.destroy());
  upstream.on("error", () => client.destroy());
  upstream.on("response", response => { response.resume(); client.destroy(); });
  upstream.on("upgrade", (reply, relay, buffered) => {
    client.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(reply.headers).map(([key, value]) => `${key}: ${value}`).join("\r\n")}\r\n\r\n`);
    if (head.length) relay.write(head);
    if (buffered.length) client.write(buffered);
    client.on("error", () => relay.destroy());
    client.on("close", () => relay.destroy());
    relay.on("error", () => client.destroy());
    relay.on("close", () => client.destroy());
    client.pipe(relay).pipe(client);
  });
  upstream.end();
});
if (!bind || !/^\d+$/.test(port ?? "")) throw new Error("Specify the TLS listener port and bind address.");
server.listen(Number(port), bind);
