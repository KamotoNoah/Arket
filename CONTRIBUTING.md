# Contributing to Arket

Use the [local setup guide](README.md) and test with synthetic data on an isolated database and relay. Reuse the existing wallet and coordinator entry points. Keep wallet keys, signing material, live account records, and provider credentials out of source, fixtures, and logs.

- Run `npm run typecheck` and the tests for the behavior you changed.
- Run `npm run generate` when you change the API contract and include the generated changes.
- Run `./scripts/check.sh` for changes that span the wallet, coordinator, or recovery lifecycle.
- Use [Architecture](ARCHITECTURE.md) for financial and recovery boundaries and the [glossary](GLOSSARY.md) for domain terms.

Follow [the security reporting instructions](SECURITY.md) for vulnerabilities.
