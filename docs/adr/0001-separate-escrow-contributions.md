# Use one escrow output per trader

The buyer locks their deposit. The seller locks their deposit and the sale amount together. The signed terms track all three amounts independently for fees, refunds and rulings.

A seller taking an offer funds one output. A seller who posted the offer combines the publication deposit and wallet inputs in one pairing transaction. New automatic funding approvals leave the sale amount spendable until a match. Even with advance consent the maker’s wallet must unlock and verify the winner before signing. The coordinator and provider see the inputs and change. The buyer receives a signed transaction reference and can verify the escrow output.

Either participant may need a separate return if the other disappears before payment readiness. A pooled return would spend both parties’ money. Two outputs preserve separate returns at the cost of two checkpoints for normal settlement. Each independent Ark return needs its owner, the arbitrator and the provider. The allocation depends on the reason for cancellation.

Preparing a take leaves the offer visible and open. The first verified funded match committed under the listing lock wins. A funded competitor can recover the full contribution after the coordinator verifies the loss.

The winning taker can claim a full return if the maker misses the funding deadline. An accepted pairing must be reconciled first. The separate maker penalty can settle only after the publication deposit’s signed timeout. Neither the taker’s return nor the timed spend of the maker’s deposit requires spending the other output.
