# Arket

Arket is a self-custodial Ark wallet and a peer-to-peer Bitcoin market. Use Mutinynet test sats and simulate fiat payments.

## Development and contributing

The default source build is for local development on Mutinynet. To build the web app,
use Linux x86-64, Node.js 24.22.1–26 and Go 1.26.12 or newer. From the repository root, run

```sh
npm ci
npm run build
```

Follow the [local setup guide](docs/setup.md#local-development) to start PostgreSQL, the relay and the coordinator.
For an operator deployment, [build a pinned package](docs/setup.md#build-and-run-the-app-bundle)
and [verify its network](docs/mainnet-readiness.md#two-deployments).
See [How Arket works](docs/README.md), the [API specification](api/openapi.yaml) and the [contributor guide](CONTRIBUTING.md).
Please [report vulnerabilities privately](SECURITY.md).

## License

Arket’s own code is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). Third-party components and assets are covered by their respective licenses. See [third-party notices](web/public/licenses/), [payment artwork sources](web/public/assets/payment-methods/sources.json) and [Arkade SDK and Swap attribution](web/public/licenses/arkade-typescript.txt).
