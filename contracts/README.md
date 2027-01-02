# Escrow policies

Arket compiles its deposit, escrow, automatic funding and settlement policies with the Arkade compiler.

| Source | Use |
| --- | --- |
| `OfflinePairing.ark` | Pair a buyer deposit alone or with the seller's contribution, or fund a sale from a deposit and spendable sale output |
| `Offer.ark` | The maker's publication deposit, including its fixed timeout |
| `Escrow.ark` | The taker's contribution from funding and the maker's contribution after pairing |
| `Release.ark` | The exact two-input sale payout, including release after renewal |

Arket uses Arkade compiler 0.3.1 at build time. The application uses the native Ark libraries and generated path names. After editing a policy, run `npm run generate:contracts` and review the generated Go and TypeScript files. Builds and tests run `npm run check:contracts` to verify the output.

The generator checks the compiler’s raw instructions for every named path, including key order, witness bindings and timelocks. It rejects extra leaves or instructions. For `Release.ark` it checks the exact transaction comparisons before emitting the native verifier. This policy runs locally before signing. Its implicit leaf is never installed in either Taproot tree.

The buyer's payment report and the seller's post-renewal release commit to the compiled policy hash. The generator checks that hash against `contract.release_code_hash` in [the protocol vectors](../api/vectors.json) before writing either file. A compiler upgrade can change the hash even when the payout amounts and recipients stay the same. Review the emitted instructions before updating the vector. Approvals signed under a different hash cannot authorize this policy.

The coordinator reuses the compiled version, locktime, sequence and zero-value anchor checks for cooperative Ark transactions and their checkpoints. Each operation checks its own inputs and allocation. The timed maker penalty has its own locktime check. The wallet rebuilds the SDK template and checks each input's value, script, spending leaf and signature flags separately because the transaction ID omits that information.

The cross-language tests compare each leaf and Taproot output with the SDK’s direct compiler translation. They cover both maker roles, both contributions, the minimum and maximum relative delays, and the maximum publication timeout. They also check the release hash in both languages and exercise ordinary and renewed payouts. Run them with `cd server && go test -count=1 ./internal/market -run '^(TestCompiledContractParity|TestCompiledPayoutComparison|TestContractExitDelay|TestBitcoinRulingLeaf|TestSDKMakerBondCompletionPreservesBothRolesAndExactPayout|TestRenewedRelease)$'`.

The active scripts enforce signing keys and time locks. The wallet and coordinator verify payout amounts, recipients, fees and renewal continuity. See [the settlement protocol](../CONTRACTS.md).

Installing the implicit `settle` leaf would let the operator key satisfy that Bitcoin branch alone. Arkade also supports [binding an explicit signer set to a function](https://github.com/arkade-os/compiler/blob/master/docs/language/tapscript.md#binding-a-leaf-to-an-arkade-script-function). That would require a different policy and provider testing. This verifier checks the final escrow scripts as inputs, so embedding those scripts in the function that determines their own Taproot keys would create a circular dependency.

## From publication to payout

[Automatic pairing](../api/signing.md#automatic-maker-pairing) adds a fill leaf to the deposit. A seller also approves a spendable wallet output. When two offers share that output, its owner signs a separate permit for each deposit. Each permit binds both checkpoints, the maker, change destination, cutoff and limit. The provider checks the program before signing. The arbiter and provider together could bypass it. Integration qualification runs the program in the Arkade emulator, using a separate test module to keep it out of application dependencies. Run `cd contracts/test && go test -mod=readonly -count=1 .`.

A buyer deposit marked `joint` uses a different fill leaf. Only the first input can use that permit. The buyer’s deposit stays intact at output 0. A seller joining the transaction signs for the exact sale amount, deposit and any change. Output 1 holds the seller’s contribution under the same escrow script. The wallet and coordinator check the agreed price and deposit. The buyer can still use the same leaf for an independent pairing. Earlier deposits retain their original script.

On a fixed sale, the seller’s joint leaf can combine the deposit and sale outputs of the same publication with the buyer’s inputs. The permit binds both seller checkpoints. The wallet and coordinator verify their parent and order. The program checks the seller’s two inputs, caps the sale amount and sends change to the approved wallet at output 2. Outputs 0 and 1 hold the seller’s and buyer’s contributions respectively. A shared or later-funded sale keeps its original script and pairs separately.

Before pairing, the maker and arbitrator co-sign the publication deposit with the provider. Its timeout is fixed at the latest permitted match time plus the funding window. After that time the arbitrator and provider can spend it together. Arket checks whether the deposit returns to an unmatched maker or covers an admitted no-show claim. The seller can still spend the sale amount until funding, including when they approved automatic funding for that offer.

Each trader funds one output. A seller taking an offer funds the deposit and sale together. A seller posting an offer combines the publication deposit and wallet inputs at pairing. A buyer funds only a deposit. The paired outputs have distinct outpoints and the same script. Independent returns before payment readiness still require the owner, arbitrator and provider.

Ordinary release needs both traders and the provider. The buyer signs the exact payout in advance. Renewal replaces both outpoints and consumes the current renewal permission. If no current buyer signature remains after renewal, the seller can release with the arbitrator and provider after both the signed payment report and the replacement history verify. Each further renewal requires a new participant authorization.
