package market

import (
	"errors"
	"fmt"

	"arket/server/internal/wire"
)

// Percentages use integer basis points (100 = 1%). Omitted economics select the protocol defaults.
const (
	MinPrincipal int64 = 22_000
	maxPrincipal int64 = 1_000_000_000 // keeps bond * fiat minor units in int64
	dust         int64 = 330
)

func DefaultEconomics() wire.TradeEconomics {
	return wire.TradeEconomics{
		MinSats: MinPrincipal, MaxSats: 5_000_000,
		DepositBps: 500, MakerFeeBps: 50, TakerFeeBps: 100,
		SlashBps: 10_000, SlashPlatformBps: 5_000,
	}
}

// New drafts must sign exactly the advertised schedule. All later work,
// including a retry after restart, uses the record and never today's config.
func economics(e *wire.TradeEconomics) wire.TradeEconomics {
	if e == nil {
		return DefaultEconomics()
	}
	return *e
}

func sameEconomics(a, b *wire.TradeEconomics) bool {
	return a == b || a != nil && b != nil && *a == *b
}

func ceilBps(sats, bps int64) int64 { return (sats*bps + 9999) / 10000 }

// The smaller share has to be spendable even when rounded down.
func minimumSplit(e wire.TradeEconomics) int64 {
	share := min(e.SlashPlatformBps, 10000-e.SlashPlatformBps)
	return (dust*10000 + share - 1) / share
}

func ValidateEconomics(e wire.TradeEconomics) error {
	if e.MinSats < 3*dust || e.MaxSats < e.MinSats || e.MaxSats > maxPrincipal {
		return fmt.Errorf("require 990 <= min_sats <= max_sats <= %d", maxPrincipal)
	}
	if e.DepositBps <= 0 || e.DepositBps > 10000 || min(e.MakerFeeBps, e.TakerFeeBps) < 0 || max(e.MakerFeeBps, e.TakerFeeBps) >= e.DepositBps {
		return errors.New("maker and taker fees must be nonnegative and smaller than deposit_bps (1–10000)")
	}
	if e.SlashBps <= 0 || e.SlashBps > 10000 || e.SlashPlatformBps <= 0 || e.SlashPlatformBps >= 10000 {
		return errors.New("require slash_bps 1–10000 and slash_platform_bps 1–9999")
	}
	// At any trade amount the difference of two rounded-up amounts is
	// at least the floor of their difference. Either side can be the seller.
	if ceilBps(e.MinSats, e.MakerFeeBps)+ceilBps(e.MinSats, e.TakerFeeBps) < dust ||
		e.MinSats*(e.DepositBps-max(e.MakerFeeBps, e.TakerFeeBps))/10000 < dust {
		return errors.New("raise min_sats or adjust fees and deposit so both the platform fee and seller return cover 330 sats")
	}
	posted := ceilBps(e.MinSats, e.DepositBps)
	slash := ceilBps(posted, e.SlashBps)
	if slash < minimumSplit(e) || posted < minimumSplit(e)+dust || e.SlashBps < 10000 && posted-slash < dust {
		return errors.New("raise min_sats or adjust the deposit and penalty so both penalty shares and any change cover 330 sats")
	}
	return nil
}

func calculateFees(sats int64, e wire.TradeEconomics) (maker, taker int64, err error) {
	if sats < e.MinSats || sats > e.MaxSats {
		return 0, 0, errors.New("principal outside market limits")
	}
	return ceilBps(sats, e.MakerFeeBps), ceilBps(sats, e.TakerFeeBps), nil
}

// TradeFees computes the same schedule for settlement and inspection.
func TradeFees(t wire.Trade) (int64, int64, error) {
	sats, err := Decimal(t.PrincipalSats)
	if err != nil {
		return 0, 0, err
	}
	e := economics(t.Economics)
	if t.Economics != nil {
		if err = ValidateEconomics(e); err != nil {
			return 0, 0, err
		}
	}
	return calculateFees(sats, e)
}

// Fees quotes new drafts. Existing trades always use TradeFees.
func Fees(sats int64) (int64, int64, error) {
	return calculateFees(sats, activeEconomics)
}
