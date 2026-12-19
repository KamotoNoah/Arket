package httpapi

import (
	"arket/server/internal/bitcoin"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/json"
	"errors"
	btcwire "github.com/btcsuite/btcd/wire"
	"github.com/jackc/pgx/v5"
	"log/slog"
	"time"
)

type bitcoinBroadcaster interface {
	FeeRate(context.Context) (float64, error)
	Outspends(context.Context, string) ([]bitcoin.Outspend, error)
	Status(context.Context, string) (bitcoin.TransactionObservation, error)
	Mature(context.Context, uint32, int64) (bool, error)
	Submit(context.Context, []string) error
}

// A bounded lease covers a single dispatch. A restarted coordinator first
// checks Bitcoin, including after an ambiguous provider response.
func (a *API) MonitorBitcoinHandoffs(ctx context.Context, pollInterval, recheckInterval time.Duration) {
	b, ok := a.Bitcoin.(bitcoinBroadcaster)
	if !ok || !a.BitcoinDisputesAcceptance {
		return
	}
	for ctx.Err() == nil {
		var id string
		var data []byte
		err := a.Store.Pool.QueryRow(ctx, `UPDATE arket_v1.bitcoin_handoffs SET due_at=now()+interval '90 seconds' WHERE trade_id=(SELECT trade_id FROM arket_v1.bitcoin_handoffs WHERE due_at<=now() ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING trade_id,package`).Scan(&id, &data)
		if err == nil {
			var h market.BitcoinHandoff
			if err = json.Unmarshal(data, &h); err == nil {
				attempt, cancel := context.WithTimeout(ctx, 80*time.Second)
				err = a.advanceHandoff(attempt, id, h, b)
				cancel()
			}
			if err == nil {
				_, err = a.Store.Pool.Exec(ctx, "UPDATE arket_v1.bitcoin_handoffs SET due_at=now()+$2::bigint*interval '1 millisecond' WHERE trade_id=$1", id, recheckInterval.Milliseconds())
			}
			if err != nil && ctx.Err() == nil {
				slog.Warn("Bitcoin handoff waiting", "trade", id, "error", err)
			}
			continue
		}
		if !errors.Is(err, pgx.ErrNoRows) && ctx.Err() == nil {
			slog.Warn("Bitcoin handoff queue unavailable", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(pollInterval):
		}
	}
}
func (a *API) advanceHandoff(ctx context.Context, id string, h market.BitcoinHandoff, b bitcoinBroadcaster) error {
	t, e := a.Store.PublicTrade(ctx, id)
	if e != nil {
		return e
	}
	d, e := market.ReadDetails(t)
	if e != nil {
		return e
	}
	if d.Bitcoin == nil || d.Bitcoin.Operation != h.Operation || d.Bitcoin.Handoff == "" || len(h.Groups) == 0 {
		return errors.New("handoff scope differs")
	}
	if t.State == "resolved" && len(d.Bitcoin.Observed) == 2 {
		_, e = a.Store.Pool.Exec(ctx, "DELETE FROM arket_v1.bitcoin_handoffs WHERE trade_id=$1", id)
		return e
	}
	if t.State != "adjudicating" {
		return errors.New("handoff trade state differs")
	}
	progress := func(stage, txid string, index int) error {
		state := market.BitcoinProgress{Stage: stage, Txid: txid, Step: index + 1, Total: len(h.Groups)}
		if previous := d.Bitcoin.Progress; previous != nil && *previous == state {
			return nil
		}
		d.Bitcoin.Progress = &state
		market.PutDetails(&t, d)
		r, err := a.Store.ApplyTrade(ctx, wire.TradeCommand{Actor: d.Arbiter, Action: "admin", CommandId: "bitcoin-progress:" + randomToken(), TradeId: id, ExpectedRevision: t.Revision, Network: market.Network, Coordinator: market.Coordinator}, t, nil, time.Time{}, nil)
		if err == nil && r.Status != 200 {
			return errors.New("handoff progress changed")
		}
		return err
	}
	// Resume at the last observed group. Rewind if Bitcoin no longer knows a
	// prerequisite (for example, after a reorganization).
	start := 0
	if previous := d.Bitcoin.Progress; previous != nil && previous.Step > 0 && previous.Step <= len(h.Groups) {
		start = previous.Step - 1
	}
	rewind := func(err error) error {
		if start > 0 && errors.Is(err, bitcoin.ErrAbsent) {
			return progress("checking", "", 0)
		}
		return err
	}
	for i := start; i < len(h.Groups); i++ {
		// Persist our scan position while the lease still has time for the
		// database write, even when many groups confirmed during downtime.
		if deadline, ok := ctx.Deadline(); ok && i > start && time.Until(deadline) < 25*time.Second {
			return progress("checking", "", i)
		}
		g := h.Groups[i]
		group := []string{g.Parent}
		if g.Child != "" {
			group = append(group, g.Child)
		}
		var missing []string
		var waiting string
		parsed := make(map[string]*btcwire.MsgTx, len(group))
		for _, encoded := range group {
			tx, e := bitcoin.DecodeTransaction(encoded)
			if e != nil {
				return e
			}
			parsed[encoded] = tx
			txid := tx.TxHash().String()
			s, e := b.Status(ctx, txid)
			if errors.Is(e, bitcoin.ErrAbsent) {
				missing = append(missing, encoded)
				continue
			}
			if e != nil {
				return e
			}
			if !s.Confirmed {
				waiting = txid
			}
		}
		if len(missing) == 0 {
			if waiting != "" {
				return progress("confirming", waiting, i)
			}
			continue
		}
		if i == len(h.Groups)-1 {
			// These paired outputs often share a transaction or confirmation
			// block. Recheck from scratch on the next handoff attempt.
			var checked bitcoin.TransactionObservation
			var checkedID string
			for _, l := range d.Locks {
				if checkedID != "" && l.Txid == checkedID {
					continue
				}
				s, e := b.Status(ctx, l.Txid)
				if e != nil {
					return rewind(e)
				}
				if !s.Confirmed {
					return progress("confirming", l.Txid, i)
				}
				if checked.Height != 0 && checked.Height == s.Height && checked.BlockHash == s.BlockHash {
					continue
				}
				ready, e := b.Mature(ctx, s.Height, d.Delay)
				if e != nil {
					return e
				}
				if !ready {
					return progress("delay", l.Txid, i)
				}
				checked, checkedID = s, l.Txid
			}
		}
		// If the parent is in the mempool, submit the exact package again so
		// the fee child can attach even on a TRUC-only relay.
		if waiting != "" {
			missing = group
		}
		rate, e := b.FeeRate(ctx)
		if e != nil {
			return e
		}
		if rate > d.Bitcoin.FeeRate {
			return progress("fee", "", i)
		}
		spends := make(map[string][]bitcoin.Outspend)
		parentHash := parsed[g.Parent].TxHash()
		for _, encoded := range missing {
			tx := parsed[encoded]
			txid := tx.TxHash().String()
			for _, input := range tx.TxIn {
				point := input.PreviousOutPoint
				id := point.Hash.String()
				if point.Hash == parentHash && len(missing) == 2 {
					continue
				}
				list, ok := spends[id]
				if !ok {
					list, e = b.Outspends(ctx, id)
					if e != nil {
						return rewind(e)
					}
					spends[id] = list
				}
				if uint64(point.Index) >= uint64(len(list)) || list[point.Index].Spent == nil {
					return errors.New("Bitcoin spend status is unavailable")
				}
				spend := list[point.Index]
				if *spend.Spent && spend.Txid != txid {
					if !market.ValidKey(spend.Txid) {
						return progress("unknown_spender", id, i)
					}
					return progress("conflict", spend.Txid, i)
				}
			}
		}
		if e := b.Submit(ctx, missing); e != nil {
			return e
		}
		return progress("confirming", parsed[missing[0]].TxHash().String(), i)
	}
	obs, e := a.observeBitcoinSettlement(ctx, t, d, h.Groups[len(h.Groups)-1].Parent)
	if e != nil {
		return e
	}
	d.Bitcoin.Observed = obs
	t.State = "resolved"
	market.PutDetails(&t, d)
	c := wire.TradeCommand{Actor: d.Arbiter, Action: "complete", CommandId: "bitcoin-observed:" + h.Operation, TradeId: id, ExpectedRevision: t.Revision, Network: market.Network, Coordinator: market.Coordinator}
	r, e := a.Store.ApplyTrade(ctx, c, t, nil, time.Time{}, nil)
	if e != nil {
		return e
	}
	if r.Status != 200 {
		return errors.New("Bitcoin completion needs reconciliation")
	}
	return nil
}
