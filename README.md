# Arket

Arket is a browser-first, noncustodial Ark wallet and Bitcoin marketplace. The current deployment uses Mutinynet. The repository also contains experimental Linux and Android clients.

Open **Help → Help Center** to search the trader guides. [Your first trade](web/src/help/guides/start/first-trade.md) walks through an offer from acceptance to receipt.

## Local development

Use Linux amd64, Node 24.22.1–26, Go 1.26.6 or newer, and Docker with Compose. Browser tests use Chromium. Set a writable artifact directory outside the checkout before installing dependencies.

```sh
export ARKET_ARTIFACTS="$PWD/../arket-artifacts"
mkdir -p "$ARKET_ARTIFACTS/tmp"
npm ci
npm run build
```

The coordinator uses PostgreSQL and a separately provisioned Nostr relay. To build and start the pinned stock relay locally, run:

```sh
docker compose -p arket-dev up -d --wait
node scripts/prepare-strfry.mjs
node scripts/relay.mjs --db "$ARKET_ARTIFACTS/relay-dev" --port 8196
```

In another terminal, create a repository-root `.env` from `.env.example` and set `ARKET_SERVICE_RELAYS=ws://127.0.0.1:8196` for the local fixture. Run the coordinator from the repository root:

```sh
export ARKET_DATABASE_URL='postgres://arket@127.0.0.1:55486/arket_go?sslmode=disable'
(cd server && go run ./cmd/arket -env-file ../.env -fixture)
```

Fresh Compose databases receive the local Mutinynet identity during initialization. The coordinator checks the identity before starting. For separate deployments, run the following from the repository root as a PostgreSQL administrator, once per fresh database. This example provisions Mutinynet.

```sh
psql -X -d postgres -v database=arket_mutinynet -v app_role=arket_mutinynet_app \
  -v network=mutinynet -v coordinator=arket-local-v1 -f server/db/provision.sql
```

Configure authentication for the new login through your database credential manager. Use its connection string for the coordinator. The same script accepts a distinct mainnet database, role and coordinator ID. The current coordinator binary accepts only its compiled Mutinynet identity.

Open <http://127.0.0.1:8195> for the app and Help Center. For a frontend development session, start the coordinator with `-addr 127.0.0.1:8086` and run `npm run dev`. Vite serves the app on 8195 and proxies service configuration to the coordinator. Use `npm run preview` in place of the development server to inspect a build. Both frontend commands require port 8195. Stop the two foreground services with Ctrl+C and run `docker compose -p arket-dev down` to stop PostgreSQL.

Run `npm run typecheck`, `npm test`, or `./scripts/check.sh` from an environment with `ARKET_ARTIFACTS` set. See [How Arket works](docs/README.md) for the system map, protocol, and relay configuration.

See [Contributing](CONTRIBUTING.md) for development checks and [Security](SECURITY.md) for private vulnerability reporting.

## Build a pinned browser release

Set `ARKET_WEB_RELEASE` in the build environment. It contains four public values: the exact HTTPS origin, the wire network, the stable coordinator ID and the coordinator’s 64-character lowercase hex Nostr public key. Obtain the key from the deployment operator. For example, with the public key in `SERVICE_PUBKEY`:

```sh
ARKET_WEB_RELEASE="{\"origin\":\"https://mutynynet.market.example\",\"network\":\"mutinynet\",\"coordinator\":\"arket-local-v1\",\"service\":\"$SERVICE_PUBKEY\"}" npm run build
```

On each public browser startup the release checks the origin and fetches a fresh same-origin `/service.json` before loading the wallet. An unavailable or mismatched descriptor blocks startup, including offline unlock, until verification succeeds. Local development builds open on loopback. The native shell uses its installed configuration. Mainnet builds currently stop before wallet access even when the identity matches. Run `node scripts/test-web-release.mjs` to exercise both profiles with reserved example domains in Chromium.

For a Mutinynet preview behind an HTTPS reverse proxy, set `ARKET_WEB_PROXY_PREVIEW` to JSON containing `network`, `coordinator` and `service` and run `npm run build`. The build pins the service identity and uses the browser's HTTPS origin to fetch `/service.json` and connect to `/relay`. If the backup relay uses a separate canonical address for owner authentication, set `backupAuthRelay` in the same JSON to its configured NIP-42 service URL. The proxy should preserve the browser-facing Host and forward WebSocket upgrades. This build also supports local loopback over HTTP.

## Build and run the app bundle

For the administration dashboard, configure `-admin-pubkey` with the operator’s Amber public key and keep Node.js 22 or newer on the coordinator’s PATH. The package includes the private case helper beside the web directory. Amber authenticates the session. The coordinator verifies the selected case and signs confirmed rulings with its arbiter key.

Run `npm run package` to create a checksummed Linux archive under `.local/`.
The archive includes the coordinator, web app, verifier, and notices.
Provision PostgreSQL and the relay separately using the commands above, or set
`ARKET_DATABASE_URL` and `ARKET_SERVICE_RELAYS` for your own services. The coordinator
launcher reads the bundle’s `.env`. Exported environment values take precedence. The relay
URLs must be reachable from the coordinator and browser.
To smoke-test the extracted archive with a disposable database, run
`./arket -fixture` from the extracted directory and open <http://127.0.0.1:8195>.

## License

Arket’s own code is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). Third-party components and assets are covered by their respective licenses. See the [Arkade SDK and Swap attribution](web/public/licenses/arkade-typescript.txt).

## Release status

Use Mutinynet test sats and simulate fiat payments.


### Installed app packages

The **Installed apps** workflow builds a Windows installer, a macOS disk image, and an unsigned iPhone IPA. Select one platform or all three in GitHub Actions. Supply the public web deployment’s `service.json` and a native descriptor with the same Mutinynet coordinator key, externally reachable WSS Direct relays, and Tor routes. All selected packages embed the same validated assets. Windows and macOS bundle the Arti executable. The iPhone build embeds the Rust Arti library from RoboSats Exp. and requires iOS 17 or newer. Sign the IPA before installing it on a device.

### Payment windows and maker deposits

The coordinator can set `ARKET_PAYMENT_POLICY_FILE` to a JSON file. Class ranges use whole hours. A method assignment changes the policy for new offers. Each published offer keeps the class and duration its maker signed for each method.

```json
{
  "classes": {
    "instant": {"min": 4, "default": 6, "max": 24},
    "regular": {"min": 24, "default": 24, "max": 48},
    "slow": {"min": 48, "default": 72, "max": 168}
  },
  "methods": {"sepa-instant": "instant", "sepa": "regular", "swift": "slow"}
}
```

Regular SEPA requires at least 48 elapsed hours. SWIFT uses the configured route for the chosen currency. The taker chooses one method, and its clock starts once escrow is ready. Chat opens at match. The seller can send messages once the sale amount is locked.

If the maker fails to secure a match, the taker can claim after the funding deadline. The taker’s original contribution returns independently. For an unpaired publication deposit, the coordinator saves a separate, exact penalty transaction. Its earliest spend time is the maker’s signed latest match time plus the funding window. Half the deposit for the matched amount goes to the platform (rounded down), the rest to the taker, and any unused deposit to the maker. Unmatched listings incur no penalty.

The VTXO enforces the earliest spend time and requires both the arbitrator and Ark operator to sign the penalty path. The coordinator enforces claim eligibility and the allocation. Those two signers acting together after maturity can choose different outputs. An unavailable operator can delay collection.

Mainnet and Mutinynet use the same bond contract with their pinned operators. Mainnet retains its existing offer-enable flag. The local regtest qualification (including recovery of a lost submit reply) runs with `ARKET_TEST_LOCAL_PENALTY=1 go test ./internal/market -run TestMakerPenaltyRegtest -count=1` from `server/` against the funded local renewal regtest stack.
