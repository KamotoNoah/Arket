# How Arket works

For help using the app, open **Help → Help Center** or read [Your first trade](../web/src/help/guides/start/first-trade.md).
For local development, desktop and mobile builds, or coordinator configuration, see [Build and run Arket](setup.md).

1. [System map and responsibilities](system-map.md) follows a wallet payment and a trade through the
   services that handle them.
2. [Escrow contracts and the trade lifecycle](../CONTRACTS.md) explains who signs for each deposit,
   release and dispute payout, and when the timers start.
3. [Nostr and coordinator authority](nostr-and-authority.md) follows a request from wallet setup to a
   signed reply and explains how chat, dispute evidence and recovery records reach their recipients.

[Architecture](../ARCHITECTURE.md) describes wallet, trade and recovery rules.
The code and pinned manifests give the exact formats and limits.

Traders can settle a ruling through Ark. The coordinator operator can open Bitcoin recovery for a specific unsettled ruling on either network. The eligible trader reviews and authorizes the Bitcoin payout.

## Record browser performance

Finish any open review, then add `?diagnostics=1` to your local Arket URL. The app reloads and starts a ten-minute recording in memory.
Use Home, Market, Activity and trade screens normally. Include a few idle minutes.
If a screen stalls or an action fails, expand the recording bar and choose **Mark a slow moment**. The
recorder marks page changes and selected wallet actions automatically.

When recording ends, the browser downloads `arket-diagnostics-*.json`. If the browser blocks the
download, choose **Download report**. To stop early, choose **Finish**. You can also use
**Copy report** to copy the finished JSON. Save it before reloading.

The recorder uploads nothing. It excludes phrases, keys, payment amounts, chat, request bodies,
storage values and raw error messages.

The optional console API is available in that tab:

```js
arketDiagnostics.mark();                 // Flag a slow or failed moment.
await arketDiagnostics.stop();           // Finish and collect the last worker sample.
arketDiagnostics.download();            // Save the report.
await arketDiagnostics.copy();           // Clipboard requires browser permission.
arketDiagnostics.start({seconds: 1800}); // Start a new 30-minute recording.
```

Reports separate page and wallet-worker activity. They include HTTP header timings,
WebSocket connection errors/close codes, Nostr frame/rejection counts, storage
request counts, RPC timing histograms and ten-second traffic windows. Backup
counters separate acknowledged writes, acknowledgement timeouts, other write
failures, incomplete readbacks and failed queries by relay. Write timings are
grouped by outcome. Readbacks include expected and returned event counts and omit event IDs and encrypted contents.

Wallet-worker timings cover local preparation, commits and waits for services. The recorder keeps a
bounded set in memory and omits operation and account identifiers. Nested intervals overlap. Adding
them would count some time twice. Recovery API counters measure reads and decoding. Atomic transaction
reads have a separate count. Trade allocation counts measure work and say nothing about payment
authorization.

The report names known public relay and provider hosts, assigns temporary aliases to other origins and
omits dynamic paths, queries and payloads. Check the coverage and dropped counts for unavailable
browser metrics or stale worker samples. These timings cannot establish that settlement is faster.
They do not provide a CPU profile, a full startup trace or an INP score. Tabs opened without
diagnostics do not load the recorder.

## Run Arket's relay

Run the relay separately from the Arket app bundle. Follow the [development
setup](setup.md#local-development) for the local Mutinynet relay. The preparation
script builds or verifies the pinned stock executable and the Arket write-policy
plugin under `.local/`. Keep the LMDB directory across restarts.
[The relay manifest](../relay/strfry.json) pins the source, submodules and
executable checksum. The [Linux amd64 builder](../relay/strfry.Dockerfile)
installs its compiler and libraries from a dated Debian snapshot. The first
build needs access to Git, Docker Hub and the Debian archive. Compilation
runs offline. Use `node scripts/prepare-strfry.mjs --rebuild` to reproduce
the binary and verify its checksum.

For a separate mainnet relay, use its own persistent LMDB directory, the installed
policy plugin's absolute path and your externally reachable WSS URL.

```sh
node scripts/relay.mjs --config-only --config /etc/arket/strfry.conf \
  --db /var/lib/arket-relay --port 8190 --policy /opt/arket-relay/relay-policy \
  --service-url wss://relay.example.org
/opt/arket-relay/strfry --config /etc/arket/strfry.conf relay
```

Use the operator's real hostname and [proxy WebSocket upgrades](setup.md#dashboard-and-https)
to the relay on `127.0.0.1:8190`.
Use the coordinator’s `-service-relays` flag or `ARKET_SERVICE_RELAYS` environment
variable in the deployment .env to configure its relay endpoints. Select two or three routes that store signed kind 78 recovery records. One route suffices for coordinator traffic. `-relay-proxy` serves the first loopback
route at the app's `/relay`. When the browser uses that proxy, set strfry's
`--service-url` to the public WebSocket address the browser opens
(for example, `wss://wallet.example.org/relay`). Keep the loopback address
as the proxy's upstream when using owner-authenticated reads.

For HTTPS, publish each relay over WSS. To proxy two independent local stores,
set a fixed HTTPS `-origin`, configure exactly two distinct loopback WS routes
and set `-backup-relay-proxy` to the second HTTP target. Its public WebSocket
path is `/recovery-relay`. Configure that relay’s own service URL accordingly.

Keep the relay database out of application
packages, back it up consistently, monitor free disk and verify recovery after restart.
Public hosting still needs tested capacity and abuse controls. No retention SLA is
implied by this local setup or by a public relay answering a query.

### Serve the relay over Tor

#### Browser wallet and relay on one onion

Give each strfry process and its database two front doors. Route the
HTTPS site to the coordinator as above. On the same host, point the Tor v3
service directly at the coordinator's loopback listener. For the mainnet
example, add this line under your private `HiddenServiceDir` in `torrc`.

```text
HiddenServicePort 80 127.0.0.1:8194
```

Set `ONION_HOST` to the full hostname from the service's `hostname` file,
including `.onion`. Keep its private keys on the Tor host. [Build once](setup.md#build-a-pinned-browser-release)
with `MARKET_ORIGIN=https://wallet.example.org` and
`ONION_ORIGIN="http://$ONION_HOST"`. Serve the same files at both origins.
Keep the original Host, path and WebSocket upgrade. Never redirect the onion
to DNS or put a TLS listener on its port 80. [Tor authenticates the service](https://community.torproject.org/onion-services/overview/)
using the [public key in the v3 address](https://spec.torproject.org/rend-spec/encoding-onion-addresses.html).
Use Tor Browser with Web Crypto available. Users need no certificate or
browser security exceptions. The two sites have separate browser storage.

In the strfry configuration command above, use
`--service-url wss://wallet.example.org/relay --relay-pubkey "$RELAY_PUBKEY"`.
Use a dedicated public Nostr key for the relay (64 lowercase hex digits).
Add these flags to the coordinator's normal launch command.

```sh
-service-relays ws://127.0.0.1:8190 \
-relay-proxy http://127.0.0.1:8190 \
-onion-relays "ws://$ONION_HOST/relay"
```

List stores with onion routes first in `-service-relays`. Supply their v3
`ws://` URLs in the same order in `-onion-relays` or `ARKET_ONION_RELAYS`.
Serving both sites requires at least one twin, with up to three distinct
stores in total. In `/service.json`, `onionRelays[i]` and `relays[i]` share
one NIP-42 identity and count as one store.

These flags use your relay and two independent WSS-only stores.

```sh
-service-relays ws://127.0.0.1:8190,wss://second.example/relay,wss://third.example/relay \
-relay-proxy http://127.0.0.1:8190 \
-onion-relays "ws://$ONION_HOST/relay"
```

The HTTPS page uses all three WSS addresses. On the onion page, Tor Browser
uses your onion and reaches the other two stores through Tor exits. If your
onion is down, the wallet can still query those stores and never tries your
public address. Both pages keep the same three recovery addresses.
Public relays can see the browser's [WebSocket Origin](https://datatracker.ietf.org/doc/html/rfc6455#section-4.1),
including the onion hostname. Use Tor Browser so public WSS traffic also
goes through Tor. To keep all relay traffic on onion services, give every store a
twin. External wallet providers retain their own endpoints.

**For trading**, configure independent recovery stores. A single relay
supports coordinator traffic but cannot supply two backups. To host both
stores yourself, run a second
strfry on loopback port 8191 with its own database, config and relay key and
`--service-url wss://wallet.example.org/recovery-relay`. Use these flags
in place of the single-relay example. Both stores use the same onion service.

```sh
-service-relays ws://127.0.0.1:8190,ws://127.0.0.1:8191 \
-relay-proxy http://127.0.0.1:8190 \
-backup-relay-proxy http://127.0.0.1:8191 \
-onion-relays "ws://$ONION_HOST/relay,ws://$ONION_HOST/recovery-relay"
```

Before opening the market, compare `/service.json` on both sites, then fetch
both NIP-11 relay information documents (adjust the local Tor SOCKS port).

```sh
curl -fsS -H 'Accept: application/nostr+json' https://wallet.example.org/relay
curl -fsS --socks5-hostname 127.0.0.1:9050 -H 'Accept: application/nostr+json' "http://$ONION_HOST/relay"
```

Repeat for `/recovery-relay`. Within each pair, check the same `self` key
and supported NIPs, including 40 and 42. Test
WebSocket subscription readiness and read a disposable signed test record
through the opposite route. Matching public metadata alone cannot prove a
shared store. If they disagree, check the Tor port mapping, proxy paths,
strfry process, database, relay key and canonical service URL before rollout.

#### Installed apps

All installed apps can use the same v3 onion WebSocket. Forward onion port 80 to
a loopback WebSocket proxy serving `/relay`. Reuse the existing hidden service
directory and keep its keys out of the app. For example, with the proxy on port 8180, use this mapping.

```text
HiddenServicePort 80 127.0.0.1:8180
```

Use the same routes in the installed descriptor for every platform. Replace the
example hostnames with your public DNS name and full v3 onion hostname.

```json
{
  "relays": ["wss://relay.example.org/relay"],
  "torRelays": ["ws://<v3-onion-host>/relay"]
}
```

Arket sends the onion hostname through its own Arti proxy. Tor authenticates the
onion service and encrypts traffic up to that service. The local hop to the
relay stays on loopback. No certificate is needed there. A `wss://` destination,
including an onion address, always requires working TLS for that hostname.

Each list supports up to three distinct routes. All entries in the selected list
may be contacted concurrently. To keep coordinator traffic entirely on onion
services, put only onion URLs in `torRelays`. A public WSS entry there uses a Tor
exit. Other wallet services may also use exits. A failed Tor connection stays
on Tor until the user chooses Direct.

For a user-selected backup onion, enter the complete `ws://…onion/relay`
address in **Settings → Recovery & access → Advanced recovery service addresses**
while connected through Tor. Keep another original recovery address available
while replacing a relay. **Check recovery backups** copies the signed records
and reads them back before saving the addresses. In Direct mode saved onion
destinations stay configured and pause until the user returns to Tor.

When Direct and Tor reach the same backup relay through different addresses,
the installed descriptor can include a `backupAuthRelays` map. Map each
installed alias to that relay's canonical NIP-42 service URL. The wallet adds
that URL to the signed authentication event for that backup route. For a new
user-selected relay that requires NIP-42, set its canonical service URL to the
exact onion WebSocket address users enter.

Build scripts create `.local/artifacts` by default. To use a different directory,
set `ARKET_ARTIFACTS` to an existing path. Set `ARKET_ARTIFACT_MOUNT` if the volume
must be mounted. Native scripts can take a descriptor path explicitly or read
`ARKET_DEPLOYMENT_DESCRIPTOR` from the environment or `.env`. See [the template](../.env.example).
The descriptor remains the single source of build-time coordinator identity and routes.

For [mainnet and pinned test packages](setup.md#installed-app-packages), use the installed
apps workflow and the corresponding [web release](setup.md#build-a-pinned-browser-release).

**Local Mutinynet only.** To combine a qualified development archive with Linux and
Android test apps, pass the local coordinator’s public service descriptor, both native
descriptors and the private Android signing file to the coordinated build.

```sh
npm run qualify
bash scripts/build-coordinated.sh web-service.json linux-service.json android-service.json /path/to/private-signing.p12
```

The helper checks the archive checksum and compiled identity, builds the apps from
the same commit and requires all descriptors to name `mutinynet arket-local-v1`.
Both native
descriptors need Direct and Tor routes. Android Direct needs non-loopback WSS.
The build uses the existing Linux and Android tools and prompts for the Android
signing password on stdin. It writes the completed set under `ARKET_ARTIFACTS`.
The web package gets its service descriptor from the running coordinator.

An Android qualification APK can package the same stock Arti client. Set `NDK_HOME`,
run `bash scripts/build-android-arti.sh`, then pass the resulting executable as
`ARKET_ANDROID_ARTI` to `scripts/native-android.sh`. The signed APK is the only source
of the executable. The Android shell applies one process-wide WebView SOCKS rule
before opening the wallet. Review the saved route from Preferences or the unlock
screen without leaving the current session. Saving a different route closes the app
so the next process starts on that route. Without the executable or a supported WebView
proxy, first-run Tor is unavailable. An existing Tor choice never silently becomes Direct.
An installed build uses the public coordinator key and an absolute relay route in
its bundled descriptor. For new native backups, a coordinator-advertised `/relay`
means the preferred installed relay for the selected mode, not the local assets
origin. Retained backup routes are unchanged. The trading relay alone does
not supply a set of independent recovery addresses. Standalone apps offer
only the routes listed in their descriptor. Android also requires the bundled
proxy for Tor.
An Arket deployment can serve browser and installed clients through the same relay.
All configured relays may carry encrypted coordinator messages and recovery records.

In Tor mode, the onion icon in the header turns green when the relay responds. Select it for relay
status, connection details or **Reset Tor connection**. Reset stops the current Arti process. Reopen
Arket on Android to start a fresh one. Linux restarts automatically. Neither action changes the saved
route or
clears wallet data. Live trading routes come from the deployment descriptor.
Manage backup destinations under Recovery & access → Advanced recovery service
addresses. Editing those destinations does not change how the wallet reaches the
coordinator.

### Installed wallet controls

After creating or restoring a wallet on Android or iPhone you can enable
biometric unlock. You can also enable or remove it in **Settings → Wallet lock**.
You still need your password to reveal your recovery phrase. Restarting the
mobile app requires a fresh unlock.

In **Settings → Wallet settings**, choose **Discreet notifications** to hide the
type of update and portrait. A saved deadline can trigger a local reminder after
lock. On desktop, **Keep Arket running in the background** lets you close to
the system tray. This option starts off. Use **Quit Arket** to exit.

During an active trade, a connected desktop app, Android app or open browser
tab can keep checking for up to six hours after an automatic background lock.
Alerts then hide all details. Locking manually stops live checks. A suspended
app or tab can miss alerts. For trade updates when Arket is closed, connect
[Telegram alerts](setup.md#telegram-alerts).

Use Ctrl+K on Linux and Windows or ⌘K on macOS to find a screen or action.
With the same modifier, L locks, R opens Receive, Shift+S opens Send and
comma opens Settings. Escape closes the current dismissible dialog.

Desktop can accept a dropped payment QR image. On Android and iPhone share
a single payment request or QR image with Arket. On iPhone, open Arket after
sharing. Always verify the destination and amount in Send.

[`DeviceVault.kt`](../native/android/DeviceVault.kt) · [`DeviceVault.swift`](../native/ios/App/DeviceVault.swift) · [`vault.ts`](../web/src/wallet/vault.ts)

New recovery setup uses the coordinator’s advertised relay endpoints. When the
coordinator advertises `/relay`, it becomes WS on loopback or WSS on an HTTPS app. Existing saved accounts
retain their original relay locations. Use Recovery settings and verified replacement
to change those locations; a default change does not move their records.

The supplied relay permits public reads of gift wraps. It accepts signed kind 78 backups and requires
owner authentication for retrieval under the supplied configuration. Payloads remain encrypted
and authenticated by the application. A gift wrap exposes the recipient and
traffic metadata. Owner authentication alone cannot authorize spending or prove that a backup was saved.

## Terms used in the guides

The [glossary](../GLOSSARY.md) defines the trade roles and terms used in receipts and contracts,
including bond, observation, input exclusion, VTXO, outpoint, PSBT and CSV.

## Questions to start with

- Who signs before I pay the seller? Both traders sign to lock their own contributions. The buyer’s wallet verifies both outputs and signs the exact payout before you pay. The trader accepting the offer approves the first free renewal when joint funding opens the payment window at match. Otherwise the buyer approves it. See the [normal trade sequence](../CONTRACTS.md#5-a-normal-trade-step-by-step).
- Can the arbitrator spend my deposit alone? No. In funded escrow the arbitrator needs a trader’s signature, plus the provider online. With the maker’s [advance approval](../api/signing.md#automatic-maker-pairing), the arbitrator and provider can move the original deposit and any approved sale amount into escrow at match. After its signed timeout they can spend an unpaired maker deposit together. See the [escrow branches](../CONTRACTS.md#3-why-the-makers-first-deposit-has-a-different-contract).
- How does Arket decide who took an offer? The coordinator accepts one verified, funded take and records the match in PostgreSQL. The offer stays visible while takers fund. Losing takers can recover their own contribution. See [authority and HTTP](nostr-and-authority.md#2-authority-does-not-require-a-separate-http-check).
- Does an ordinary Ark payment go through Nostr? No. Your wallet sends the payment through the Ark SDK and provider. The wallet uses Nostr for marketplace requests and encrypted recovery records. See [what uses other transports](nostr-and-authority.md#8-what-does-not-use-the-marketplace-nostr-channel).
- What if I lose the connection after approving a payment? Reopen the saved payment to check whether it went through. Sending again could pay the recipient twice. For other outages, see [failure behavior](system-map.md#5-what-an-outage-means).
