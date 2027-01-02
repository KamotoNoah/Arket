# Build and run Arket

Run these commands from the repository root unless a step specifies another directory.
For a walkthrough of the app, see [Your first trade](../web/src/help/guides/start/first-trade.md).

| Goal | What to use |
| --- | --- |
| Develop locally | Default build, local Compose database and simulated trades on Mutinynet |
| Run isolated escrow tests | [Bitcoin Core regtest](#local-escrow-regtest) with synthetic funds |
| Deploy a market | [Pinned package](#build-and-run-the-app-bundle) and a separate database for the selected network |

- [Local development and tests](#local-development)
- [Linux checks with Forgejo Runner](forgejo.md)
- [Ports and frontend tools](#ports-and-frontend-tools)
- [Telegram alerts](#telegram-alerts)
- [Optional browser alerts](web-push.md)
- [Pinned browser releases](#build-a-pinned-browser-release)
- [Coordinator and web bundle](#build-and-run-the-app-bundle)
- [Dashboard and HTTPS](#dashboard-and-https)
- [Verify a release](#release-status)
- [Desktop and mobile packages](#installed-app-packages)
- [Market settings](#coordinator-market-settings) and [payment windows](#payment-windows-and-maker-deposits)
- [Local escrow regtest](#local-escrow-regtest)

## Local development

Use Linux amd64, Node 24.22.1–26 and Docker with Compose. The [server](../server/go.mod) requires Go 1.26.12 or newer. For full qualification use the newer Go version in [contracts/test/go.mod](../contracts/test/go.mod) to run the Arkade VM tests. Browser tests use Chromium.

Build scripts default to `.local/artifacts/` for caches, toolchains and temporary files. To use an existing directory on another disk, set `ARKET_ARTIFACTS` before installation in the repository-root `.env` or your environment. Set `ARKET_ARTIFACT_MOUNT` to the mount point to stop those scripts if the volume is absent. Compose data and package archives still use `.local/`.

```sh
npm ci
npm run build
```

Installation checks both patched packages against `package-lock.json` and verifies the checked-in Nostr client. Run `npm run sdk:build` to rebuild the SDK and Swap archives from the pinned upstream source and compare them byte for byte. Arket calls the compiler directly during the build, so the SDK package omits its optional compiler wrapper and source maps.

After editing [contract sources](../contracts/), run `npm run generate:contracts` and review both the Go and TypeScript changes. The generator checks the release policy against the signed payment terms in the protocol vectors. Use `npm run generate` for contracts and API bindings together.

The coordinator uses PostgreSQL and a separately provisioned Nostr relay. Copy [`.env.example`](../.env.example) to `.env` if you have not already done so. Uncomment the local `ARKET_DATABASE_URL` and `ARKET_SERVICE_RELAYS` entries. If you change the Compose port, update both the port and the database URL before starting PostgreSQL.

Start PostgreSQL and the pinned relay from the checkout root.

```sh
docker compose -p arket-dev up -d --wait
node scripts/prepare-strfry.mjs
node scripts/relay.mjs --db "$(node scripts/artifact-root.mjs)/relay-dev" --port 8196
```

In another terminal, run the coordinator from the checkout root.

```sh
(cd server && go run ./cmd/arket -env-file ../.env -fixture)
```

This fixture seeds simulated listings and disables coordinator settlement. Use the [local escrow regtest](#local-escrow-regtest) for funded scenarios.

Start with a fresh database, browser or app profile and test phrase for `arket-market-v5`.
The coordinator installs the schema in one transaction. Use `-check-schema` for a read-only check of the database identity and core trading schema. This check only needs the deployment database URL and the matching coordinator binary. It works without frontend assets, signing files or external providers.

On upgrade, normal startup adds two columns to `arket_v1.standing_windows` for reputation beyond ten points. Run the coordinator with permission to alter that table before using the new read-only check. Keep the existing standing keys. Previously issued Veteran passes start at ten points.
After a restore, run the check before accepting traffic. It verifies the tables
and columns used by login, chat and trades, required keys and the event and
recovery sequence defaults. It also checks that each writer can have only one
pending submission. If a check fails, restore the missing structures from your
backup. The coordinator leaves existing records untouched.
Check optional services such as Telegram separately at startup.

Use a new profile for the current IndexedDB schemas (wallet 8, batch registrations 2 and swaps 7). The app leaves earlier databases untouched and does not upgrade older profiles or backups.

Compose initializes a local Mutinynet database with trust authentication. Keep it on
loopback for development. Use a [separate database](#provision-a-deployment-database)
for each deployed coordinator.

Open <http://127.0.0.1:8195> for the app and Help Center. Stop each foreground service with Ctrl+C and run `docker compose -p arket-dev down` to stop PostgreSQL.

### Ports and frontend tools

Each service listens on loopback. The relay launcher defaults to 8196. Use a separate relay process and an explicit port for mainnet.

| Service | Mutinynet development | Mainnet |
| --- | --- | --- |
| Wallet and coordinator (`-addr`) | `127.0.0.1:8195` | `127.0.0.1:8194` |
| Optional [Amber dashboard](#dashboard-and-https) (`-admin-addr`) | `127.0.0.1:8193` | `127.0.0.1:8192` |
| [Nostr relay](README.md#run-arkets-relay) (`--port`) | `127.0.0.1:8196` | `127.0.0.1:8190` |
| Trade Lab (`npm run lab`) | <http://127.0.0.1:8197> | — |
| Vite development (`npm run dev`) | <http://127.0.0.1:8198> | — |
| Vite build preview (`npm run preview`) | <http://127.0.0.1:8199> | — |

Leave the coordinator running on 8195 and start either Vite command in another terminal.
Both proxy `/service.json` and the optional `/relay` WebSocket to 8195. Leave `-origin` unset on the development coordinator so it can accept each local origin. Each browser origin has its own wallet storage.

**Trade Lab** runs independently with simulated trades. From the checkout, run
`npm run lab` after an unpinned `npm run build`. From an extracted
[development archive](#local-development-archive), run `./arket -trade-lab`.
Open the lab at the root of its own HTTP listener. Use `-addr` to choose another loopback address.

### Tests

The patched Nostr client lives in `server/third_party/nostr`. From `server/`, run `go mod download` once with access to a module proxy to cache the other dependencies. With that cache and the required Go toolchain, these checks run offline. The race detector also needs a C compiler.

```sh
(
  cd server
  export GOPROXY=off
  go vet ./...
  go build ./...
  go test -race ./...
  go test -race -run '^TestSubscriptionCloseDuringDispatch$' fiatjaf.com/nostr
)
```

Run with `-v` to see skipped integrations. The TypeScript fixtures require `npm ci` and the native relay also needs `node scripts/prepare-strfry.mjs`. Run both from the repository root. [Full acceptance](../CONTRIBUTING.md#qualifying-a-release) requires those fixtures and starts the database and relay.

Run `npm run typecheck`, `npm test`, or `./scripts/check.sh` from the checkout. For a standalone browser run on Linux, prepare the archive and the Bitcoin Core regtest fixture. Without `ARKET_BITCOIND`, tests that need Bitcoin Core can be skipped.

```sh
npx playwright install chromium
npm run package
ARKET_BITCOIND="$(bash scripts/prepare-regtest.sh)" npm run test:browser
```

See [How Arket works](README.md) for the system map, protocol and relay configuration.

Use `npm run test:browser -- --list` to discover cases without starting the test services. For a focused run, pass a spec or title, for example `npm run test:browser -- web/test/bitcoin-recovery.spec.ts -g maturity`. The runner schedules independent cases across up to eight workers, sized to available CPU and memory. Cases using the shared coordinator run one at a time. Use `--workers=1` for a serial run. UI review captures default to one worker.

[Quick checks](../.github/workflows/quick.yml) runs one Linux job for each pull request update and push to `main`. It verifies the SDK patch, checks types and import boundaries, and runs selected Node tests. The Go tests cover trade transitions, escrow renewal, fees, settlement, key storage and Telegram handling. A newer update cancels the previous run for that ref. Use `Quick checks / quick` for branch protection if required.

To run the same Go tests locally, use short mode. It leaves TypeScript wallet fixtures for full qualification even when npm dependencies are installed.

```sh
cd server
go test -short -count=1 ./internal/market ./internal/ark ./internal/bitcoin ./internal/keyfile ./internal/telegram
```

[Release checks](../.github/workflows/checks.yml) runs manually or as part of Installed apps. It runs Go tests, wallet and CLI integration tests, and six Playwright shards in parallel. Each of these eight jobs verifies the same signed preview and starts PostgreSQL and a relay once for the job. Shards use the verified files, including the admin helper, regardless of checkout timestamps. An incomplete preview fails the job. Standalone local runs still rebuild stale inputs and refresh the helper. The release bundle checks require all eight jobs to pass.

To reproduce a shard after preparing the archive above, replace `1/6` with the shard from the failed job. Run one shard at a time on a given host because the fixtures bind fixed ports.

```sh
export ARKET_BITCOIND
ARKET_BITCOIND="$(bash scripts/prepare-regtest.sh)" &&
  ARKET_REQUIRE_INTEGRATION=1 npm run test:browser -- --fully-parallel --forbid-only --shard=1/6
```

See the [API specification](../api/openapi.yaml), [contributor guide](../CONTRIBUTING.md) and [security reporting policy](../SECURITY.md).

## Telegram alerts

Open **Settings → Telegram alerts** in an unlocked wallet. Choose **Trade updates**,
**New offers**, or both. Tap **Connect Telegram**, open the bot in a private chat
and tap **Start**. Enter the six digits from the bot in Arket within ten minutes,
then tap **Enable alerts**. Use **Send test** to check the connection.

An offer matches if it satisfies every condition in any one of your filters.
**Buy** finds sellers and **Sell** finds buyers. Amounts use the selected
currency. A range matches if there is at least one amount both sides accept.
Premium bounds include their endpoints and may be negative. An empty bound
leaves that end open. For example, a USD 50–100 filter matches USD 80–150.
Up to eight filters can be saved, and overlapping matches give one alert.

Alerts continue when the app is closed or locked. Once the maker’s deposit is
confirmed, the taker can get a prompt to check the trade before the payment
window opens. If the trade is already ready, the bot skips that prompt.
Private arbiter replies also trigger alerts. In trader chat you get an alert
for the first incoming message that starts a conversation or follows more
than five minutes of silence. Messages from either trader restart that clock.
Chat text stays in Arket.

Tap **Open trade** on a private trade alert. Unlock the wallet in your usual
browser or choose **Open in Arket app** if you installed the app. If Telegram
opens a browser without your wallet, open the link in your usual browser.
You never need to enter a recovery phrase to follow an alert. The button
uses the configured HTTPS wallet site, including when the operator also
offers an onion address. Without an HTTPS site, alerts are text only.

The coordinator associates
your private Telegram chat with your account. Telegram receives short trade
identifiers, alert times, wallet links, brief status messages and matching public offer details. Check the
current trade in Arket before acting. The bot never asks for a recovery phrase
or takes payment instructions. Turn off both switches and save to pause.
**Disconnect Telegram** or `/stop` removes the link and filters. Messages already
delivered to Telegram remain in the chat.

### Coordinator setup

1. [Create a dedicated bot with BotFather](https://core.telegram.org/bots/tutorial#obtain-your-bot-token).
   Use a separate bot for each deployment. Save the token alone in a file outside
   the checkout, readable by the coordinator service user with mode `0600` or
   `0400`. Keep it out of browser builds, command arguments and source control.
2. Set both variables below in the coordinator environment or its `-env-file`.
   Use the public username without the leading `@`. Run a single poller per bot.
   The coordinator uses the existing service relays for settings and outbound
   HTTPS to `api.telegram.org` for [long polling](https://core.telegram.org/bots/api#getupdates)
   and delivery. A bot with a webhook configured cannot use long polling.

   ```sh
   ARKET_TELEGRAM_BOT_USERNAME=YourArketBot
   ARKET_TELEGRAM_TOKEN_FILE=/run/secrets/arket-telegram
   ```

3. Restart the coordinator. The settings screen enables linking once the bot's
   identity and polling connection are verified. With both variables unset the
   integration stays disabled. To rotate a token, replace the private file for
   the same bot and restart. The database binds subscriptions to that bot ID.

## Build a pinned browser release

Choose the [network and coordinator ID](mainnet-readiness.md#two-deployments) together.
For mainnet, export `MARKET_ORIGIN` to the exact HTTPS origin without a trailing slash
and `SERVICE_PUBKEY` to the coordinator’s 64-character lowercase hex public key.
To serve the same bundle [over Tor](README.md#browser-wallet-and-relay-on-one-onion),
also export `ONION_ORIGIN` as `http://` followed by your full v3 hostname.
Leave it unset for an HTTPS-only release.
From the repository root, build the web app with the following environment.

```sh
: "${MARKET_ORIGIN:?Export the mainnet HTTPS origin}"
: "${SERVICE_PUBKEY:?Export the public service key}"
export ARKET_WEB_RELEASE=$(node -e '
  const {MARKET_ORIGIN: origin, ONION_ORIGIN: onionOrigin, SERVICE_PUBKEY: service} = process.env;
  console.log(JSON.stringify({origin, onionOrigin, network:"mainnet", coordinator:"arket-mainnet-v1", service}));
')
npm run build
```

For indexed fees, supply the BIP86 public receive descriptor to the coordinator at startup
with `-treasury-descriptor`. Keep it out of the release JSON and wallet builds. Each new
offer receives a fresh address. Existing offers keep their original destination, so
retain the old account and export its recovery record before rotating. Without the
flag the coordinator uses its arbiter receiving address.

For a test release use
`network: "mutinynet"`, `coordinator: "arket-local-v1"` and separate test keys and origin.
Run `unset ARKET_WEB_RELEASE` before returning to local development.

**At startup**, the pinned browser checks its origin and requests a fresh same-origin
`/service.json`. The [runtime response](../api/openapi.yaml) supplies `network`,
`coordinator`, `service` and `relays`. A missing response or identity mismatch blocks
startup, including offline unlock. Both origins check the same identity without
following redirects. An onion page also requires a usable `onionRelays` entry.
HTTP onion access requires a fixed pin. A proxy preview cannot enable it.
Installed apps carry their own descriptors.

For a Mutinynet preview behind an [HTTPS reverse proxy](#dashboard-and-https),
set `ARKET_WEB_PROXY_PREVIEW` to JSON containing `network`, `coordinator` and
`service`.
Set `backupAuthRelay` if backups use a separate canonical NIP-42 service URL.
Run `npm run build` for the browser or `npm run package` for an archive ending
in `-mutinynet-preview.tar.gz`.

The preview checks the pinned service at `/service.json` on each HTTPS host
and on loopback HTTP. Configure the local relay proxy to serve `/relay` on
that same origin. The preview archive requires an existing `-service-key`
matching the configured service. For an unpinned fixture, use the development
archive below.

### Install the web wallet

Serve the wallet at the origin root. Keep `/manifest.json` and the PNG icons
under `/assets/brand/` on that origin. A launch opens `/` with the same
release checks as a browser tab. A connection is required. The manifest
grants no service worker control over the wallet.

On the welcome screen, open **Help → Install Arket**. The
[installation guide](../web/src/help/guides/start/install.md) also covers
browsers that use their own menus. Mainnet uses the label **Arket**.
Mutinynet uses **Arket Test** on the home screen.

## Build and run the app bundle

### Local development archive

With `ARKET_WEB_RELEASE` and `ARKET_WEB_PROXY_PREVIEW` unset, `npm run package`
creates an unpinned archive under `.local/`. With the local database and relay
running, configure the extracted bundle’s `.env`, run `./arket -fixture` and open
<http://127.0.0.1:8195>. Fixture trades are simulated. Pinned packages reject fixture mode.

### Provision a deployment database

Use a fresh database and login for each coordinator. This example is for **mainnet**.
Run once from the source root as a PostgreSQL administrator.

```sh
psql -X -d postgres -v database=arket_mainnet -v app_role=arket_mainnet_app \
  -v network=mainnet -v coordinator=arket-mainnet-v1 -f server/db/provision.sql
```

Configure authentication for the new login through your database credential manager.
For Mutinynet use separate names, `network=mutinynet` and `coordinator=arket-local-v1`.
The coordinator checks both values on startup.

### Pinned release archive

1. With [the release JSON](#build-a-pinned-browser-release) exported, run `npm run package`.
   The packager builds the web app and coordinator for the same network and writes the
   archive and checksum under `.local/`. Use the file ending in `-mainnet.tar.gz` for
   real trades. The test archive ends in `-mutinynet.tar.gz`. Packaging a pinned release or a proxy preview leaves the local `web/dist` frontend unchanged.
2. Verify the matching checksum with `sha256sum --check "$archive.sha256"` in the
   archive directory, with `archive` set to the downloaded filename. Extract it and run `./arket -release-profile` inside the bundle.
   Expect `mainnet arket-mainnet-v1` or `mutinynet arket-local-v1`.
3. Set `ARKET_DATABASE_URL` and `ARKET_SERVICE_RELAYS` for that deployment.
   Configure two or three reachable relay routes for recovery. The launcher reads
   the bundle’s `.env`. Exported environment values take precedence.
4. For either pinned network, pass `-service-key` with the private key file that
   matches the service public key in the release JSON. Use a separate key for each
   network. For funded trades, set `-arbiter-key` and `-arbiter-pubkey` to a distinct
   signing key file and its public key. Keep private files outside the source tree.
5. Mainnet requires the signing files and standing issuer keys in advance. The
   standing issuer path is the arbiter key path with `.standing` appended.
   Check [network isolation](mainnet-readiness.md) and configure HTTPS as described below.

### Dashboard and HTTPS

Arket serves HTTP on [loopback only](#ports-and-frontend-tools). Mainnet requires a
fixed public HTTPS wallet origin (`-origin`), such as `https://market.example`.
The pinned package sets this from the release descriptor and rejects overrides.
For a separate coordinator serving both wallet sites, use
`-origin "https://wallet.example.org,http://$ONION_HOST"` in that order.
Preserve the request Host on each front door. Each browser Origin must match
that front door exactly. Only unconfigured development servers follow Host.
Copy the exact value of `location.origin` from the browser. It uses
a lowercase hostname and omits the trailing slash and default port (`443` for HTTPS or `80` for HTTP).

Set `-admin-pubkey` to the operator’s Amber public key to start a separate dashboard
at the root of `-admin-addr`. Its independent `-admin-origin` defaults to that local
HTTP address. Amber authenticates the operator. Dashboard cookies always carry
`Secure` and `HttpOnly`. The coordinator verifies the case and signs confirmed
rulings with its arbiter key. Keep Node.js 22 or newer on its `PATH` for the
bundled case helper.

For external access, configure nginx on the same host as Arket.

- On the DNS site, terminate TLS and redirect HTTP to HTTPS in nginx. Preserve the original
  `Host` header with `proxy_set_header Host $http_host;`.
- Route the wallet hostname to `-addr`. For a remote dashboard, set
  `-admin-origin` to a distinct HTTPS origin such as `https://admin.market.example`
  and route that hostname to `-admin-addr`.
- Forward WebSocket `Upgrade` and `Connection` headers over HTTP/1.1 on
  [relay routes](README.md#run-arkets-relay), including `/relay` and
  `/recovery-relay` when enabled.

## Release status

Run `npm run qualify -- <commit>` to check a clean worktree for a specific commit. The script runs the [full checks](../scripts/check.sh), verifies generated files and writes the log, checksums and packages under the artifact root’s `qualification/` directory. Local uncommitted changes stay outside that run.

Qualification extracts the public mainnet and Mutinynet packages, checks their compiled coordinator identities and exercises pinned browser startup in Chromium. Set `ARKET_RELEASE_PROFILES` to a JSON object keyed by `mainnet` and `mutinynet` containing the two public release descriptors when qualifying deployment artifacts. Without descriptors the checks use reserved example origins and test keys. The GitHub `ci-fixtures-*` download uses these test settings even for its mainnet build. Only distribute packages built for your own verified origins and keys.

Monitor `/healthz` for process liveness and `/readyz` for a recent signed relay round trip and database availability. On mainnet and Mutinynet, the Amber-authenticated operator can open Bitcoin recovery for a specific unsettled ruling. The eligible trader must select it and provide the authorized payout before the coordinator can settle it. Record [funded settlement and exit recovery](mainnet-readiness.md#release-checks) separately for the specific release.


## Installed app packages

Publishing a [release or prerelease](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#release) starts [Installed apps](../.github/workflows/native.yml) for its tag. Editing release notes leaves the builds alone. To build before publication, or to build just one platform, select **Run workflow** and choose the ref and platform. The full release checks must pass before packaging.

| Platform | Download | Networks |
| --- | --- | --- |
| Linux x86-64 | Executable tarball | Mainnet and Mutinynet |
| Android arm64 | Signed APK | Mainnet and Mutinynet |
| Windows | NSIS installer | Mainnet |
| macOS | Disk image | Mainnet |
| iOS 17+ | Unsigned IPA, requires Apple signing | Mainnet |

The default plan builds five packages across Linux, Android and Windows. On an account with hosted Mac access, set the repository variable `ENABLE_APPLE_BUILDS=true` to include macOS and iOS packages and their manual route checks. An explicit request for a disabled platform stops before qualification. The iOS build uses the device SDK and omits Apple code signing. Its detached GPG signature covers the downloadable IPA.

Configure two public JSON objects under **Settings → Secrets and variables → Actions → Variables** for automatic publication. Manual runs take the equivalent inputs. Key each object by `mainnet` and `mutinynet`. A single-platform run for Windows, macOS or iOS only needs `mainnet`.

| Repository variable | Manual input | Contents per network |
| --- | --- | --- |
| `ARKET_WEB_DESCRIPTORS` | `web_descriptor` | Public web service descriptor |
| `ARKET_NATIVE_DESCRIPTORS` | `descriptor` | Matching network, coordinator ID and service public key, with non-loopback Direct WSS routes and explicit [Tor relay routes](README.md#serve-the-relay-over-tor) (v3 onion WS or WSS) |

For Android, configure the secrets `ANDROID_KEYSTORE_BASE64` (base64 PKCS12 with alias `arket`) and `ANDROID_KEYSTORE_PASSWORD`. Each platform uses the verified wallet assets for its network. The package jobs use Rust 1.97.0.

After qualification and the shared wallet builds, each platform and network [builds and verifies its package](../.github/workflows/native-build.yml) independently. [Signing and publication](../.github/workflows/native-sign.yml) require that package to pass verification. A failed Android build on one network leaves the other eligible. Windows uses a pinned native GnuPG archive and checks the installed NSIS package and payment links on Windows.

For a published release or prerelease, each successful job automatically attaches the verified app and its `.asc` to that release. A manual build only creates Actions downloads. Each `arket-<network>-<platform>` download contains the package, `BUILD.json`, source commit, SHA-256 checksums, public key and a detached GPG signature for every file. [Configure signing and verify a download](signatures.md).

To investigate a missing download, open the **Installed apps** run summary.

| What the run shows | What happened |
| --- | --- |
| Planning succeeded, but the pair is absent from **Planned app downloads** | The platform or network was disabled or outside the request. |
| **Package builds not attempted** | Planning, qualification or the shared wallet assets blocked the builds. |
| Failed or cancelled `package` job | Build, verification or transfer did not complete. Check the job steps to see how far it got. |
| Only `unsigned-android-<network>` appears | This temporary transfer contains the APK before signing. Check the Android signing job for that network. |
| Successful `package` job with a missing download | Check the platform and network summary for APK signing, GPG signing and publication results. A manual run never attaches files to a release. |

For local Android builds, install both SDK platforms used by the pinned Tauri toolchain. The library uses API 36 and the generated app uses API 37.

```sh
sdkmanager 'ndk;28.2.13676358' 'build-tools;36.0.0' 'platforms;android-36' 'platforms;android-37.0'
```

On default-branch pushes, **Quick checks** warms the Gradle wrapper and `buildSrc` plugins and the pinned NDK on a cache miss. Builds use installed SDK tools first and fetch missing packages. Only manual device tests cache the Android 35 system image and emulator. The caches exclude device state and signing keys. Gradle configuration caching stays off.

### Installed app checks

Release qualification runs the route verifier tests, including Android process handoffs, and exercises Windows, macOS and iOS fixtures in Linux Chromium with a mock native bridge. These checks cover HTTP, WebSockets, SOCKS interruption and recovery over Direct. They cannot detect Android WebView regressions.

Run [Native Tor interruption](../.github/workflows/native-routes.yml) manually to test Windows WebView2 and a fresh Android emulator. With Apple builds enabled it also tests macOS WKWebView and the iPhone simulator. The Android test requires a KVM-capable runner and uses an x86-64 debug APK without release signing secrets. The manual workflow runs independently of releases and prereleases.

For the Linux archive, keep `arket-desktop`, `arti`, `arket-icon.png` and
`install-links.sh` together. Run `bash install-links.sh` to register the
per-user launcher, the three payment schemes and `arket-trade` links.
Use `bash install-links.sh remove`
before moving or removing it. Choose a default handler in your desktop settings.
The Windows installer registers a separate handler for each edition. The portable
ZIP leaves registration to the user. macOS includes the schemes
in the app bundle. On iPhone, signing the app and its Share extension requires
matching App Group entitlements for the selected edition.

Check the following in an isolated profile using test funds.

Open a private Telegram alert while the app is locked. Choose **Open in Arket app**
and unlock. Check that the correct room opens without a payment prompt, and
that a later restart does not repeat the navigation.

1. Open a Bitcoin link before unlock. Confirm Send shows the original address
   and amount. Try a Lightning link during review. The review must stay unchanged.
2. Share one QR image on a phone or drop it into the desktop window. Check that
   wrong-network requests and images with two codes cannot be approved.
3. Enable background running. Close the desktop window and reopen from the tray
   or a second launch. Lock from the tray and the OS. Neither should leave an
   unlocked wallet. Quit and verify that the process exits.
4. On a phone, switch away while viewing the payment chat. Check the switcher
   preview, return to the current trade and confirm it has not marked fiat sent.
   Test cancellation of biometric unlock and the password fallback.
5. Check a scheduled deadline after wallet lock. Replace or close the test trade,
   reconnect and confirm that the old reminder disappears. Linux needs a running
   process. On mobile, check delayed delivery as well as the foreground inbox.

### Checking Android notifications

Open **Trade updates** in the unlocked wallet. Choose **Allow notifications**
if it appears. You can do this before your first trade. It does not start
background listening. **Android notifications** opens the relevant system
settings. **Send test** posts a local alert to the same channel as real updates. Look for **Arket test** in the notification shade
within a minute. This check needs no funds or trade. Android can deliver
the notification without a banner. On devices with a **Pop on screen**
switch, the **Trade updates** channel controls that separately.

For an end-to-end check with test wallets, leave an active trade open and
send Arket to the background. The quiet **Listening for trade updates**
notification indicates the background listener is running. Send a chat
message from the other test wallet. Tap the separate trade alert and check
that it opens the trade after authentication.

Repeat with the screen off. Have the maker fund the trade while the taker’s
wallet is locked. Expect a generic **Arket** alert on the taker’s device
within a couple of minutes if Android keeps the app running. Unlock to check
the inbox. Repeat after a brief network outage. Lock the wallet manually and
check that **Listening for trade updates** disappears. These checks work
without Google Play Services. A local test alone cannot check the live connection.

On a fresh test install, also allow notifications in Android settings before
opening Arket. Schedule a test deadline without sending a test alert first.
Background the app and let Android reclaim the process. Check that the
reminder appears once, even if the receiver must create the trade channel.
Android may delay the alarm. Force stop and process eviction behave differently.

On a test device, repeat the tap after changing the system font size.
Android can recreate the activity while keeping the app process alive.
Return from notification settings with alerts disabled, then enabled. Check
that the inbox shows the new permission and never reopens a previous alert.
Restore the device settings after testing.

## Coordinator market settings

The coordinator starts with built-in defaults. Copy [market.example.jsonc](../market.example.jsonc)
to a private operator location and set `ARKET_MARKET_CONFIG_FILE` in the coordinator environment.
The file accepts a JSON object with optional full-line `//` comments. Relative paths start at
the process working directory. You can keep just the fields you want to override.

From the repository root, validate the file without a database, wallet, signing key or network connection.

```sh
mkdir -p .local
cp -n market.example.jsonc .local/market.jsonc
export ARKET_MARKET_CONFIG_FILE="$PWD/.local/market.jsonc"
(cd server && go run ./cmd/arket -check-market-config)
```

Restart the coordinator with the same environment to apply changes. Each draft keeps
its own signed economics and payment options through matching,
settlement, cancellation and recovery. If an expired offer no longer qualifies, create
a new offer and review its terms. New rate observations use the configured
[background price feeds](market-prices.md). By default prices more than 5%
from the currency median are excluded before averaging. Change that cutoff with
`market_price_outlier_bps`.

| Setting | Default | How to change it |
| --- | --- | --- |
| Trade size | 22,000–5,000,000 sats | Set `min_sats` and `max_sats`. The coordinator checks the offer range and the accepted price. |
| Fees | 0.5% maker + 1% taker | Set `maker_fee_bps` and `taker_fee_bps`, or set `platform_fee_bps` to their combined rate. Each trader’s fee rounds up to whole sats. |
| Deposits and penalties | 5% deposit, penalty of 100% of the matched deposit, equal split | Set `deposit_bps`, `slash_bps` and `slash_platform_bps`. The platform share rounds down. |
| Offer form | Up to four compatible methods, −10% to +50% premium | Restrict currencies, payment methods, method count, premium range and fiat cap. SWIFT requires a route profile. |
| Deadlines | Draft 30 minutes, listing 3–24 hours | Set listing bounds and default, draft lifetime, funding choices, chat duration and payment hours per speed class. |

One basis point is 0.01%. A combined rate alone assigns one third to the maker
(rounded down in basis points) and the rest to the taker. With one role and the total,
the coordinator calculates the other role. If you supply all three, they must agree.
The platform receives one combined output. At the minimum trade size, settlement,
penalty shares and any change must each remain spendable at 330 sats or more.
For example, lowering the minimum to 10,000 sats works with a 20% deposit, a
1.5% maker fee and a 2% taker fee. The validation command checks these constraints.

Set `payment`, `escrow_reserve_hours` and `swift_profiles` in the same market
file. If you omit the file, the coordinator uses the built-in defaults.

### Payment windows and maker deposits

The coordinator must publish the listing limits, escrow reserve, payment windows and all three funding menus (`instant`, `regular` and `slow`). The fastest offered method determines the maker’s funding choices. Defaults are 2, 2½ or 3 hours for instant methods, and 2–8 whole hours for regular and slow methods. Preparing a take leaves the offer visible and available to others. The coordinator verifies funded contributions and confirms one match. Losing takers have signed returns covering their full contribution. At match, both traders can write. Seller messages stay pending until the payment window opens.

The seller locks the principal and deposit together. The buyer locks the other deposit. For eligible automatic buy and fixed sell offers funded in one transaction, the payment window starts when Arket verifies both outputs and accepts the match. Otherwise it starts when Arket verifies the buyer’s signed payout. A category’s `chat_hours` value of zero follows that payment deadline. A positive value sets a separate chat window from the same start. Both outputs must cover the longer window plus the reserve, 102 hours by default.

Regular SEPA requires at least 48 elapsed hours. SWIFT uses a configured route for the chosen currency with a duration of 24–168 hours. Check the [timing and coverage rules](trade-chat-implementation.md) before changing these settings.

If the maker fails to secure a match, the taker can claim after the funding deadline once pending funding is reconciled. The taker’s original contribution returns independently. The penalty transaction spends the original maker deposit at or after the signed latest match time plus the funding window. This can be later than the claim. By default the platform takes half the matched penalty rounded down and the taker gets the remainder. Any unused deposit returns to the maker.

An unmatched listing incurs no penalty. Public expiry stops matching. After the separate deposit timeout the coordinator can return the full deposit automatically while it remains spendable on Ark. Expired or swept deposits may require a maker-signed batch.

The VTXO enforces the earliest spend time and requires both the arbitrator and Ark operator to sign the penalty path. The coordinator enforces claim eligibility and the allocation. Those two signers acting together after maturity can choose different outputs. An unavailable operator can delay collection.

### Local escrow regtest

Use a separate Ark regtest stack and disposable, funded CLI wallet. The [escrow runner](../scripts/test-escrow-regtest.mjs) defaults to the `arkd` container on `http://127.0.0.1:7070` and a wallet in `/tmp/arket-renew-e2e` inside that container pointing to `http://localhost:7070`. It needs at least 25,200 synthetic sats and exclusive use of the wallet. From the repository root, run

```sh
node scripts/test-escrow-regtest.mjs
```

The runner checks the network and signer, then requires the original balance to return between tests. An interrupted run can strand test funds. The local development Compose file supplies only PostgreSQL.

Set `ARKET_REGTEST_ARK_URL` to the host loopback URL, `ARKET_REGTEST_ARK_CONTAINER` to the container name and `ARKET_REGTEST_ARK_DATADIR` to the CLI wallet directory inside it to select a different disposable stack. The runner supplies the same settings to every test. To run the penalty test alone, export all three settings and run `ARKET_TEST_LOCAL_PENALTY=1 go test ./internal/market -run '^TestMakerPenaltyRegtest$' -count=1` from `server/`.

The penalty test funds two 5,000-sat deposits. After an early claim is rejected, it moves the first deposit to a renewed offer and withdraws it. The second deposit exercises the mature claim. The provider may index a submission after returning its ID. The test retries an empty pending lookup with the original proof, checks the exact transaction and verifies the finalized outputs through the indexer.

Use the runner for both pairing tests. It pins the local exit delay and forfeit script in a disposable build and checks the CLI’s public receiving key against its address before funding.

The test drops the first successful submit reply and recovers by transaction ID. It verifies the seller’s combined funding and ordinary release, full returns to losing takers of both roles, and both refund outputs when a buyer posts the offer and the traders agree to cancel.

In the final test the seller reserves the sale amount and the buyer stops signing after the payment report. It drops a registration reply, looks up the exact queue entry and cancels it with signed proofs. The test then drives two batches and verifies every replacement and payout. A separate disputed trade checks the buyer and arbitrator signing together, the rounded awards and the platform dispute fee after a lost reply. The browser suite checks the renewal schedule and recovery after missed notifications.

To rehearse a provider key change, use a separate regtest stack with two
disposable signers. Fund with the first, report payment, then restart the
provider on the same wallet and database with the second signer active and
the first listed as deprecated. Use a local build with those two public pins.
Have the seller authorize renewal and verify that the original payment
clock survives. Interrupt registration once with a matching request in the
queue and once after the provider has consumed it. Check that the latter
requires no deletion. Finish by verifying each payout on the indexer.
The ordinary runner leaves its provider’s keys alone. The [recovery cases](../server/internal/httpapi/window_binding_test.go)
also run against disposable PostgreSQL.

On a local arkd v0.9.26 stack, a PostgreSQL deadlock during a multi-input transfer left the deposit missing from the index even though the provider recorded finalization. Check the provider logs and original transaction before repeating a failed funding attempt. Limiting `ARKD_PG_DB_MAX_OPEN_CONN` and `ARKD_PG_DB_MAX_IDLE_CONN` to 2 avoided the deadlock in repeated local tests. This setting is specific to the test stack and does not repair existing missing outputs.
