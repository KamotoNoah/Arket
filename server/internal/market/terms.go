package market

import (
	"errors"
	"math/big"
	"slices"
	"strconv"

	"arket/server/internal/wire"
)

type Shares struct {
	BuyerBps   int64 `json:"buyerBps"`
	SellerBps  int64 `json:"sellerBps"`
	ArbiterBps int64 `json:"arbiterBps"`
}

type AllocationRow struct {
	Role string `json:"role"`
	Shares
}
type Allocation []AllocationRow

func Deposit(sats int64) int64 { return (sats + 19) / 20 }

// Scale the posted collateral by the accepted share of the fiat offer. If a
// partial fill would leave dust, reduce the penalty so the maker gets 330 sats.
func makerPenalty(t wire.Trade) int64 {
	posted := Bond(t, "maker_bond")
	if t.MaximumFiatMinor == nil {
		return 0
	}
	selected, e := Decimal(t.FiatMinor)
	maximum, me := Decimal(*t.MaximumFiatMinor)
	if e != nil || me != nil || maximum <= 0 || selected <= 0 || selected > maximum || maximum > 1_000_000_000 || posted < 1100 || posted > 250000 {
		return 0
	}
	if selected == maximum {
		return posted
	}
	return min(posted-330, max(int64(660), posted*selected/maximum))
}

func makerPenaltyAmounts(posted, matched int64) (taker, platform, change int64, err error) {
	change = posted - matched
	if matched < 660 || change < 0 || change > 0 && change < 330 {
		return 0, 0, 0, errors.New("choose an amount that the maker deposit can cover with spendable change")
	}
	return matched - matched/2, matched / 2, change, nil
}

func SelectAmount(t wire.Trade, value string) (wire.Trade, error) {
	d, err := ReadDetails(t)
	if err != nil || t.MinimumSats == nil || t.MaximumSats == nil || t.MaximumFiatMinor == nil {
		return t, errors.New("offer range is missing")
	}
	minimum, e := Decimal(d.MinimumFiat)
	maximum, me := Decimal(*t.MaximumFiatMinor)
	amount, ae := Decimal(value)
	rate := d.Rate
	if d.AcceptedRate != nil {
		rate = *d.AcceptedRate
	}
	if e != nil || me != nil || ae != nil || minimum < 1 || maximum > 1_000_000_000 || minimum > maximum || amount < minimum || amount > maximum || rate.Currency != t.FiatCurrency {
		return t, errors.New("amount is outside signed currency range")
	}
	sats, se := SatsForFiat(value, rate, d.PremiumBps)
	principal, pe := Decimal(sats)
	if se != nil || pe != nil || principal < MinPrincipal || principal > 5000000 {
		return t, errors.New("current rate puts this amount outside the 22,000–5,000,000-sat beta range")
	}
	t.PrincipalSats = sats
	t.FiatMinor = value
	mf, tf, _ := Fees(principal)
	t.MakerFeeSats = strconv.FormatInt(mf, 10)
	t.TakerFeeSats = strconv.FormatInt(tf, 10)
	t.MakerBondSats = strconv.FormatInt(Bond(t, "maker_bond"), 10)
	t.TakerBondSats = strconv.FormatInt(Bond(t, "taker_bond"), 10)
	_, err = SettlementAmounts(t)
	return t, err
}
func Bond(t wire.Trade, role string) int64 {
	if role == "maker_bond" {
		if t.MaximumSats == nil {
			return 0
		}
		n, _ := Decimal(*t.MaximumSats)
		return Deposit(n)
	}
	n, _ := Decimal(t.PrincipalSats)
	return Deposit(n)
}

// SettlementAmounts is ordered buyer, seller, coordinator.
func SettlementAmounts(t wire.Trade) ([3]int64, error) {
	var amounts [3]int64
	principal, err := Decimal(t.PrincipalSats)
	if err != nil {
		return amounts, err
	}
	makerFee, takerFee, err := Fees(principal)
	if err != nil {
		return amounts, err
	}
	if makerFee > Bond(t, "maker_bond") {
		return amounts, errors.New("maker deposit cannot cover the settlement fee")
	}
	buyerNet := Bond(t, "maker_bond") - makerFee
	sellerNet := Bond(t, "taker_bond") - takerFee
	if t.MakerRole == "seller" {
		buyerNet, sellerNet = sellerNet, buyerNet
	}
	amounts = [3]int64{principal + buyerNet, sellerNet, makerFee + takerFee}
	for _, amount := range amounts {
		if amount < 330 {
			return amounts, errors.New("the current rate leaves a settlement output below 330 sats")
		}
	}
	return amounts, nil
}
func splitContribution(total int64, a Shares) ([3]int64, error) {
	shares := []int64{a.BuyerBps, a.SellerBps, a.ArbiterBps}
	var result [3]int64
	if total <= 0 || a.BuyerBps < 0 || a.SellerBps < 0 || a.ArbiterBps < 0 || a.BuyerBps > 10000 || a.SellerBps > 10000 || a.ArbiterBps > 10000 || a.BuyerBps+a.SellerBps+a.ArbiterBps != 10000 {
		return result, errors.New("allocation must total 100 percent")
	}
	var sum int64
	for i, share := range shares {
		result[i] = new(big.Int).Quo(new(big.Int).Mul(big.NewInt(total), big.NewInt(share)), big.NewInt(10000)).Int64()
		sum += result[i]
	}
	order := []int{0, 1, 2}
	slices.SortStableFunc(order, func(i, j int) int {
		a := new(big.Int).Mod(new(big.Int).Mul(big.NewInt(total), big.NewInt(shares[i])), big.NewInt(10000)).Int64()
		b := new(big.Int).Mod(new(big.Int).Mul(big.NewInt(total), big.NewInt(shares[j])), big.NewInt(10000)).Int64()
		if a > b {
			return -1
		}
		if a < b {
			return 1
		}
		return 0
	})
	for i := int64(0); i < total-sum; i++ {
		result[order[i]]++
	}
	return result, nil
}

func AllocateContributions(locks []Lock, allocation Allocation) ([3]int64, error) {
	var totals [3]int64
	if len(locks) != 3 || len(allocation) != 3 {
		return totals, errors.New("include each contribution exactly once")
	}
	for _, role := range []string{"principal", "maker_bond", "taker_bond"} {
		var lock *Lock
		var row *AllocationRow
		for i := range locks {
			if locks[i].Role == role {
				if lock != nil {
					return totals, errors.New("duplicate contribution")
				}
				lock = &locks[i]
			}
		}
		for i := range allocation {
			if allocation[i].Role == role {
				if row != nil {
					return totals, errors.New("duplicate allocation row")
				}
				row = &allocation[i]
			}
		}
		if lock == nil || row == nil || lock.Value <= 0 || lock.Value > 9007199254740991 {
			return totals, errors.New("invalid locked contribution")
		}
		amounts, err := splitContribution(lock.Value, row.Shares)
		if err != nil {
			return totals, err
		}
		for i, amount := range amounts {
			if amount > 9007199254740991-totals[i] {
				return totals, errors.New("invalid locked pool")
			}
			totals[i] += amount
		}
	}
	for _, amount := range totals {
		if amount > 0 && amount < 330 {
			return totals, errors.New("combined nonzero payout below 330 sats")
		}
	}
	return totals, nil
}
