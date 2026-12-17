package marketprice

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type rateTransport func(*http.Request) (*http.Response, error)

func (f rateTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestReferenceRateValidation(t *testing.T) {
	now := time.Now().UnixMilli()
	for _, test := range []struct {
		name, body string
		status     int
		valid      bool
	}{
		{"current", fmt.Sprintf(`{"BTC":{"USD":76481.97},"base":"BTC","timestamp":%d}`, now), 200, true},
		{"missing", fmt.Sprintf(`{"BTC":{"EUR":1},"base":"BTC","timestamp":%d}`, now), 200, false},
		{"zero", fmt.Sprintf(`{"BTC":{"USD":0},"base":"BTC","timestamp":%d}`, now), 200, false},
		{"negative", fmt.Sprintf(`{"BTC":{"USD":-10},"base":"BTC","timestamp":%d}`, now), 200, false},
		{"stale", `{"BTC":{"USD":76481.97},"base":"BTC","timestamp":100}`, 200, false},
		{"future", fmt.Sprintf(`{"BTC":{"USD":76481.97},"base":"BTC","timestamp":%d}`, now+3600000), 200, false},
		{"wrong base", fmt.Sprintf(`{"BTC":{"USD":76481.97},"base":"USD","timestamp":%d}`, now), 200, false},
		{"malformed", `{"BTC":`, 200, false},
		{"oversize", fmt.Sprintf(`{"BTC":{"USD":100},"base":"BTC","timestamp":%d}`, now) + strings.Repeat(" ", 512*1024), 200, false},
		{"trailing", fmt.Sprintf(`{"BTC":{"USD":100},"base":"BTC","timestamp":%d}{}`, now), 200, false},
		{"huge exponent", fmt.Sprintf(`{"BTC":{"USD":1e999999999},"base":"BTC","timestamp":%d}`, now), 200, false},
		{"unavailable", `{}`, 503, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			client := &http.Client{Transport: rateTransport(func(r *http.Request) (*http.Response, error) {
				if r.URL.String() != "https://api.yadio.io/exrates/BTC" {
					t.Fatal("rate request exposed another URL")
				}
				return &http.Response{StatusCode: test.status, Body: io.NopCloser(strings.NewReader(test.body))}, nil
			})}
			feed := priceFeed{url: "https://api.yadio.io/exrates/BTC", format: "/exrates/BTC"}
			rate, ok := feed.fetch(t.Context(), client, time.Now().Add(-publishLifetime), DefaultOutlierBps)["USD"]
			if ok != test.valid {
				t.Fatalf("validation: %v", ok)
			}
			if ok && (rate.value.FloatString(2) != "76481.97" || rate.at.UnixMilli() != now) {
				t.Fatal("price or timestamp changed")
			}
		})
	}
}

func TestMarketPriceConfiguration(t *testing.T) {
	sources, err := ParseAPIs(DefaultAPIs)
	if err != nil || len(sources) != 4 || strings.Join(sources, ", ") != DefaultAPIs {
		t.Fatalf("unexpected defaults: %v %v", sources, err)
	}
	mirrors, err := ParseAPIs(" https://EXAMPLE.test:443/btc/ticker/ ")
	if err != nil || len(mirrors) != 1 || mirrors[0] != "https://example.test/btc/ticker" {
		t.Fatalf("HTTPS mirror: %v %v", mirrors, err)
	}
	for _, invalid := range []string{
		"", " ", "http://example.org/ticker", "https://example.org/unrecognized",
		"https://example.org/ticker,", "https://a:b@example.org/ticker",
		"https://example.org/ticker?a=b", "https://example.org/ticker#foo",
		"https://example.org/../ticker", "https://example.org/rates/BCH",
		"https://example.org/ticker, https://EXAMPLE.org:443/ticker/",
	} {
		if _, err := ParseAPIs(invalid); err == nil {
			t.Errorf("accepted invalid source list %q", invalid)
		}
	}
}

func TestCacheAverageAndFallback(t *testing.T) {
	sources, err := ParseAPIs(DefaultAPIs)
	if err != nil {
		t.Fatal(err)
	}
	feeds := priceFeeds(sources)
	now := time.Now().Unix()
	observed := time.Unix(now-120, 0)
	var calls atomic.Int64
	client := &http.Client{Transport: rateTransport(func(r *http.Request) (*http.Response, error) {
		calls.Add(1)
		body := "{}"
		switch r.URL.String() {
		case "https://blockchain.info/ticker":
			body = `{"USD":{"last":1.001E2,"15m":1},"EUR":{"last":19},"JPY":{"last":0}}`
		case "https://api.yadio.io/exrates/BTC":
			body = fmt.Sprintf(`{"BTC":{"USD":100.2,"EUR":20},"base":"BTC","timestamp":%d}`, observed.UnixMilli())
		case "https://bitpay.com/rates/BTC":
			body = `{"data":[{"code":"USD","rate":100.3},{"code":"EUR","rate":20},{"code":"JPY","rate":4200}]}`
		case "https://criptoya.com/api/btc/usd":
			body = fmt.Sprintf(`{
				"a":{"bid":98.4,"ask":100.4,"time":%d},
				"b":{"bid":100.4,"ask":102.4,"time":%d},
				"spike":{"bid":900,"ask":999,"time":%d},
				"stale":{"bid":1,"ask":2,"time":1},
				"crossed":{"bid":2,"ask":1,"time":%d},
				"empty":{"bid":0,"ask":2,"time":%d}}`, now, now, now, now, now)
		default:
			if !strings.HasPrefix(r.URL.String(), "https://criptoya.com/api/btc/") {
				t.Errorf("unexpected URL %s", r.URL)
			}
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	cache := &Cache{ready: make(chan struct{}), quotes: map[string]wire.ExchangeRate{}}
	cache.refresh(t.Context(), client, feeds, Settings{Interval: time.Minute, OutlierBps: DefaultOutlierBps})
	close(cache.ready)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}

	prices := map[string]string{"USD": "100.25", "EUR": "19.666666666667", "JPY": "4200"}
	for currency, expected := range prices {
		rate, available := cache.Quote(t.Context(), currency)
		if !available {
			t.Fatalf("no quote for %s", currency)
		}
		rate, failure := authority.SignRate(t.Context(), rate)
		if failure != nil || rate.Source != "market" || rate.Currency != currency || rate.Rate != expected || market.VerifyRate(rate, authority.PublicKey, true) != nil {
			t.Errorf("wrong %s quote: %+v, %+v", currency, rate, failure)
		}
		if currency == "USD" && rate.AsOf != observed.UTC().Format(time.RFC3339Nano) {
			t.Errorf("oldest observation lost: %v", rate)
		}
	}
	if calls.Load() != 16 {
		t.Errorf("expected fixed polling independent of wallet requests, got %d requests", calls.Load())
	}
	// Only the currently available providers contribute to the next price.
	client.Transport = rateTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host == "blockchain.info" {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"USD":{"last":101.45}}`))}, nil
		}
		return nil, context.DeadlineExceeded
	})
	cache.refresh(t.Context(), client, feeds, Settings{Interval: time.Minute, OutlierBps: DefaultOutlierBps})
	if q, ok := cache.Quote(t.Context(), "USD"); !ok || q.Rate != "101.45" {
		t.Errorf("partial outage: %+v", q)
	}
	// No source returned EUR, so reuse its unexpired price without restamping it.
	q, ok := cache.Quote(t.Context(), "EUR")
	if !ok || q.Rate != prices["EUR"] || q.AsOf != observed.UTC().Format(time.RFC3339Nano) {
		t.Fatalf("missing fallback: %+v", q)
	}
	q.AsOf = time.Now().Add(-publishLifetime).UTC().Format(time.RFC3339Nano)
	cache.quotes["EUR"] = q
	for _, code := range []string{"EUR", "GBP"} {
		if _, ok := cache.Quote(t.Context(), code); ok {
			t.Errorf("expected unavailable for expired or missing rate %s", code)
		}
	}
}

func TestCacheRejectStaleHTTPAndInvalidPairs(t *testing.T) {
	for _, tc := range []struct{ format, body, age string }{
		{"/ticker", `{"USD":{"last":10}}`, "3600"},
		{"/ticker", `{"USD":{"last":-10}}`, ""},
		{"/rates/BTC", `{"data":[{"code":"USD","rate":10},{"code":"USD","rate":20}]}`, ""},
		{"/rates/BTC", `{"data":[{"code":"BTC","rate":2},{"code":"USD","rate":20}]}`, ""},
		{"/api/btc", `{"a":{"bid":10,"ask":20,"time":1}}`, ""},
	} {
		feed := priceFeed{"https://example.test" + tc.format, tc.format, "USD"}
		client := &http.Client{Transport: rateTransport(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Header: http.Header{"Age": {tc.age}}, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
		})}
		if len(feed.fetch(t.Context(), client, time.Now().Add(-publishLifetime), DefaultOutlierBps)) != 0 {
			t.Errorf("accepted invalid price: %+v", tc)
		}
	}
}

func TestCacheStartupAndCancellation(t *testing.T) {
	cache := &Cache{ready: make(chan struct{})}
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	if _, ok := cache.Quote(canceled, "USD"); ok {
		t.Fatal("canceled read succeeded")
	}
	empty := Start(t.Context(), Settings{Interval: time.Minute, OutlierBps: DefaultOutlierBps})
	ctx, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()
	if _, ok := empty.Quote(ctx, "USD"); ok || ctx.Err() != nil {
		t.Fatal("startup with all providers unavailable blocked the reader")
	}
}
