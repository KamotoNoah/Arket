package marketprice

import (
	"arket/server/internal/market"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// DefaultAPIs is a server-only list of BTC prices. An operator may
// use a subset or an HTTPS mirror serving the same path and response format.
const DefaultAPIs = "https://blockchain.info/ticker, https://api.yadio.io/exrates/BTC, https://bitpay.com/rates/BTC, https://criptoya.com/api/btc"

func priceFormat(endpoint string) string {
	for _, suffix := range []string{"/ticker", "/exrates/BTC", "/rates/BTC", "/api/btc"} {
		if strings.HasSuffix(endpoint, suffix) {
			return suffix
		}
	}
	return ""
}

// ParseAPIs validates configured sources and normalizes their addresses.
func ParseAPIs(value string) ([]string, error) {
	var sources []string
	for _, raw := range strings.Split(value, ",") {
		u, err := url.Parse(strings.TrimSpace(raw))
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || strings.HasSuffix(u.Host, ":") || u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.ForceQuery || u.RawPath != "" {
			return nil, errors.New("market_price_apis must contain HTTPS price endpoints without credentials, queries or fragments")
		}
		if port := u.Port(); port != "" {
			n, err := strconv.ParseUint(port, 10, 16)
			if err != nil || n == 0 {
				return nil, errors.New("invalid market price endpoint port")
			}
		}
		u.Host = strings.TrimSuffix(strings.ToLower(u.Host), ":443")
		u.Path = strings.TrimSuffix(u.Path, "/")
		if path.Clean(u.Path) != u.Path || priceFormat(u.Path) == "" {
			return nil, errors.New("market_price_apis paths must end in /ticker, /exrates/BTC, /rates/BTC or /api/btc")
		}
		if len(sources) >= 16 || slices.Contains(sources, u.String()) {
			return nil, errors.New("market_price_apis must contain at most 16 distinct endpoints")
		}
		sources = append(sources, u.String())
	}
	return sources, nil
}

type priceFeed struct {
	url, format, currency string
}

func priceFeeds(sources []string) []priceFeed {
	var feeds []priceFeed
	for _, source := range sources {
		format := priceFormat(source)
		if format == "/api/btc" {
			// CriptoYa requires a fiat pair. Poll its documented fiat list
			// on a fixed schedule, whether or not any trader wants that pair.
			for _, code := range strings.Fields("ARS BRL CLP COP MXN PEN VES BOB UYU DOP PYG USD EUR") {
				feeds = append(feeds, priceFeed{source + "/" + strings.ToLower(code), format, code})
			}
		} else {
			feeds = append(feeds, priceFeed{source, format, ""})
		}
	}
	return feeds
}

// Bound the mantissa and exponent before allocating a rational. Preserve exact
// decimal values (including scientific notation) until the final wire rounding.
var providerNumber = regexp.MustCompile(`^[0-9]{1,18}(\.[0-9]{1,18})?([eE][+-]?[0-9]{1,2})?$`)

func providerPrice(n json.Number) *big.Rat {
	if !providerNumber.MatchString(n.String()) {
		return nil
	}
	r, ok := new(big.Rat).SetString(n.String())
	if !ok || r.Cmp(big.NewRat(1, 1_000_000_000_000)) < 0 || r.Cmp(big.NewRat(1_000_000_000_000_000_000, 1)) >= 0 {
		return nil
	}
	return r
}

func (feed priceFeed) fetch(ctx context.Context, client *http.Client, cutoff time.Time, outlierBps int64) map[string]observation {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, feed.url, nil)
	if err != nil {
		return nil
	}
	if feed.format == "/rates/BTC" {
		req.Header.Set("X-Accept-Version", "2.0.0")
	}
	res, err := client.Do(req)
	if err != nil {
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil
	}
	const limit = 512 * 1024
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(body) > limit {
		return nil
	}
	// Some providers only timestamp the HTTP response. Respect the age of
	// cached responses and never assign a fresh timestamp to old body data.
	now := time.Now()
	at := now
	if date := res.Header.Get("Date"); date != "" {
		at, err = http.ParseTime(date)
		if err != nil || at.After(now.Add(2*time.Minute)) {
			return nil
		}
	}
	if age := res.Header.Get("Age"); age != "" {
		seconds, err := strconv.ParseUint(age, 10, 32)
		if err != nil {
			return nil
		}
		if cached := now.Add(-time.Duration(seconds) * time.Second); cached.Before(at) {
			at = cached
		}
	}
	if at.Before(cutoff) {
		return nil
	}
	return feed.decode(body, at, cutoff, now.Add(2*time.Minute), outlierBps)
}

func (feed priceFeed) decode(body []byte, at, cutoff, latest time.Time, outlierBps int64) map[string]observation {
	out := make(map[string]observation)
	add := func(code string, number json.Number) {
		if _, ok := market.CurrencyDecimals(code); !ok {
			return
		}
		if value := providerPrice(number); value != nil {
			out[code] = observation{value, at}
		}
	}
	switch feed.format {
	case "/ticker":
		var ticker map[string]struct{ Last json.Number }
		if json.Unmarshal(body, &ticker) != nil {
			return nil
		}
		for code, row := range ticker {
			add(code, row.Last)
		}
	case "/exrates/BTC":
		var data struct {
			Base      string
			Timestamp int64
			BTC       map[string]json.Number
		}
		if json.Unmarshal(body, &data) != nil || data.Base != "BTC" {
			return nil
		}
		at = time.UnixMilli(data.Timestamp)
		if at.Before(cutoff) || at.After(latest) {
			return nil
		}
		for code, n := range data.BTC {
			add(code, n)
		}
	case "/rates/BTC":
		var data struct {
			Data []struct {
				Code string
				Rate json.Number
			}
		}
		if json.Unmarshal(body, &data) != nil {
			return nil
		}
		for _, row := range data.Data {
			if _, duplicate := out[row.Code]; duplicate {
				return nil
			}
			add(row.Code, row.Rate)
		}
	case "/api/btc":
		var venues map[string]struct {
			Bid, Ask json.Number
			Time     int64
		}
		if json.Unmarshal(body, &venues) != nil {
			return nil
		}
		// Average the venues' bid/ask midpoints first so this provider
		// contributes exactly one price per currency, like every other source.
		var prices []observation
		for _, v := range venues {
			when := time.Unix(v.Time, 0)
			bid, ask := providerPrice(v.Bid), providerPrice(v.Ask)
			if when.Before(cutoff) || when.After(latest) || bid == nil || ask == nil || bid.Cmp(ask) > 0 {
				continue
			}
			prices = append(prices, observation{midpoint(bid, ask), when})
		}
		if rate, ok := filteredMean(prices, outlierBps, nil); ok {
			out[feed.currency] = rate
		}
	}
	// A supplied BTC/BTC entry is an extra check on the base currency.
	if base, ok := out["BTC"]; ok && base.value.Cmp(big.NewRat(1, 1)) != 0 {
		return nil
	}
	return out
}
