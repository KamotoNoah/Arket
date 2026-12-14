package market

import (
	"errors"
	"fmt"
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

// A range offer puts up collateral for its maximum. On a partial fill,
// scale the matched part first and leave spendable change for the maker.
func makerPenalty(t wire.Trade) int64 {
	posted := Bond(t, "maker_bond")
	if t.MaximumFiatMinor == nil || posted <= 0 {
		return 0
	}
	selected, err := Decimal(t.FiatMinor)
	maximum, me := Decimal(*t.MaximumFiatMinor)
	if err != nil || me != nil || selected <= 0 || selected > maximum || maximum > 1_000_000_000 {
		return 0
	}
	e := economics(t.Economics)
	if selected == maximum {
		return ceilBps(posted, e.SlashBps)
	}
	return min(posted-dust, max(minimumSplit(e), ceilBps(posted*selected/maximum, e.SlashBps)))
}

func makerPenaltyAmounts(t wire.Trade) (taker, platform, change int64, err error) {
	matched := makerPenalty(t)
	change = Bond(t, "maker_bond") - matched
	platform = matched * economics(t.Economics).SlashPlatformBps / 10000
	taker = matched - platform
	if min(taker, platform) < dust || change < 0 || change > 0 && change < dust {
		return 0, 0, 0, errors.New("choose an amount that the maker deposit can cover with spendable change")
	}
	return taker, platform, change, nil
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
	policy := economics(t.Economics)
	if se != nil || pe != nil || principal < policy.MinSats || principal > policy.MaxSats {
		return t, fmt.Errorf("current rate puts this amount outside the %d–%d sat range", policy.MinSats, policy.MaxSats)
	}
	t.PrincipalSats = sats
	t.FiatMinor = value
	mf, tf, err := TradeFees(t)
	if err != nil {
		return t, err
	}
	t.MakerFeeSats = strconv.FormatInt(mf, 10)
	t.TakerFeeSats = strconv.FormatInt(tf, 10)
	t.MakerBondSats = strconv.FormatInt(Bond(t, "maker_bond"), 10)
	t.TakerBondSats = strconv.FormatInt(Bond(t, "taker_bond"), 10)
	_, err = SettlementAmounts(t)
	return t, err
}
func Bond(t wire.Trade, role string) int64 {
	value := t.PrincipalSats
	if role == "maker_bond" {
		if t.MaximumSats == nil {
			return 0
		}
		value = *t.MaximumSats
	} else if role != "taker_bond" {
		return 0
	}
	n, err := Decimal(value)
	e := economics(t.Economics)
	if err != nil || n > e.MaxSats || t.Economics != nil && ValidateEconomics(e) != nil {
		return 0
	}
	return ceilBps(n, e.DepositBps)
}

// Each trader funds one output. The seller includes the sale amount when
// taking an offer, or when pairing their publication bond after a match.
func LockValue(t wire.Trade, d TradeDetails, role string) int64 {
	bond := Bond(t, role)
	owner := LockOwner(t, role)
	if bond <= 0 || owner == "" {
		return 0
	}
	if owner == "buyer" || role == "maker_bond" && !d.MakerBondPaired {
		return bond
	}
	principal, err := Decimal(t.PrincipalSats)
	if err != nil || principal <= 0 || principal > economics(t.Economics).MaxSats {
		return 0
	}
	return bond + principal
}

// SettlementAmounts is ordered buyer, seller, coordinator.
func SettlementAmounts(t wire.Trade) ([3]int64, error) {
	var amounts [3]int64
	principal, err := Decimal(t.PrincipalSats)
	if err != nil {
		return amounts, err
	}
	makerFee, takerFee, err := TradeFees(t)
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

// Rulings allocate the three signed economic amounts independently, including
// rounding each row separately before combining the sums by recipient.
func AllocateContributions(t wire.Trade, allocation Allocation) ([3]int64, error) {
	var totals [3]int64
	principal, err := Decimal(t.PrincipalSats)
	if err != nil || principal <= 0 || principal > economics(t.Economics).MaxSats || len(allocation) != 3 {
		return totals, errors.New("include each contribution exactly once")
	}
	amounts := map[string]int64{"principal": principal, "maker_bond": Bond(t, "maker_bond"), "taker_bond": Bond(t, "taker_bond")}
	for _, row := range allocation {
		value := amounts[row.Role]
		if value <= 0 {
			return totals, errors.New("invalid or repeated contribution")
		}
		delete(amounts, row.Role)
		shares, err := splitContribution(value, row.Shares)
		if err != nil {
			return totals, err
		}
		for i, amount := range shares {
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
