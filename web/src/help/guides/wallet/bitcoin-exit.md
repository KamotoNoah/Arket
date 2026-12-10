# Recover Bitcoin if the Ark provider is offline

If you have saved recovery files, your wallet can use them to move eligible Ark funds to a Bitcoin address you control. This is called a unilateral exit.

## When to use an exit

For an ordinary withdrawal while the provider is available, use [Send Bitcoin](send.md). If the provider stays offline, you can use your saved exit files and pay Bitcoin network fees yourself.

## Review your recovery files

Open **Settings → Advanced tools → Open Unilateral Exit to Onchain**. Choose **Review Bitcoin recovery files** to see which funds have a saved exit. For ordinary wallet funds, choose the saved output you want to recover and review the destination and network fees. You may need to add on-chain bitcoin to the fee address shown.

Several Bitcoin transactions may need to confirm. There’s also a waiting period that starts when the transaction creating your output confirms. The recovery screen gives the expected delay for your network. Keep the wallet open while it’s sending transactions, and return to the same recovery to check its progress.

## Where does the Bitcoin go?

For an ordinary exit, **Your Bitcoin destination** shows the address controlled by your recovery phrase. After confirmation, **How to spend the recovered Bitcoin** gives the Bitcoin network, Taproot account and address to check in a compatible wallet.

Trade escrow has different rules. Moving escrow to Bitcoin keeps the trade funds locked under the same contract. You can recover your own payout after an approved release, return or dispute settlement.
