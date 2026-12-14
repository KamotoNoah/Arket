package marketprice

import (
	"math/big"
	"slices"
)

// Prices outside a 5% band are excluded before computing the arithmetic
// mean. The threshold is operator-configurable in integer basis points.
const DefaultOutlierBps int64 = 500

func midpoint(a, b *big.Rat) *big.Rat {
	return new(big.Rat).Quo(new(big.Rat).Add(a, b), big.NewRat(2, 1))
}

func spreadWithin(a, b, center *big.Rat, bps int64) bool {
	delta := new(big.Rat).Sub(a, b)
	return delta.Abs(delta).Cmp(new(big.Rat).Mul(center, big.NewRat(bps, 10000))) <= 0
}

func withinBand(value, center *big.Rat, bps int64) bool {
	return spreadWithin(value, center, center, bps)
}

// filteredMean consumes the current round's observations for ONE currency.
// The prior price may break a tie but is never an extra vote. A rejected
// observation cannot age the result. Keep all comparisons exact until signing.
func filteredMean(samples []observation, bps int64, prior *big.Rat) (observation, bool) {
	n := len(samples)
	switch n {
	case 0:
		return observation{}, false
	case 1:
		return samples[0], prior == nil || withinBand(samples[0].value, prior, bps)
	case 2:
		a, b := samples[0], samples[1]
		center := midpoint(a.value, b.value)
		// Two independent feeds can corroborate a real market move. If
		// their spread exceeds the band, only a fresh reference can choose.
		if !spreadWithin(a.value, b.value, center, bps) {
			if prior == nil {
				return observation{}, false
			}
			left, right := withinBand(a.value, prior, bps), withinBand(b.value, prior, bps)
			if left == right {
				return observation{}, false
			}
			if left {
				return a, true
			}
			return b, true
		}
		at := a.at
		if b.at.Before(at) {
			at = b.at
		}
		return observation{center, at}, true
	}
	slices.SortFunc(samples, func(a, b observation) int { return a.value.Cmp(b.value) })
	center := samples[n/2].value
	if n%2 == 0 {
		center = midpoint(samples[n/2-1].value, center)
	}
	var mean priceMean
	for _, sample := range samples {
		if withinBand(sample.value, center, bps) {
			mean.add(sample.value, sample.at)
		}
	}
	// A lone middle value among mutually inconsistent feeds has no support.
	if mean.count < 2 {
		return observation{}, false
	}
	return mean.average(), true
}
