# Arket

Arket is a self-custodial Ark wallet and a peer-to-peer Bitcoin market.
The buyer and seller lock Bitcoin in escrow and arrange the fiat payment outside Arket.

**Pre-release software.** Use Mutinynet test sats and simulate fiat payments.
GitHub CI packages use example keys and origins, including packages labelled mainnet.
Do not deploy them or send real funds.

## Try Arket locally

Follow the [setup guide](docs/setup.md#local-development) to install the prerequisites
and build the app. The default build uses Mutinynet.

- **Trade Lab** — Run `npm run lab` to [explore sample trades](docs/setup.md#ports-and-frontend-tools) without a wallet or coordinator.
- **Browser** — Start PostgreSQL, the relay and the coordinator, then open <http://127.0.0.1:8195>.
  The coordinator’s `-fixture` mode simulates offers and disables settlement.
- **Terminal** — Run `./arket-cli help` for commands or `./arket-cli tui` for an interactive session.
  The [terminal guide](docs/cli.md) also covers MCP access and approvals.
- **Desktop and mobile** — See [build instructions](docs/setup.md#installed-app-packages)
  and [connection settings](web/src/help/guides/problems/connection.md). Tor is available in installed apps.

## Documentation

- [First trade](web/src/help/guides/start/first-trade.md) · [Wallet backups](web/src/help/guides/wallet/backups.md) · [Payment problems](web/src/help/guides/problems/trade-payment.md)
- [How Arket works](docs/README.md) · [Escrow contracts](CONTRACTS.md) · [API specification](api/openapi.yaml)
- [Network and release checks](docs/mainnet-readiness.md) · [Contributing](CONTRIBUTING.md) · [Report a vulnerability privately](SECURITY.md)

## License

Arket’s own code is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). Third-party components and assets are covered by their respective licenses. See [third-party notices](web/public/licenses/), [payment artwork sources](web/public/assets/payment-methods/sources.json) and [Arkade SDK and Swap attribution](web/public/licenses/arkade-typescript.txt).
