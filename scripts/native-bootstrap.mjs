import { loopbackHost, onionHost, parseRelayURL, relayKey, webRelayURLs } from "../web/src/relay-url.ts";
import { validateTreasuryPin } from "../web/src/treasury-pin.ts";
import { readFileSync, writeFileSync } from "node:fs";

const onion = host => /^[a-z2-7]{56}\.onion$/.test(host);
const readDescriptor = path => JSON.parse(readFileSync(path, "utf8"));
const supported = ({ network, service, coordinator }) => ["mutinynet","mainnet"].includes(network) && typeof coordinator === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(coordinator) && typeof service === "string" && /^[0-9a-f]{64}$/.test(service);

function nativeRoute(value, allowOnion = false) {
  if (typeof value !== "string" || value.length > 512) throw new Error("Invalid native relay URL.");
  const route = parseRelayURL(value);
  // A loopback relay is the coordinator's own machine: no TLS is needed there.
  const localWS = route.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(route.hostname);
  const onionWS = allowOnion && route.protocol === "ws:" && onion(route.hostname);
  if (!(localWS || onionWS || route.protocol === "wss:"))
    throw new Error("Invalid native relay. Use WSS, loopback WS for Direct, or a v3 onion WebSocket for Tor.");
  return route;
}

function nativeDescriptor(descriptor, torOverride) {
  const { network, coordinator, service, relays, torRelays: configuredTor = [] } = descriptor;
  if (!supported(descriptor) || !Array.isArray(relays) || relays.length > 3) {
    throw new Error("Expected a public Mainnet or Mutinynet service key, coordinator ID and at most three Direct relay URLs.");
  }
  const { treasuryDescriptor } = descriptor;
  validateTreasuryPin(network, treasuryDescriptor);
  const routes = relays.map(value => {
    const route = nativeRoute(value);
    if (onionHost(route.hostname))
      throw new Error("The installed app requires Direct relay routes outside Tor. Put onion addresses in torRelays.");
    return route.href;
  });
  if (new Set(routes.map(route => relayKey(new URL(route)))).size !== routes.length) throw new Error("Duplicate native relay URL.");
  const torRoutes = torOverride ?? configuredTor;
  if (!Array.isArray(torRoutes)) throw new Error("Expected an array of Tor relays.");
  const torRelays = torRoutes.map(value => {
    const route = nativeRoute(value, true);
    if (loopbackHost(route.hostname)) throw new Error("A Tor relay cannot use a loopback address.");
    if (route.protocol !== "wss:" && !onion(route.hostname)) {
      throw new Error("Tor routes must use WSS or a v3 onion WebSocket.");
    }
    return route.href;
  });
  if (torRelays.length > 3 || new Set(torRelays.map(route => relayKey(new URL(route)))).size !== torRelays.length) throw new Error("Expected up to three distinct Tor relays.");
  if (!routes.length && !torRelays.length) throw new Error("At least one coordinator route is required.");
  const known = new Set([...routes,...torRelays]);
  const expirationRelays = (descriptor.expirationRelays ?? []).filter(url=>url!=="/relay").map(url => nativeRoute(url, true).href).filter(url=>known.has(url));
  const configuredAuth = descriptor.backupAuthRelays ?? {};
  if (typeof configuredAuth !== "object" || Array.isArray(configuredAuth)) throw new Error("Expected a map of backup relay authentication addresses.");
  const auth = new Map();
  for (const [address, canonical] of Object.entries(configuredAuth)) {
    const route = nativeRoute(address, true).href;
    if (!known.has(route) || auth.has(route)) throw new Error("Backup authentication aliases must name distinct installed relay routes.");
    auth.set(route, nativeRoute(canonical, true).href);
  }
  return { network, coordinator, service, ...(treasuryDescriptor ? { treasuryDescriptor } : {}), relays: routes, ...(expirationRelays.length ? {expirationRelays} : {}), ...(torRelays.length ? {torRelays} : {}),
    ...(auth.size ? {backupAuthRelays:Object.fromEntries(auth)} : {}) };
}

function checkAlignment(web, platforms, options) {
  if (!supported(web))
    throw new Error("Web service.json must advertise a Mainnet or Mutinynet coordinator and relay routes.");
  webRelayURLs(web, options);
  for (const [platform, descriptor] of platforms) {
    const { network, coordinator, service, treasuryDescriptor, relays, torRelays } = nativeDescriptor(descriptor);
    if (network !== web.network || service !== web.service || coordinator !== web.coordinator)
      throw new Error(`${platform} must use the same network and coordinator as the web deployment.`);
    if (treasuryDescriptor !== web.treasuryDescriptor)
      throw new Error(`${platform} must use the same treasury descriptor as the web deployment.`);
    const direct = relays.map(value => new URL(value));
    if (!direct.length)
      throw new Error(`${platform} requires Direct relay routes for a coordinated build.`);
    if (platform !== "Linux" && direct.some(route => route.protocol !== "wss:" || loopbackHost(route.hostname)))
      throw new Error(`${platform} Direct routes must use non-loopback WSS addresses.`);
    if (!torRelays?.length)
      throw new Error(`${platform} requires Tor relay routes for a coordinated build.`);
    if (platform !== "Linux" && torRelays.some(route => new URL(route).protocol !== "wss:"))
      throw new Error(`${platform} requires WSS for its Tor relay routes.`);
  }
}

const args = process.argv.slice(2);
if (args[0] === "--check-alignment" && args.length === 4) {
  // build-coordinated.sh includes the unpinned local development archive.
  const web = readDescriptor(args[1]);
  if (web.network !== "mutinynet" || web.coordinator !== "arket-local-v1")
    throw new Error("Coordinated local builds require Mutinynet and coordinator arket-local-v1.");
  checkAlignment(web, [["Linux", readDescriptor(args[2])], ["Android", readDescriptor(args[3])]], { local: true });
} else if (args[0] === "--check-installed" && args.length === 3) {
  checkAlignment(readDescriptor(args[1]), [["Installed app", readDescriptor(args[2])]]);
} else if (args.length === 2 && !args[0].startsWith("--")) {
  // Only public, build-trusted routing data enters the installed app.
  const [source, destination] = args;
  const override = process.env.ARKET_NATIVE_TOR_RELAY?.split(",").filter(Boolean);
  const descriptor = nativeDescriptor(readDescriptor(source), override);
  writeFileSync(destination, JSON.stringify(descriptor) + "\n");
} else {
  throw new Error("Usage: native-bootstrap.mjs SOURCE DESTINATION | --check-alignment WEB LINUX ANDROID | --check-installed WEB NATIVE");
}
