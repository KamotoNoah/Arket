# How Arket works

For help using the app, open **Help → Help Center** or read [Your first trade](../web/src/help/guides/start/first-trade.md).

These guides explain the current browser application. They are intended for a
reader who wants to understand both the user journey and the code behind it.

Read them in this order:

1. [System map and responsibilities](system-map.md). Where the wallet, SDK,
   coordinator, arbitrator, relays and providers run, what each owns, and how
   a user action crosses them.
2. [Escrow contracts and the trade lifecycle](../CONTRACTS.md). The spending
   branches, who signs at each stage, deposits, payouts, disputes and clocks.
3. [Nostr and coordinator authority](nostr-and-authority.md). Bootstrap,
   authenticated requests, SQL receipts, chat, recovery and dispute delivery.

[ARCHITECTURE.md](../ARCHITECTURE.md) describes product boundaries and policy.
The code and pinned manifests are the reference for exact formats and limits.

## Record browser performance

Add `?diagnostics=1` to the URL of your local Arket app. This reloads the app; finish any open review first.
The recorder starts automatically, stays in memory and stops after ten minutes.
Use Home, Market, Activity and trade screens normally. Include a few idle minutes.
Expand the recording bar and choose **Mark a slow moment** when something feels
slow or fails. Page changes and selected wallet actions are marked automatically.

At the end, the browser attempts to download `arket-diagnostics-*.json`. If it
blocks that download, use **Download report**. **Finish** ends a recording early;
**Copy report** copies its JSON after completion. Save before reloading. Nothing
uploads automatically, and the report contains no phrases, keys, payment amounts,
chat, request bodies, storage values or raw error messages.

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
grouped by outcome. Readbacks include expected and returned event counts. No event IDs or encrypted contents are included. Bounded memory-only
worker spans name local preparation/commit and service waits, without operation or account
identifiers; nested spans overlap and must not be added. Recovery API read/decode and
trade allocation counters name actual work, not payment authority. Atomic transaction
reads are separate from the recovery API counter. Known public
relay/provider hosts are named; other origins use temporary aliases. Dynamic paths,
queries and payloads are excluded. The JSON states coverage, dropped counts and
measurement limits, including unavailable browser metrics and stale worker samples.
This is not a CPU profile, a complete startup trace, an INP score or proof of faster
settlement. Ordinary tabs do not load or activate the recorder.

The current product uses Mutinynet and simulated fiat. Ordinary Ark arbitration
is enabled. Direct Bitcoin dispute execution remains disabled in normal
services. Recovery-package delivery is not activation of that execution path.

## Run Arket's relay

Run the relay separately from the Arket app bundle. From the source checkout,
`node scripts/prepare-strfry.mjs` builds or verifies the pinned stock executable
and the Arket write-policy plugin and exposes both under `.local/`.
Launch them together with `node scripts/relay.mjs --db "$ARKET_ARTIFACTS/relay" --port 8196`.
Keep the LMDB directory across restarts. [The relay manifest](../relay/strfry.json)
pins the source, dependencies, alternate download URLs and checksums. Pass
`--rebuild` to the preparation script to rebuild the executable from those
inputs.

For a dedicated host, generate a configuration from the repository's template.
Use a persistent LMDB directory, the installed policy plugin's absolute path, and
your externally reachable WSS URL:

```sh
node scripts/relay.mjs --config-only --config /etc/arket/strfry.conf \
  --db /var/lib/arket-relay --port 8196 --policy /opt/arket-relay/relay-policy \
  --service-url wss://relay.example.org
/opt/arket-relay/strfry --config /etc/arket/strfry.conf relay
```

Use the operator's real hostname. A TLS reverse proxy
should forward that hostname directly to port 8196, including WebSocket upgrades.
Use the coordinator’s `-service-relays` flag or `ARKET_SERVICE_RELAYS` environment
variable in the deployment .env to configure its relay endpoints. Select two or three routes that store signed kind 78 recovery records. One route suffices for coordinator traffic. `-relay-proxy` serves the first loopback
route at the app's `/relay`. When the browser uses that proxy, set strfry's
`--service-url` to the public WebSocket address the browser opens
(for example, `wss://wallet.example.org/relay`). Keep the loopback address
as the proxy's upstream when using owner-authenticated reads.

Keep the relay database out of application
packages, back it up consistently, monitor free disk and verify recovery after restart.
Public hosting still needs tested capacity and abuse controls. No retention SLA is
implied by this local setup or by a public relay answering a query.

For a private Linux Tor build, a Tor onion service can point port 443 at a
loopback TLS listener forwarding the existing relay's WebSocket upgrades. Keep
Tor service keys outside the package; the onion certificate must be trusted by
the installed WebView. Go continues to use its existing route to the same relay.
Build with the additional public route using:

```sh
ARKET_NATIVE_TOR_RELAY='wss://<v3-onion-host>/relay,wss://relay-b.example.org,wss://relay-c.example.org' \
  bash scripts/native-linux.sh /path/to/trusted-service.json
```

Replace `<v3-onion-host>` with the full `.onion` hostname. The base descriptor
retains its pinned public service key and Direct routes. `ARKET_NATIVE_TOR_RELAY`
can list up to three comma-separated WSS routes. A shell with its Tor proxy
configured uses this set in preference to the Direct routes. An onion website
uses its advertised onion routes and keeps same-origin `/relay` first. The setting
is read at build time.

Build scripts resolve artifacts from `ARKET_ARTIFACTS` or the `.local/artifacts`
symlink. Point it to an existing directory; set `ARKET_ARTIFACT_MOUNT` if the volume
must be mounted. Native scripts can take a descriptor path explicitly or read
`ARKET_DEPLOYMENT_DESCRIPTOR` from the environment or `.env`; see `.env.example`.
The descriptor remains the single source of build-time coordinator identity and routes.

To build the web package and both installed apps together, pass the target web
deployment's public `/service.json`, both native descriptors, and the existing
private Android signing file to the coordinated build:

```sh
bash scripts/build-coordinated.sh web-service.json linux-service.json android-service.json /path/to/private-signing.p12
```

The script takes one checkout snapshot, including uncommitted source, and checks
that its three descriptors name the same Mutinynet coordinator. Both native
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
origin. Retained backup routes are unchanged. Android offers Direct when the
descriptor lists Direct routes and Tor when the bundled proxy is available.
An Arket deployment can serve browser and installed clients through the same relay.
All configured relays may carry encrypted coordinator messages and recovery records.
In Tor mode, the header onion
lights green when the relay responds and opens live relay status, connection debug details and **Reset Tor connection**.
Reset stops the current Arti process; reopen Arket on Android to start a fresh
one. Linux restarts automatically. Neither action changes the saved route or
clears wallet data. Live trading routes come from the deployment descriptor.
Manage backup destinations under Recovery & access → Advanced recovery service
addresses. Editing those destinations does not change how the wallet reaches the
coordinator.
Android offers biometric unlock after Create or Restore. It protects a key for the
existing vault. With biometric unlock enabled, the locked app prompts once per launch.
The wallet password stays available after cancellation, unavailability or invalidation.
Remove biometric unlock under Settings → Preferences.
[`DeviceVault.kt`](../native/android/DeviceVault.kt) · [`vault.ts`](../web/src/wallet/vault.ts)

New recovery setup uses the coordinator’s advertised relay endpoints. When the
coordinator advertises `/relay`, it becomes WS on loopback or WSS on an HTTPS app. Existing saved accounts
retain their original relay locations. Use Recovery settings and verified replacement
to change those locations; a default change does not move their records.

The supplied relay permits public reads of gift wraps. It accepts signed kind 78 backups and requires
owner authentication for retrieval under the supplied configuration. Payloads remain encrypted
and authenticated by the application. A gift wrap exposes the recipient and
traffic metadata. Dispute delivery supports recipient-scoped AUTH on replicas
that require it. AUTH neither authorizes spending nor proves that a backup was saved.

## Terms used in the guides

[GLOSSARY.md](../GLOSSARY.md) owns the vocabulary and defines every term these
guides use: maker and taker, coordinator, arbitrator, Ark provider, bond, receipt,
observation and input exclusion, plus the few Ark and Bitcoin protocol words
(VTXO, outpoint, PSBT, CSV). Each guide uses those words in that sense.

## Questions to start with

- Who signs before fiat is sent? See the [normal trade sequence](../CONTRACTS.md#5-a-normal-trade-step-by-step).
- Can the arbitrator spend alone? See the [escrow branches](../CONTRACTS.md#2-what-the-escrow-contract-actually-is).
- Why is the coordinator database authoritative? See [authority and HTTP](nostr-and-authority.md#2-authority-does-not-require-a-separate-http-check).
- Does every wallet payment use Nostr? See [what uses other transports](nostr-and-authority.md#8-what-does-not-use-the-marketplace-nostr-channel).
- What survives an outage or lost reply? See [failure behavior](system-map.md#5-what-an-outage-means).
