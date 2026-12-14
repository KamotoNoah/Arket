# Arket

Arket is a self-custodial Ark wallet and a peer-to-peer Bitcoin market. Use Mutinynet test sats and simulate fiat payments.

## Development and contributing

On Linux x86-64 with Node.js 24.22.1–26 and Go 1.26.12 or newer, build the web app from the repository root.

```sh
npm ci
npm run build
```

Follow the [local setup guide](docs/setup.md#local-development) to start PostgreSQL, the relay and the coordinator.
See [How Arket works](docs/README.md), the [API specification](api/openapi.yaml) and the [contributor guide](CONTRIBUTING.md).
Please [report vulnerabilities privately](SECURITY.md).

## License

Arket’s own code is licensed under the [GNU Affero General Public License v3.0 only](LICENSE). Third-party components and assets are covered by their respective licenses. See the [Arkade SDK and Swap attribution](web/public/licenses/arkade-typescript.txt).
