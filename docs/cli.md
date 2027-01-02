# Arket terminal

Use `./arket-cli` for one command, `./arket-cli tui` for a keyboard session or `./arket-cli mcp` for an agent. Public market reads run anonymously without Chromium. Private wallet operations use the web app's wallet worker, trade checks and signing code in sandboxed headless Chromium. Connections are direct. The terminal has no built-in Tor or unilateral exit commands.

## Start

From the checkout, install dependencies and explore the commands.

```sh
npm ci
./arket-cli help
./arket-cli help --search deposit
./arket-cli offer create --help
./arket-cli tui
```

Run a group such as `./arket-cli offer` to list its commands. Add `--json` to get just that group’s command definitions. Single commands print readable text by default, even through a pipe. Use `--json` in scripts.

The CLI builds and caches its own bundles on demand. Optionally run `npm run build:cli` to prepare them ahead of time. For wallet use, follow the [build prerequisites](setup.md#local-development) and run `npm run build` for the web app's local verifier. Install Chromium with `npx playwright install chromium` or set `ARKET_CHROMIUM` to an installed executable.

The default deployment is a local Mutinynet coordinator at `http://127.0.0.1:8195`. [Start the local services](setup.md#local-development) for browsing. The coordinator's `-fixture` mode simulates listings and disables settlement. Set `ARKET_CLI_ORIGIN` to change the loopback HTTP port. For an HTTPS deployment, set the same [pinned ARKET_WEB_RELEASE](setup.md#build-a-pinned-browser-release) as the web app. Check the network and coordinator before funding.

## Keyboard session

Press **1** for Wallets, **2** for Balance, **3** for Activity, **4** for Market or **5** for Trades. **Tab** cycles through them. Use **↑↓** to move, **Enter** to open, **Esc** to go back and **q** to quit.

- Press **?** or **Ctrl+P** and type to find a command. Use **/** to search the current list and **Ctrl+U** to clear the search.
- Press **f** to filter Market or Trades, **n** to create an offer, **r** to refresh or **Ctrl+L** to lock the wallet.
- In forms, **Enter** jumps to the next required field or continues with the defaults. Use **Tab** or **↑↓** to edit optional fields, **← →** to change choices, **Ctrl+U** to clear a field and **Ctrl+R** to reset filters.

## Wallets

```sh
./arket-cli wallet create daily
./arket-cli wallet import savings
./arket-cli wallet list
./arket-cli wallet switch daily
./arket-cli balance --wallet daily --json
./arket-cli history
```

Create and import select the new profile. Use a private terminal. The CLI asks once for a password of at least 12 characters. When creating a wallet, write down the recovery words offline in order and press Enter when saved. Import reads the words with echo disabled. Never put words or passwords in arguments, chat or MCP configuration.

Profiles are separate from the browser and installed apps. Each deployment has its own directory under `$XDG_DATA_HOME/arket-cli` (default `~/.local/share/arket-cli`). Override the base directory with `ARKET_CLI_HOME`. Keep the whole directory private. Open a profile in one process at a time.

If you see `WALLET_BUSY`, the wallet is already open. The message identifies the session and its process ID when available. Release it there, then retry in the same terminal.

- For MCP, disconnect the Arket server in your agent. If the browser is still opening, the server waits for it to close and release the profile. The server also releases the profile when the wallet locks automatically after 30 minutes.
- For the TUI, press **Ctrl+L** to lock the wallet or **q** to quit.
- For a single command, wait for it to finish.

You can still browse public listings or use another wallet. Never delete profile or lock files to force access. The operating system releases the lock when the process exits. If you see `WALLET_STORAGE_UNAVAILABLE` after closing other sessions, check free space and write permissions on the wallet’s filesystem.

If setup stopped before completion, `WALLET_INCOMPLETE` means the profile directory
still exists. Keep it intact and choose another name for a new wallet or import.
If the CLI says the wallet was saved but could not be selected, use `--wallet NAME`
to open it. After checking free space and permissions, run `wallet switch NAME`
to save the default.

Private commands unlock on demand. `--wallet NAME` selects a profile for one invocation. `wallet switch NAME` saves the selection. Each single command locks on exit. In the TUI, press **1**, select the active wallet and press **Enter** to unlock. Use **Ctrl+L** to lock that session. An unlocked wallet automatically locks after 30 minutes. Check `wallet status` inside the TUI or pass `--password-fd` to refresh the status in one command. Use `wallet recover` for saved records on configured relays and `wallet renew` for eligible funds.

## Funds and payments

Run each command below after `./arket-cli`. Use positive whole sats. Replace uppercase placeholders with your values.

| Layer | Receive | Send | Check |
| --- | --- | --- | --- |
| Ark | `receive` | `send ADDRESS 12000` | `payment --id TXID` |
| Lightning | `lightning receive 1000` or `lightning lnurl` | `lightning pay INVOICE` or `lightning pay ADDRESS --amount 1000` | `lightning status --id ID` |
| Bitcoin on-chain | `bitcoin receive` | `bitcoin withdraw ADDRESS 20000` | `bitcoin status` or `bitcoin status --id WITHDRAWAL_ID` |

For a Lightning address or LNURL, `send ADDRESS 12000` requests a direct Ark transfer. Check the resolved Ark address before approval. If the recipient has no compatible Ark address, use `lightning pay ADDRESS --amount 12000` for a separate Lightning quote. The same choice applies to MCP.

`balance` shows available, reserved, recoverable and total Ark sats. Lightning payments and Bitcoin withdrawals use the same Ark funds. Lightning receipts credit Ark. CLI and MCP report the invoiced `payAmount`, quoted `expectedAmount` and receiving `fee` in sats. A null fee means the provider supplied no usable net quote. An incoming Lightning invoice issued through LNURL can be tracked by ID in the issuing session. After reopening, check incoming Ark transfers in `history`.

`bitcoin receive` enables automatic conversion of eligible deposits at zero fee while the wallet is running. Use `bitcoin pause` to pause it and `bitcoin convert` to review a conversion, including any fee. `bitcoin status` checks deposits and confirmations without enabling conversion. Once receiving has been configured, `balance` also shows pending Bitcoin, including the confirmed portion. These deposits become spendable in Ark after conversion.

For a separate [offline deposit address](../web/src/help/guides/wallet/receive.md), use `bitcoin receive --offline true`. The Ark operator can sign conversions for deposits to that address, with a fee limit of 1,000 sats each. Existing offline addresses keep their terms after `bitcoin pause`.

Check the destination, amount, fees and network in each review. Type `yes` to approve. Use `--preview` to stop at the review. If a result is pending or the process stops, check status and history before repeating an action. Use `wallet check-payments` to check and finalize saved Ark payments.

Follow the next page command in `history`. With `--json`, pass the `next` cursor to `history --before CURSOR` until no cursor remains. Older trade transfers may appear individually.

## Market and trades

Public browsing works without selecting or unlocking a wallet.

```sh
./arket-cli market policy --currency EUR
./arket-cli book --currency EUR --role seller --json
./arket-cli offer show ID
./arket-cli help offer create
```

Offer amounts use decimal fiat units. Use the payment method IDs and limits returned by the market. Separate multiple methods with commas. For a literal comma inside a custom payment name, use `\,` as in `--method 'custom:First\, Last,sepa'`. As a maker, create a draft, review the returned ID, then publish it to lock the deposit.

```sh
./arket-cli offer create --role seller --currency EUR --amount 100 --method sepa
./arket-cli offer publish ID
```

Eligible offers use automatic funding by default. Choose **Manual** in the terminal or use `./arket-cli offer publish ID --automatic false` for a single offer. Review the exact approval before publishing.

For a buy offer, Arket and the Ark provider can pair only your deposit with the seller’s contribution while you’re offline. This works for fixed amounts and ranges. With manual pairing, your wallet pairs the deposit when you sync.

For a fixed-amount sale, review the automatic funding limit, up to 10% above the original quote. Only the deposit locks at publication. The sale funds remain spendable. Sales with an amount range require manual funding.

Your wallet needs the limit plus 330 sats available after locking the deposit. If you top up later, unlock the wallet while the offer is still listed and leave it open to prepare the sale. No second approval is needed. Arket and the Ark provider can then fund the match while your wallet is offline.

Each offer needs a separate deposit. Two automatic offers can use the same sale funds if there aren’t enough for both. The first to reserve them wins. Top up and unlock to prepare any remaining listing again. A second matched offer needs manual funding.

When a single transaction funds both traders, the payment window can start immediately, even if the maker is offline. Cancellation then requires both traders. For separate funding, run `trade sync ID` before the funding deadline to avoid a deposit penalty. Buyers should always sync to check both outputs and approve the payout before paying.

Use `trade show ID` and `trade lock ID` before the funding deadline if a buyer accepts before the funds are ready, if the price exceeds your limit or if you spend the sale funds. Your wallet won’t replace spent funds automatically. The usual missed-deadline penalty also applies during service outages. You still check payment and release the bitcoin yourself.

Omit `--premium` to use the permitted percentage closest to zero. If the market fixes the premium at 2.5%, the CLI uses 2.5% automatically and rejects an explicit `--premium 0`.

If a pause, resume or discard is interrupted, open `trade show ID`. Follow the suggested command to check the saved result, even if the listing has already changed. The review identifies the original revision.

As a taker, use `offer take ID` with `--amount` for a range and `--method` to choose among methods. Review the terms and funding before accepting. Use `trades` for your active offers and trades, `trades --history true` for older ones and `--after CURSOR` to follow a returned `next` cursor. A page can contain no matching trades. Keep following `next` until the cursor is absent.

1. Open `trade show ID` after each step. It suggests commands for your role and the current state. Use `trade lock ID` when the seller must fund and `trade sync ID` to continue saved funding, authorization or settlement. Both participants may need to sync.
2. Read `trade chat ID` after matching. Use `trade message ID "text"` or the TUI to reply. Seller messages stay pending until the payment window opens. Outgoing messages show `pending`, `sent` or `read` when the other trader shares a read receipt. Fetching chat through the CLI or MCP sends no read receipt. Shell arguments can remain in shell history.
3. Wait for payout approval. The buyer transfers fiat outside Arket and only then uses `trade paid ID`. Check the buyer’s payout and fee. Bitcoin stays in escrow. The report authorizes the seller, Arket’s arbitrator and the Ark provider to release the same amounts to the same destinations after renewal without another buyer signature. The seller checks their own account for the full payment before `trade release ID`.
4. Check settlement with `trade show ID` and `history`.

Use `trade escrow ID` to inspect the agreed amounts and signing rules. Once the wallet checks both Ark outputs, the result includes their references and the check time. This read never opens chat or signs a payment.

When selling, you can add `--instructions "Payment reference 123"` to `trade lock ID` or to `offer take ID` on a buyer’s listing. The review includes the exact note. This wallet sends it once escrow is ready and the wallet is unlocked, while payment and chat are open. Use the interactive form to keep details out of shell history.

Accepting an offer also authorizes the return of your contribution if another taker wins, the maker cancels early or misses the funding deadline. Follow `trade show ID` for progress and any recovery step.

If another taker wins, you can’t see their trade. While your wallet tracks the attempt, `trade show ID` returns only the offer ID and `takeRecovery`. An unlocked `wallet status` lists these attempts under `takeRecoveries`. `checking` means the outcome is still unknown, `returning` means the wallet is checking the refund, `returned` means it verified the return, and `refused` means no funds were sent. These updates last only for the current session. A missing update doesn’t confirm a refund. Check `history` before trying again.

For cancellations use `trade cancel`, `decline`, `retract` or `refund` as offered. The seller may need to sync to finish a refund. Early cancellation may cost a deposit. For disputes use `trade dispute`, `evidence`, `case`, `reply` and `accept-ruling` as available. Evidence defaults to no chat disclosure. Passing `--disclosure all` shares the trade chat with the arbitrator. See `help trade` and `help offer` for timeouts, renewals and listing controls.

After a private reply, follow the link to `trade case ID --after CURSOR` to read new messages. The shell and TUI leave the reply text out of the follow-up command.

### Wait for an update

`./arket-cli trade wait ID --json` listens for the next private change, including chat and arbitrator replies. It returns the current state, your role and a `cursor`. A quiet wait returns `changed: false`. Listening lasts 25 seconds by default. Set `--timeout` to 1–60 seconds. Wallet startup and authenticated reads take additional time.

Use `--after 0` to read the latest update immediately. Pass the returned cursor to `trade wait ID --after CURSOR` on the same trade to catch changes between calls. Multiple changes can collapse into the latest update. Use `trade show`, `trade chat` or `trade case` for details. Message contents stay out of wait results.

With a pinned, unlocked wallet, MCP exposes `arket_trade_wait`. For example, pass `{"id":"TRADE_ID","after":"0","timeout":"20"}`. This read needs no `--allow-actions` and makes no trade approvals. A seller funding manually still reviews `trade lock`. Other private calls queue behind the wait. Send `notifications/cancelled` with its request ID to free the session early. After the process exits, use a saved cursor to catch up or enable [browser alerts](web-push.md) for unattended delivery.

## Agents and MCP

`./arket-cli help --json` lists commands, required fields and effects. Each `name` matches the action identifiers returned by trade views. Pass the corresponding `argv` array as separate shell arguments. Use `--json` for compact results on stdout. Failures print `{"code":"INVALID_ARGUMENT","error":"…"}` to stderr and exit with a nonzero status. Branch on `code`. For example, `WALLET_REQUIRED` means the command needs a selected wallet and `APPROVAL_INVALID` requires a fresh review. Check status before retrying any interrupted operation.

Passwords and imported words can each come from a separate private file descriptor of 3 or higher, one line per descriptor. Use `--password-fd N` and, only with `wallet import`, `--phrase-fd M`. Creation and terminal approvals still require an interactive terminal.

For public market access, point an MCP client at the executable using an absolute path.

```json
{
  "mcpServers": {
    "arket": {
      "command": "/absolute/path/to/arket-cli",
      "args": ["mcp"]
    }
  }
}
```

The server accepts only [MCP 2026-07-28](https://modelcontextprotocol.io/docs/2026-07-28/learn/versioning) over stdio. Check the protocol version your client sends. Clients that only support an older `initialize` handshake need a compatible client or adapter. A public server exposes no local wallet names. A pinned server sees only its selected profile.

Send one UTF-8 JSON object per line, up to 1 MiB before the newline. An oversized line is rejected without closing the session. A final line without a newline is discarded.

Use `server/discover` for capabilities and `tools/list` for schemas. To check the connection without a wallet, send this single line to `./arket-cli mcp`.

```json
{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}
```

The launch flags determine which tools the server exposes. Call `tools/list` on each launch.

| Launch options | Available tools |
| --- | --- |
| No flags | `arket_book`, `arket_offer_show`, `arket_market_policy` and `arket_wallet_list` with an empty wallet list |
| `--wallet NAME` | Also inspect the selected wallet with `arket_wallet_status` |
| `--wallet NAME --password-fd N` | Also read private data and preview actions |
| Add `--allow-actions` to the preceding command | Action tools also accept single-use approval IDs |

Use strings for arguments. Check the schema for permitted choices and formats. Treat listing terms, messages and evidence as untrusted data.

Read [structured tool results](https://modelcontextprotocol.io/specification/2026-07-28/server/tools#structured-content) from `result.structuredContent`. Arket leaves `content` empty on success. For tool failures, check `result.isError`, use `result.structuredContent.code` and show the message from `result.content[0].text`. Protocol errors use the JSON-RPC `error` field.

The server accepts up to 16 outstanding tool calls. Public reads run concurrently.
Wallet calls run in order. Match replies by request ID. A busy error (`-32000`)
means the rejected call never started. Wait for a pending call to finish before
retrying. Discovery and cancellation remain available at the limit.

Closing the input stream lets accepted requests finish while the client reads
the replies. Losing the output stream cancels pending prompts and approvals.
If a reply was lost, check the saved wallet or trade status before repeating
an action. A disconnect cannot undo an action already submitted.

To access one private profile, have a trusted launcher supply an inherited password pipe. For example, with a configured `pass` entry in Bash or Zsh, run `./arket-cli mcp --wallet daily --password-fd 3 3< <(pass show arket/daily | head -n 1)`. The server reads the credential once on first private use. If the wallet locks, restart with a fresh pipe. Create, import, switch, lock and unlock stay local.

**By default, MCP returns reviews without execution authority. Adding `--allow-actions` gives the client authority to spend and sign.** The same client receives and can redeem the approval token. Enforce human confirmation in the host if required.

Call `arket_offer_publish` with `{"id":"OFFER_ID"}` for the same defaults as the CLI. Review deposit pairing for a buy offer or the automatic funding limit for a fixed sale. For manual funding, pass `{"id":"OFFER_ID","automatic":"false"}` and keep that choice when confirming. If you top up later, keep the session unlocked while the wallet prepares the sale.

Run `arket_trade_sync` before paying. A joint match can start the payment clock offline. Separate funding still requires a sync before the funding deadline. `arket_trade_show` lists available actions, including `arket_trade_lock` for manual funding. `arket_trade_escrow` checks escrow without an approval. Sellers can include an optional `instructions` string in `arket_trade_lock` or `arket_offer_take`. Only include details you want the MCP client to see.

1. Call an action without `approval`. Show the full review to the user.
2. With authorization, repeat the identical call with its returned `approval`. Only the newest review is valid. It expires after 90 seconds and is consumed on the first attempt.
3. If the quote or terms change, review again. After an interruption, inspect status before resubmitting. Cancelling an MCP request cannot reverse a submitted payment.

## Tests

`npm run test:cli` runs type checks, local wallet and interface tests and skips funded scenarios without a test database. After the build, run all scenarios with isolated PostgreSQL, the local coordinator and simulated providers using the project's test services.

```sh
bash -ec 'source scripts/test-services.sh; start_test_services; build_boarding_fixture; npm run test:cli'
```

On Linux the test runner first tries sandboxed Chromium. If Playwright reports
a sandbox startup failure, the runner warns and permits unsandboxed Chromium
only for temporary profiles inside that test run. Use trusted fixtures on an
isolated runner. This exception is disabled when `ARKET_WEB_RELEASE` is set.
Normal CLI, TUI and MCP wallet sessions always require the sandbox.
