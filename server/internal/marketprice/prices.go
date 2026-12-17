// Package marketprice aggregates public BTC prices on a fixed schedule.
// Wallet requests never reach a price provider.
package marketprice

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Leave the wallet a minute to fund and submit a match before the signed quote
// expires. Serving a cached price never extends its original observation time.
const publishLifetime = market.RateQuoteLifetime - time.Minute

type observation struct {
	value *big.Rat
	at    time.Time
}

type priceMean struct {
	total  big.Rat
	count  int64
	oldest time.Time
}

func (m *priceMean) add(value *big.Rat, at time.Time) {
	m.total.Add(&m.total, value)
	m.count++
	if m.oldest.IsZero() || at.Before(m.oldest) {
		m.oldest = at
	}
}

func (m *priceMean) average() observation {
	return observation{new(big.Rat).Quo(&m.total, big.NewRat(m.count, 1)), m.oldest}
}

type Settings struct {
	Sources    []string
	Interval   time.Duration
	OutlierBps int64
}

// Cache has a single background writer. Neither the timing nor the
// currency of a trader's requests is observable by the price providers.
type Cache struct {
	ready  chan struct{}
	mu     sync.RWMutex
	quotes map[string]wire.ExchangeRate
}

// Start takes validated coordinator settings. Each round fetches
// public, fixed URLs in parallel, independent of any wallet or trade session.
func Start(ctx context.Context, settings Settings) *Cache {
	prices := &Cache{ready: make(chan struct{}), quotes: make(map[string]wire.ExchangeRate)}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	feeds := priceFeeds(settings.Sources)
	go func() {
		ticker := time.NewTicker(settings.Interval)
		defer ticker.Stop()
		prices.refresh(ctx, client, feeds, settings)
		close(prices.ready)
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				prices.refresh(ctx, client, feeds, settings)
			}
		}
	}()
	return prices
}

func (p *Cache) refresh(ctx context.Context, client *http.Client, feeds []priceFeed, settings Settings) {
	ctx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	// Discard old inputs that would expire before the next scheduled poll.
	cutoff := time.Now().Add(settings.Interval - publishLifetime)
	rows := make([]map[string]observation, len(feeds))
	var wg sync.WaitGroup
	for i, feed := range feeds {
		wg.Go(func() { rows[i] = feed.fetch(ctx, client, cutoff, settings.OutlierBps) })
	}
	wg.Wait()
	samples := make(map[string][]observation)
	for _, row := range rows {
		for code, rate := range row {
			samples[code] = append(samples[code], rate)
		}
	}
	// No agreement leaves the previous quote untouched, including its age.
	p.mu.Lock()
	defer p.mu.Unlock()
	for code, values := range samples {
		var prior *big.Rat
		if previous, ok := p.quotes[code]; len(values) < 3 && ok && fresh(previous) {
			prior, _ = new(big.Rat).SetString(previous.Rate)
		}
		rate, ok := filteredMean(values, settings.OutlierBps, prior)
		if !ok {
			continue
		}
		decimal := strings.TrimRight(strings.TrimRight(rate.value.FloatString(12), "0"), ".")
		q := wire.ExchangeRate{Currency: code, Rate: decimal, AsOf: rate.at.UTC().Format(time.RFC3339Nano), Source: wire.MarketRateSource}
		// Apply the same wire precision and integer bounds as VerifyRate.
		if _, err := market.SatsForFiat("1", q, 0); err == nil {
			p.quotes[code] = q
		}
	}
}

// Quote returns an unsigned reference price for the coordinator to sign.
func (p *Cache) Quote(ctx context.Context, currency string) (wire.ExchangeRate, bool) {
	if p == nil {
		return wire.ExchangeRate{}, false
	}
	select {
	case <-ctx.Done():
		return wire.ExchangeRate{}, false
	case <-p.ready: // Only the first poll can delay a reader.
	}
	p.mu.RLock()
	q, ok := p.quotes[currency]
	p.mu.RUnlock()
	return q, ok && fresh(q)
}

func fresh(q wire.ExchangeRate) bool {
	at, err := time.Parse(time.RFC3339Nano, q.AsOf)
	return err == nil && time.Since(at) < publishLifetime && !at.After(time.Now().Add(2*time.Minute))
}
