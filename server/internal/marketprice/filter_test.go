package marketprice

import (
	"fmt"
	"io"
	"math/big"
	"net/http"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
)

func TestOutlierFilter(t *testing.T) {
	for _, tc := range []struct {
		name, quotes, prior string
		bps                 int64
		want                string
	}{
		{"high spike", "99000 100000 180000 101000", "", 500, "100000"},
		{"low spike", "10 97 99 100", "", 500, "296/3"},
		{"one bad feed among three", "900 99 101", "", 500, "100"},
		{"keep exact boundaries", "105 95 100", "", 500, "100"},
		{"exclude above boundary", "100 105.000000000001 100", "", 500, "100"},
		{"configured band", "100 100 102", "", 100, "100"},
		{"small differences still averaged", "100 100 102", "", 500, "302/3"},
		{"two extremes", "1 100 102 9000", "", 500, "101"},
		{"no agreement", "10 100 1000", "", 500, ""},
		{"two independent feeds moved together", "120 121", "100", 500, "241/2"},
		{"conflicting pair at startup", "100 400", "", 500, ""},
		{"conflicting pair matches history", "400 102", "100", 500, "102"},
		{"conflicting pair both far away", "10 900", "100", 500, ""},
		{"conflicting pair ambiguous", "96 104", "100", 500, ""},
		{"single spike", "160", "100", 500, ""},
		{"single small change", "101", "100", 500, "101"},
		{"single source startup", "125.5", "", 500, "251/2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var samples []observation
			for _, price := range strings.Fields(tc.quotes) {
				value, _ := new(big.Rat).SetString(price)
				samples = append(samples, observation{value, time.Now()})
			}
			prior, _ := new(big.Rat).SetString(tc.prior)
			result, ok := filteredMean(samples, tc.bps, prior)
			if ok != (tc.want != "") || ok && result.value.RatString() != tc.want {
				t.Fatalf("got %v (available=%v), want %s", result.value, ok, tc.want)
			}
		})
	}
}

func TestOutlierCannotContaminateCurrencyOrRestampCache(t *testing.T) {
	cache := &Cache{ready: make(chan struct{}), quotes: map[string]market.RateQuote{}}
	close(cache.ready)
	now := time.Now().UTC().Truncate(time.Second)
	settings := Settings{Interval: time.Minute, OutlierBps: 500}
	feeds := priceFeeds([]string{"https://a.test/ticker", "https://b.test/ticker", "https://c.test/ticker"})
	client := &http.Client{Transport: rateTransport(func(r *http.Request) (*http.Response, error) {
		usd, eur, at := 99, 1000, now
		switch r.URL.Host {
		case "b.test":
			usd, eur, at = 101, 1010, now.Add(-time.Minute)
		case "c.test":
			usd, eur, at = 800, 1020, now.Add(-3*time.Minute)
		}
		body := fmt.Sprintf(`{"USD":{"last":%d},"EUR":{"last":%d}}`, usd, eur)
		return &http.Response{StatusCode: 200, Header: http.Header{"Date": {at.Format(http.TimeFormat)}}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	cache.refresh(t.Context(), client, feeds, settings)
	usd, ok := cache.Quote(t.Context(), "USD")
	if !ok || usd.Rate != "100" || usd.AsOf != now.Add(-time.Minute).Format(time.RFC3339Nano) {
		t.Fatal("rejected input altered rate or age", usd)
	}
	if eur, ok := cache.Quote(t.Context(), "EUR"); !ok || eur.Rate != "1010" || eur.AsOf != now.Add(-3*time.Minute).Format(time.RFC3339Nano) {
		t.Fatal("discarded valid EUR observation", eur)
	}
	cache.refresh(t.Context(), client, feeds[2:], settings)
	if got, ok := cache.Quote(t.Context(), "USD"); !ok || got != usd {
		t.Fatal("single-source spike replaced or extended prior price", got)
	}
}
