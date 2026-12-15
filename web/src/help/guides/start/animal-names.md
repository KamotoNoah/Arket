# A new face for every trade

You buy Bitcoin from Sofa Owl, who knows you as Herb Rabbit. The next time you trade you might be Heath Otter. Each trade gets its own name, portrait and signing key. Your standing goes with you.

## When can I change my persona?

Switch between **Your turn**, **Waiting** and **Closed** above. Your animal changes expression and keeps the same fingerprint. Arket generates that pattern from the persona.

Try **Change persona** in the example above. The name and portrait change each time, while the trader keeps the same standing.

In Market, you get the same choice when you create an offer or review one you’re about to take. Once you confirm, that persona stays with the trade. You’ll recognize it later in **Activity → Trade history**.

Two traders can end up with similar names and portraits. If you have several trades open, check the **Trade ID** before sending payment details.

## What can my partner learn?

Owl sees the name Herb Rabbit and your standing in that trade. Owl doesn’t get a list of your other trades or the names you used for them.

How you pay matters, too. A bank transfer may show your real name on Owl’s statement. Keep account details out of public offers and share them in [encrypted trade chat](../how/nostr.md). Either of you can share that conversation with the arbitrator in a dispute.

## How does standing work?

Your wallet keeps a count of completed trades. Your partner sees a **tier** based on that count.

| Completed trades | Standing |
| --- | --- |
| 0 to 2 | New |
| 3 to 9 | Established |
| 10 or more | Veteran |

Say the purchase from Owl is your third completed trade. Once your wallet collects the updated pass, you’ll trade as **Established**. A mutual cancellation leaves your count alone. Forfeiting a deposit resets it to zero.

Your standing doesn’t change your [deposit or trading fee](../market/deposits-fees.md).

## Can Arket connect my trades?

Your wallet proves your count with a signed pass. Arket knows which count it’s signing, up to ten, but your wallet hides the pass’s serial number. This is called a **blind signature**. When you use the pass later, Arket can verify the count without the serial number giving away which trade earned it.

Overlapping trades share a pass. Arket can link them, and your wallet collects the updated pass once they’ve all closed.
