# Market prices

With an arbiter key configured, the coordinator polls public sources in the
background. A wallet requests a signed price for one currency from that cache.
Its request never starts an upstream fetch. The first request may wait for
the initial poll. Fixtures use a fixed test price and skip public polling.

The acceptance review shows the price after the offer premium and the
observation time. The signature covers the network, coordinator, currency,
reference price, timestamp and the source label `market`. Provider URLs stay on the server.

## Configuration

These are the built-in defaults. Put overrides at the top level of the JSON
file selected by `ARKET_MARKET_CONFIG_FILE`. Validate with
`-check-market-config` and restart the coordinator to apply changes.

```json
{
  "market_price_apis": "https://blockchain.info/ticker, https://api.yadio.io/exrates/BTC, https://bitpay.com/rates/BTC, https://criptoya.com/api/btc",
  "market_price_refresh_seconds": 60,
  "market_price_outlier_bps": 500
}
```

Use a comma-separated list of 1–16 distinct HTTPS endpoints. Select a subset
or use a trusted mirror that implements the same response format and path
suffix. Credentials, query parameters and fragments are rejected. The polling
client refuses redirects and ignores responses over 512 KiB. Set the interval
to 60–300 seconds.

| Endpoint suffix | Price in currency units per BTC |
| --- | --- |
| [`/ticker`](https://blockchain.info/ticker) | The last price for each currency |
| [`/exrates/BTC`](https://api.yadio.io/exrates/BTC) | The BTC table and observation time in milliseconds |
| [`/rates/BTC`](https://developer.bitpay.com/reference/c-lite-sdk-get-exchange-rates) | Each currency code and its rate |
| [`/api/btc`](https://docs.criptoya.com/argentina/operations/get-cotizacion-general.html) | The average of valid venue bid/ask midpoints for each supported fiat pair |

The last endpoint is a base path. CriptoYa requires a fiat pair, so each poll
requests its 13 documented fiat pairs, including `/api/btc/usd` and
`/api/btc/ars`. With all four defaults the coordinator makes 16 requests per
round, independently of trading activity.

## Price selection and outages

Each endpoint contributes at most one price per currency. With at least three
prices, the coordinator finds the median (the midpoint of the two central
values for an even count). It discards prices more than `market_price_outlier_bps`
away from that median and requires at least two remaining prices. The threshold
defaults to 500 basis points (5%) and can be set from 1 to 10000. For example,
99,000, 100,000, 101,000 and 180,000 yield 100,000 after the spike is removed.

The coordinator takes the equal-weight arithmetic mean of the remaining prices
and rounds only the final result to 12 decimal places. The same filter applies
to venue midpoints within a multi-venue endpoint, without a prior price as
a tiebreaker. Choose independent feeds.
Multiple mirrors of one feed give that source more influence.

- Two prices corroborate each other if their spread is within the configured
  percentage of their midpoint. When they disagree, the coordinator uses a
  price only if exactly one is within the threshold of the last fresh quote.
- A single price must be within the threshold of the last fresh quote when
  one exists. A currency with no fresh history can start from a single
  source. There is no independent outlier check in that case.
- A round with no agreement keeps the previous quote with its original timestamp.
  A group of agreeing sources can establish a new price even after a large move.

The coordinator polls at startup and then on schedule, with a four-second
deadline per round. It excludes failed requests, invalid prices and observations
that would expire before the next poll. It checks response dates and cache ages
and uses provider timestamps when supplied. The signed quote keeps the oldest
contributing observation time. Prices without a source timestamp use the time
of the response.

If every source fails for a currency, its last successful price remains
available until the observation reaches 14 minutes old. The wallet also
stops using a quote for a new take at 14 minutes. This leaves a minute for
funding and match observation before the 15-minute freshness limit. An
expired cache produces `rate_unavailable` until a poll succeeds. Accepted
trades keep their agreed prices.
