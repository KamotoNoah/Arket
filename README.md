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

Open <http://127.0.0.1:8195> for the app and Help Center. For a frontend development session, start the coordinator with `-addr 127.0.0.1:8086` and run `npm run dev`. Vite serves the app on 8195 and proxies service configuration to the coordinator. Use `npm run preview` in place of the development server to inspect a build. Both frontend commands require port 8195. Stop the two foreground services with Ctrl+C and run `docker compose -p arket-dev down` to stop PostgreSQL.

Run `npm run typecheck`, `npm test`, or `./scripts/check.sh` from an environment with `ARKET_ARTIFACTS` set. See [How Arket works](docs/README.md) for the system map, protocol, and relay configuration.

See [Contributing](CONTRIBUTING.md) for development checks and [Security](SECURITY.md) for private vulnerability reporting.

## Build and run the app bundle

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
