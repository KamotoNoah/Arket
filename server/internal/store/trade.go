package store

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strconv"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

func (s *Store) SavedTradeCommand(ctx context.Context, c wire.TradeCommand) (*Result, error) {
	var digest string
	var out Result
	e := s.Pool.QueryRow(ctx, `SELECT digest,status,result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`, c.Actor, c.CommandId).Scan(&digest, &out.Status, &out.Body)
	if errors.Is(e, pgx.ErrNoRows) {
		return nil, nil
	}
	if e != nil {
		return nil, e
	}
	if digest != market.TradeDigest(c) {
		out = result(409, wire.Failure{Code: "command_reused", Message: "This command belongs to different exact bytes."})
	}
	return &out, nil
}

// All network observations occur before entry; the expected revision binds them
// to this locked row. No database transaction spans Ark or relay work.
func (s *Store) ApplyTrade(ctx context.Context, c wire.TradeCommand, next wire.Trade, chat *wire.SignedTradeCommand, observedExpiry time.Time, window *market.StandingWindowProof, release ...func(*market.TradeDetails) error) (Result, error) {
	return s.applyTrade(ctx, c, next, chat, observedExpiry, window, nil, release...)
}

// Keep the private thread cursors out of the ruling, participant archives and
// public trade revisions. Both writes take the same trade lock.
func (s *Store) ApplyReviewedRuling(ctx context.Context, c wire.TradeCommand, next wire.Trade, observedExpiry time.Time, reviewed map[string]string) (Result, error) {
	if c.Action != "ruling" {
		return Result{}, errors.New("expected a ruling")
	}
	return s.applyTrade(ctx, c, next, nil, observedExpiry, nil, reviewed)
}

func (s *Store) applyTrade(ctx context.Context, c wire.TradeCommand, next wire.Trade, chat *wire.SignedTradeCommand, observedExpiry time.Time, window *market.StandingWindowProof, reviewed map[string]string, release ...func(*market.TradeDetails) error) (Result, error) {
	tx, e := s.Pool.Begin(ctx)
	if e != nil {
		return Result{}, e
	}
	defer tx.Rollback(ctx)
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, c.Actor+":"+c.CommandId); e != nil {
		return Result{}, e
	}
	var oldDigest string
	var cached Result
	e = tx.QueryRow(ctx, `SELECT digest,status,result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`, c.Actor, c.CommandId).Scan(&oldDigest, &cached.Status, &cached.Body)
	if e == nil {
		if oldDigest != market.TradeDigest(c) {
			return result(409, wire.Failure{Code: "command_reused", Message: "This command belongs to different bytes."}), nil
		}
		return cached, nil
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		return Result{}, e
	}
	e = nil
	var out Result
	if c.Action == "draft" {
		d, err := market.ReadDetails(next)
		if err != nil {
			return Result{}, err
		}
		if s.Treasury != nil {
			var index uint32
			err = tx.QueryRow(ctx, "INSERT INTO arket_v1.treasury AS t VALUES ($1,0) ON CONFLICT(descriptor) DO UPDATE SET last_index=t.last_index+1 RETURNING last_index", s.Treasury.Descriptor).Scan(&index)
			if err != nil {
				return Result{}, err
			}
			d.FeeIndex = &index
			d.FeeAddress, d.FeeKey, err = s.Treasury.Address(index)
			if err != nil {
				return Result{}, err
			}
		}
		if d.Rollover == nil {
			d.DraftExpiresAt = time.Now().Unix() + market.OfferLimits().DraftLifetime
		}
		market.PutDetails(&next, d)
		var windowValue *int64
		if next.TradeWindow != nil {
			window := int64(*next.TradeWindow)
			windowValue = &window
		}
		var inserted bool
		if c.ExpectedRevision != "0" {
			var payload market.TradePayload
			if err = json.Unmarshal([]byte(c.Payload), &payload); err != nil {
				return Result{}, err
			}
			inserted, err = resetReturnedOffer(ctx, tx, c, payload.RenewFrom, next, windowValue)
		} else {
			tag, insertErr := tx.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window,economics)
   VALUES ($1,'draft',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING`, c.TradeId, next.MakerRole, c.Actor, next.PrincipalSats, next.FiatCurrency, next.FiatMinor, market.PolicyID, next.Fixture, next.Details, next.MinimumSats, next.MaximumSats, next.MaximumFiatMinor, windowValue, next.Economics)
			inserted, err = tag.RowsAffected() == 1, insertErr
		}
		if err != nil {
			return Result{}, err
		}
		if !inserted {
			out = result(409, wire.Failure{Code: "trade_exists", Message: "Trade already exists."})
		}
	}
	if out.Status == 0 {
		current, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, c.TradeId))
		if err != nil {
			return Result{}, err
		}
		currentDetails, err := market.ReadDetails(current)
		if err != nil && c.Action != "draft" {
			return Result{}, err
		}
		lockedAt := time.Now().Unix()
		if c.Action == "ruling" && currentDetails.Dispute != nil {
			heads, err := CaseChatHeads(ctx, tx, c.TradeId, currentDetails.Dispute.Command.CommandId)
			if err != nil {
				return Result{}, err
			}
			if !maps.Equal(heads, reviewed) {
				return result(409, wire.Failure{Code: "case_chat_changed", Message: "New case messages arrived. Read them before confirming the ruling."}), nil
			}
		}
		var chatBytes, incomingBytes int
		var chatTime time.Time
		if chat != nil {
			encoded, _ := json.Marshal(chat)
			incomingBytes = len(encoded)
			if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(octet_length(message::text)),0), greatest(clock_timestamp(),max(created_at)+interval '1 microsecond') FROM arket_v1.trade_chat WHERE trade_id=$1`, c.TradeId).Scan(&chatBytes, &chatTime); err != nil {
				return Result{}, err
			}
		}
		if chat != nil && chatBytes+incomingBytes > 524288 {
			out = result(409, wire.Failure{Code: "chat_full", Message: "This conversation has reached its size limit. Existing messages remain available; use your dispute statement if you need help."})
		} else if c.Action != "draft" && current.Revision != c.ExpectedRevision && chat == nil {
			out = result(409, wire.Failure{Code: "revision_changed", Message: "Trade changed. Refresh before continuing the saved financial operation."})
		} else if refusal := market.CheckLockedTrade(current, next, currentDetails, c, chat != nil, lockedAt); refusal.Code != "" {
			out = result(409, refusal)
		} else {
			if c.Action == "cancel_early" {
				var p market.TradePayload
				if err := json.Unmarshal([]byte(c.Payload), &p); err != nil {
					return Result{}, err
				}
				if !market.CanCommitFundingClosure(current, currentDetails, c.Actor, p, lockedAt) {
					return result(409, wire.Failure{Code: "funding_pending", Message: "The maker timeout no longer applies. Refresh the trade before cancelling."}), nil
				}
			}
			if c.Action == "match" {
				d, err := market.ReadDetails(next)
				if err != nil {
					return Result{}, err
				}
				var payload market.TradePayload
				if err := json.Unmarshal([]byte(c.Payload), &payload); err != nil {
					return Result{}, err
				}
				if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, "take-operation:"+payload.Operation); err != nil {
					return Result{}, err
				}
				var returning bool
				if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id IN ($2,$3))`,
					currentDetails.Arbiter, "take-return:"+payload.Operation, "take-winner:"+payload.Operation).Scan(&returning); err != nil {
					return Result{}, err
				}
				if !market.CanCommitDirectTake(currentDetails, d, observedExpiry, returning, time.Now().Unix()) {
					return result(409, wire.Failure{Code: "take_expired", Message: "The funded take no longer covers the exact review. Keep its recovery record."}), nil
				}
				if _, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,200,$4)`,
					currentDetails.Arbiter, "take-winner:"+payload.Operation, market.TradeDigest(c), []byte(`{}`)); err != nil {
					return Result{}, err
				}
			}
			if c.Action == "renew_escrow" && current.State == "adjudicating" {
				retired, err := retireUndispatchedRuling(ctx, tx, current, currentDetails, c)
				if err != nil {
					return Result{}, err
				}
				if !retired {
					return result(409, wire.Failure{Code: "writer_uncertain", Message: "Check the exact payout before renewing escrow."}), nil
				}
			}
			if c.Action == "open_bitcoin" {
				// The same row lock orders an invitation against registration. An
				// unused free approval can still be superseded at trader selection.
				allowed, err := exitRenewalReady(ctx, tx, current, currentDetails)
				if err != nil {
					return Result{}, err
				}
				if !allowed {
					return result(409, wire.Failure{Code: "refresh_pending", Message: "Check the escrow renewal before opening a unilateral exit."}), nil
				}
			}
			if market.QuietEscrow(current, currentDetails) || c.Action == "ruling" || c.Action == "renew_escrow" || c.Action == "accept_ruling" {
				var pending bool
				if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND status=202)`, currentDetails.Arbiter, escrowRenewalID(current, currentDetails)).Scan(&pending); err != nil {
					return Result{}, err
				}
				approval, approvedRenewal := market.CurrentEscrowRenewal(currentDetails)
				// A paid approval reserves a wallet input. Keep its receipt reachable
				// if settlement or a dispute races registration.
				if approvedRenewal && approval.Refresh.FeeSats > 0 && !pending &&
					(market.QuietEscrow(current, currentDetails) || c.Action == "accept_ruling") {
					nextDetails, err := market.ReadDetails(next)
					if err != nil {
						return Result{}, err
					}
					if !market.QuietEscrow(next, nextDetails) {
						stopped, err := sponsoredRefreshStopped(ctx, tx, current, currentDetails)
						if err != nil {
							return Result{}, err
						}
						pending = !stopped
					}
				}
				if pending {
					return result(409, wire.Failure{Code: "refresh_pending", Message: "Escrow renewal is awaiting confirmation."}), nil
				}
			}
			// A pass presented with publish or match spends its serial here,
			// exactly once, inside the same transaction as the join. A New
			// declaration admits under the same rules and spends no serial.
			if window != nil {
				count, err := reserveStandingWindow(ctx, tx, c, *window, false)
				if errors.Is(err, errStandingWindow) {
					return result(409, wire.Failure{Code: "standing_admission", Message: "Recheck your reputation before continuing this offer."}), nil
				}
				if err != nil {
					return Result{}, err
				}
				if c.Action == "publish" || c.Action == "match" {
					d, err := market.ReadDetails(next)
					if err != nil {
						return Result{}, err
					}
					if c.Action == "publish" {
						d.MakerStanding = market.StandingTier(count)
					} else {
						d.TakerStanding = market.StandingTier(count)
					}
					market.PutDetails(&next, d)
				}
			}
			var frozenChat []wire.SignedTradeCommand
			if c.Action == "dispute" {
				// The trade row serializes chat with dispute opening. A racing
				// message is therefore either committed into this exact boundary or
				// rejected after it; a participant cannot choose a convenient subset.
				rows, queryErr := tx.Query(ctx, `SELECT message FROM arket_v1.trade_chat WHERE trade_id=$1 ORDER BY created_at,command_id`, c.TradeId)
				var err error
				frozenChat, err = chatRows(rows, queryErr)
				if err != nil {
					return Result{}, err
				}
			}
			if len(release) > 0 && release[0] != nil && c.Action == "bitcoin" {
				d, err := market.ReadDetails(next)
				if err != nil {
					return Result{}, err
				}
				if err := reserveBitcoin(ctx, tx, c.TradeId, d); err != nil {
					return result(409, wire.Failure{Code: "financial_inputs_reserved", Message: "Bitcoin inputs overlap retained work. Keep the original recovery records; unrelated funds remain available."}), nil
				}
			}
			failure, err := market.CommitLockedTrade(current, currentDetails, c, &next, observedExpiry, frozenChat, lockedAt, release...)
			if err != nil {
				return Result{}, err
			}
			if failure.Code != "" {
				return result(409, failure), nil
			}
			if c.Action == "complete" && current.MakerRole == "seller" && currentDetails.Outcome == "pairing" {
				d, err := market.ReadDetails(next)
				if err != nil {
					return Result{}, err
				}
				if !d.MakerBondPaired {
					ok, err := retireSellerPairing(ctx, tx, current, currentDetails, d, c, lockedAt)
					if err != nil {
						return Result{}, err
					}
					if !ok {
						return result(409, wire.Failure{Code: "pairing_unobserved", Message: "The paired deposit is awaiting exact Ark observation."}), nil
					}
				}
			}
			// An accepted seller pairing can be completed by recovery while the
			// seller is offline. Reserve its wallet inputs before releasing the
			// co-signature. No second wallet or batch may reuse them.
			if c.Action == "pair_bond" && current.MakerRole == "seller" {
				d, err := market.ReadDetails(next)
				if err != nil || d.Released == nil {
					return Result{}, errors.New("missing seller pairing")
				}
				points := make([]string, 0, len(d.Released.CheckpointTxs))
				for _, encoded := range d.Released.CheckpointTxs {
					cp, err := market.ParsePSBT(encoded)
					if err != nil || len(cp.Inputs) != 1 {
						return Result{}, errors.New("invalid seller input")
					}
					points = append(points, cp.UnsignedTx.TxIn[0].PreviousOutPoint.String())
				}
				op, err := market.ParsePSBT(d.Released.SignedArkTx)
				if err != nil {
					return Result{}, err
				}
				if err = reserveTradeInputs(ctx, tx, current.Id, d.Generation, op.UnsignedTx.TxID(), "", points); err != nil {
					return result(409, wire.Failure{Code: "financial_inputs_reserved", Message: "A selected input is already reserved. Check your wallet and retry."}), nil
				}
			}
			if chat != nil {
				encoded, _ := json.Marshal(chat)
				_, e = tx.Exec(ctx, `INSERT INTO arket_v1.trade_chat(trade_id,command_id,message,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, c.TradeId, c.CommandId, encoded, chatTime)
				next = current
			} else if c.Action != "draft" {
				if currentDetails.FollowUpFlaggedAt > 0 {
					d, err := market.ReadDetails(next)
					if err != nil {
						return Result{}, err
					}
					d.FollowUpFlaggedAt = currentDetails.FollowUpFlaggedAt
					market.PutDetails(&next, d)
				}
				next, e = scanTrade(tx.QueryRow(ctx, `UPDATE arket_v1.trades SET state=$2,taker=$3,details=$4,principal_sats=$5,fiat_minor=$6,revision=revision+1 WHERE id=$1 RETURNING `+tradeColumns, c.TradeId, next.State, next.Taker, next.Details, next.PrincipalSats, next.FiatMinor))
			} else {
				next = current
			}
			if e != nil {
				return Result{}, e
			}
			if c.Action == "handoff_bitcoin" {
				var payload market.TradePayload
				if err := json.Unmarshal([]byte(c.Payload), &payload); err != nil {
					return Result{}, err
				}
				plan, err := json.Marshal(payload.BitcoinHandoff)
				if err != nil {
					return Result{}, err
				}
				if _, err = tx.Exec(ctx, "INSERT INTO arket_v1.bitcoin_handoffs(trade_id,package) VALUES($1,$2)", c.TradeId, plan); err != nil {
					return Result{}, err
				}
			}
			if chat == nil {
				if e = applyStandingWindowOutcomes(ctx, tx, next); e != nil {
					return Result{}, e
				}
			}
			if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186202)`); e != nil {
				return Result{}, e
			}
			audience := []string{next.Maker}
			if next.Taker != nil {
				audience = append(audience, *next.Taker)
			}
			if chat != nil {
				_, e = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,command_id,state) VALUES ('chat_changed',$1,nextval('arket_v1.events_seq_seq'),$2,clock_timestamp(),$3,$4,$5,$6)`, next.Id, audience, c.Actor, c.Action, c.CommandId, next.State)
			} else {
				var sequence string
				var at time.Time
				e = tx.QueryRow(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,command_id,state) VALUES ('trade_changed',$1,$2,$3,clock_timestamp(),$4,$5,$6,$7) RETURNING seq::text,occurred_at`, next.Id, next.Revision, audience, c.Actor, c.Action, c.CommandId, next.State).Scan(&sequence, &at)
				if e == nil {
					stamp := at.UTC().Format(time.RFC3339Nano)
					next.EventAt = &stamp
					next.EventSeq = &sequence
				}
				if e == nil && (current.State == "listed" || next.State == "listed") {
					var listing *wire.Trade
					if next.State == "listed" {
						summary, err := listingSummary(next)
						if err != nil {
							return Result{}, err
						}
						listing = &summary
					}
					_, e = tx.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,state,listing) VALUES ('listing_changed',$1,$2,NULL,CASE WHEN $3 THEN 'removed' END,$4)`, next.Id, next.Revision, next.State != "listed", listing)
				}
			}
			if e != nil {
				return Result{}, e
			}
			if chat == nil && (current.State == "listed" || next.State == "listed") {
				audience = nil
			}
			if _, e = tx.Exec(ctx, `SELECT pg_notify('arket_v1_events',coalesce(array_to_string($1::text[],' '),''))`, audience); e != nil {
				return Result{}, e
			}
			view, err := participantView(next, []string{c.Actor})
			if err != nil {
				return Result{}, err
			}
			out = result(200, wire.Receipt{CommandId: c.CommandId, Trade: view})
		}
	}
	// The invitation ID is stable across revisions of one ruling. A stale
	// review must not consume it before the operator can refresh and retry.
	if c.Action == "open_bitcoin" && out.Status != 200 {
		return out, nil
	}
	if _, e = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,$4,$5)`, c.Actor, c.CommandId, market.TradeDigest(c), out.Status, out.Body); e != nil {
		return Result{}, e
	}
	return out, tx.Commit(ctx)
}

// A return receipt fences its exact contribution against every subsequent match
// command. Keep signature issuance and match under the same offer row lock.
type BatchReturnReceipt struct {
	Returned   string `json:"returned"`
	Commitment string `json:"commitment"`
}

type TakeReturn struct {
	Receipt *BatchReturnReceipt `json:"receipt,omitempty"`
	market.Submission
	Refresh *market.DisputeRefresh `json:"refresh,omitempty"`
}

func (s *Store) SavedTakeReturn(ctx context.Context, c wire.TradeCommand, operation, authority string) (*TakeReturn, error) {
	return savedTakeReturn(ctx, s.Pool, c, operation, authority)
}

func savedTakeReturn(ctx context.Context, reader interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, c wire.TradeCommand, operation, authority string) (*TakeReturn, error) {
	var previous string
	var raw []byte
	err := reader.QueryRow(ctx, `SELECT digest,result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`,
		authority, "take-return:"+operation).Scan(&previous, &raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if previous != market.TradeDigest(c) {
		return nil, errors.New("take return belongs to different signed bytes")
	}
	var payout TakeReturn
	return &payout, json.Unmarshal(raw, &payout)
}

func (s *Store) AuthorizeTakeReturn(ctx context.Context, signed wire.SignedTradeCommand, operation string, observedExpiry time.Time, authority *market.Authority, refresh *market.DisputeRefresh) (TakeReturn, error) {
	var payout TakeReturn
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return payout, err
	}
	defer tx.Rollback(ctx)
	c := signed.Command
	current, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, c.TradeId))
	if err != nil {
		return payout, err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, "take-operation:"+operation); err != nil {
		return payout, err
	}
	previous, err := savedTakeReturn(ctx, tx, c, operation, authority.PublicKey)
	if err != nil {
		return payout, err
	}
	if previous != nil && (refresh == nil || previous.Refresh != nil || previous.Receipt != nil) {
		return *previous, nil
	}
	var accepted bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$2)`,
		authority.PublicKey, "take-winner:"+operation).Scan(&accepted); err != nil {
		return payout, err
	}
	if accepted {
		return payout, errors.New("the exact contribution already won")
	}
	// A renewal can commit between provider observation and the row lock.
	// Resolve the signed generation again without releasing the live row.
	if signed.Recovery != nil {
		current, err = takeReturnOffer(ctx, tx, current, signed.Recovery.Generation)
		if err != nil {
			return payout, err
		}
	}
	if refresh == nil {
		payout.Submission, err = authority.SignLosingTakeReturn(ctx, current, signed, observedExpiry, time.Now())
	} else {
		err = authority.ValidateSweptTakeReturn(current, signed, *refresh, time.Now())
		payout.Refresh = refresh
	}
	if err != nil {
		return payout, err
	}
	raw, err := json.Marshal(payout)
	if err != nil {
		return payout, err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,200,$4) ON CONFLICT(actor,command_id) DO UPDATE SET result=excluded.result`,
		authority.PublicKey, "take-return:"+operation, market.TradeDigest(c), raw); err != nil {
		return payout, err
	}
	// The exact return authorization permanently excludes this take from
	// matching. Settle its standing reservation without an earned point;
	// the separate financial return still uses its original journal.
	var key string
	err = tx.QueryRow(ctx, `SELECT window_key FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2 AND operation=$3 AND outcome IS NULL`, c.TradeId, c.Actor, operation).Scan(&key)
	if err == nil {
		if err := finishStandingWindowTrade(ctx, tx, key, c.TradeId, c.Actor, standingPreserve); err != nil {
			return payout, err
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return payout, err
	}
	return payout, tx.Commit(ctx)
}

// The coordinator has observed the saved batch retirement and return output.
func (s *Store) FinishTakeBatch(ctx context.Context, t wire.Trade, d market.TradeDetails, operation string, approved TakeReturn) (*BatchReturnReceipt, error) {
	attempt, err := s.DisputeRefreshAttempt(ctx, t, d)
	if err != nil {
		return nil, err
	}
	if attempt == nil || attempt.Leaf == "" || attempt.Commitment == "" {
		return nil, errors.New("missing bound take batch")
	}
	approved.Receipt = &BatchReturnReceipt{Returned: attempt.Leaf, Commitment: attempt.Commitment}
	raw, err := json.Marshal(approved)
	if err != nil {
		return nil, err
	}
	// A take has one immutable return reservation. Concurrent observers
	// write the same receipt, independently of the winning trade revision.
	tag, err := s.Pool.Exec(ctx, `UPDATE arket_v1.commands SET result=$4 WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=200`,
		d.Arbiter, "take-return:"+operation, market.TradeDigest(d.ReleaseConsent.Command), raw)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() != 1 {
		return nil, errors.New("missing take return reservation")
	}
	return approved.Receipt, nil
}

// Dispatch holds these same input locks from admission through transport.
func retireUndispatchedRuling(ctx context.Context, tx pgx.Tx, trade wire.Trade, d market.TradeDetails, c wire.TradeCommand) (bool, error) {
	if !market.AcceptedRulingRenewal(trade, d, c.Actor) {
		return false, nil
	}
	payout, err := market.ParsePSBT(d.Released.SignedArkTx)
	if err != nil {
		return false, err
	}
	operation := payout.UnsignedTx.TxID()
	var acquired bool
	if err = tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,4))`, operation).Scan(&acquired); err != nil || !acquired {
		return false, err
	}
	// The Ark transaction spends its checkpoint outputs. The writer locks the
	// escrow outpoints spent by those checkpoints.
	points := make([]string, 0, len(d.Locks))
	for _, lock := range d.Locks {
		points = append(points, lock.Txid+":"+strconv.FormatUint(uint64(lock.Vout), 10))
	}
	slices.Sort(points)
	for _, point := range slices.Compact(points) {
		if err = tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,2))`, point).Scan(&acquired); err != nil || !acquired {
			return false, err
		}
	}
	var unavailable bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations
		WHERE operation_id=$1 OR NOT completed AND input_points && $2::text[])
		OR EXISTS(SELECT 1 FROM arket_v1.trade_bitcoin_inputs WHERE point=ANY($2::text[]))`, operation, points).Scan(&unavailable); err != nil || unavailable {
		return false, err
	}
	if d.Renewal != nil && d.Renewal.Command.Actor == c.Actor {
		tag, err := tx.Exec(ctx, `UPDATE arket_v1.commands SET digest=$1
			WHERE actor=$2 AND command_id=$3 AND digest=$4 AND status=200
			AND NOT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$5 AND command_id=$6 AND status=202)`,
			market.TradeDigest(c), escrowReservationOwner, retiredOperation(operation), market.TradeDigest(d.Renewal.Command),
			d.Arbiter, escrowRenewalID(trade, d))
		if err != nil || tag.RowsAffected() == 1 {
			return err == nil, err
		}
	}
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
		SELECT $1,entry,$3,200,$4 FROM unnest($2::text[]) entry
		ON CONFLICT DO NOTHING`, escrowReservationOwner, rulingRetirementReceipts(operation, points), market.TradeDigest(c), []byte(`{}`))
	return err == nil && tag.RowsAffected() == int64(1+len(points)), err
}

const escrowReservationOwner = "escrow-reservation"

func rulingRetirementReceipts(operation string, points []string) []string {
	receipts := []string{retiredOperation(operation)}
	for _, point := range points {
		receipts = append(receipts, "retired-ruling-input:"+point)
	}
	return receipts
}

func retiredOperation(operation string) string { return "retired-operation:" + operation }

// The failed operation was signed and has an existing maker receipt. Retire
// just that receipt and its own reservations in the same trade revision.
func retireSellerPairing(ctx context.Context, tx pgx.Tx, t wire.Trade, before, after market.TradeDetails, c wire.TradeCommand, now int64) (bool, error) {
	if before.PairingConsent == nil || before.Released == nil || after.PairingConsent != nil ||
		!slices.Equal(before.Locks, after.Locks) || !market.CanCloseMakerTimeout(t, after, c.Actor, now) {
		return false, errors.New("invalid failed seller pairing")
	}
	pair, err := market.ParsePSBT(before.Released.SignedArkTx)
	if err != nil {
		return false, err
	}
	refusal := result(409, wire.Failure{Code: "pairing_inputs", Message: "A sale input was spent elsewhere. The original deposit remains unpaired."})
	ok, err := retirePairingWriter(ctx, tx, t.Id, before.Generation, pair.UnsignedTx.TxID(), refusal, market.TradeDigest(c))
	if err != nil || !ok {
		return false, err
	}
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.commands AS c SET status=409, result=$4
		FROM arket_v1.events AS e WHERE e.trade_id=$1 AND e.actor=$2 AND e.action='pair_bond'
		AND e.kind='trade_changed' AND e.revision=$3::text::bigint+1
		AND c.actor=e.actor AND c.command_id=e.command_id AND c.status=200`,
		t.Id, t.Maker, before.PairingConsent.Command.ExpectedRevision, refusal.Body)
	if err != nil || tag.RowsAffected() != 1 {
		return false, errors.New("seller pairing receipt unavailable")
	}
	tag, err = tx.Exec(ctx, `DELETE FROM arket_v1.trade_bitcoin_inputs WHERE trade_id=$1 AND generation=$2 AND operation_id=$3`, t.Id, before.Generation, pair.UnsignedTx.TxID())
	if err != nil || tag.RowsAffected() != int64(len(pair.Inputs)) {
		return false, errors.New("seller pairing reservations differ")
	}
	return true, nil
}

func reserveBitcoin(ctx context.Context, tx pgx.Tx, trade string, d market.TradeDetails) error {
	if d.Bitcoin == nil {
		return errors.New("missing Bitcoin authorization")
	}
	parent, err := market.ParsePSBT(d.Bitcoin.Parent)
	if err != nil {
		return err
	}
	child, err := market.BitcoinTransaction(d.Bitcoin.Child)
	if err != nil {
		return err
	}
	points := make([]string, 0, len(parent.UnsignedTx.TxIn)+len(child.TxIn)-1)
	for _, input := range parent.UnsignedTx.TxIn {
		points = append(points, input.PreviousOutPoint.Hash.String()+":"+strconv.FormatUint(uint64(input.PreviousOutPoint.Index), 10))
	}
	for _, input := range child.TxIn[1:] {
		points = append(points, input.PreviousOutPoint.Hash.String()+":"+strconv.FormatUint(uint64(input.PreviousOutPoint.Index), 10))
	}
	return reserveTradeInputs(ctx, tx, trade, d.Generation, d.Bitcoin.Operation, d.Bitcoin.Wallet, points)
}

func reserveTradeInputs(ctx context.Context, tx pgx.Tx, trade, generation, operation, account string, points []string) error {
	slices.Sort(points)
	points = slices.Compact(points)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(point,2)) FROM unnest($1::text[]) point ORDER BY point`, points); err != nil {
		return err
	}
	var blocked bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE NOT completed AND
  (input_points && $1::text[] OR $2<>'' AND (account_key=$2 OR key=$2) AND dispatched AND cardinality(input_points)=0))
  OR EXISTS(SELECT 1 FROM arket_v1.trade_bitcoin_inputs WHERE point=ANY($1::text[]))
  OR EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$3 AND command_id IN
    (SELECT 'renewal-sponsor-input:'||point FROM unnest($1::text[]) point))`, points, account, escrowReservationOwner).Scan(&blocked); err != nil {
		return err
	}
	if blocked {
		return errors.New("unresolved input authority")
	}
	_, err := tx.Exec(ctx, `INSERT INTO arket_v1.trade_bitcoin_inputs(point,trade_id,generation,operation_id) SELECT point,$2,$3,$4 FROM unnest($1::text[]) point`, points, trade, generation, operation)
	return err
}

func (s *Store) DisputeStatus(ctx context.Context, id, arbiter string) (string, map[string]string, error) {
	var revision, dispute string
	err := s.Pool.QueryRow(ctx, `SELECT revision::text,details::jsonb->'dispute'->'command'->>'command_id' FROM arket_v1.trades WHERE id=$1 AND details::jsonb->>'arbiter'=$2 AND details::jsonb->'dispute' IS NOT NULL`, id, arbiter).Scan(&revision, &dispute)
	if err != nil {
		return "", nil, err
	}
	heads, err := CaseChatHeads(ctx, s.Pool, id, dispute)
	return revision, heads, err
}

func (s *Store) PublicTrade(ctx context.Context, id string) (wire.Trade, error) {
	return scanTrade(s.Pool.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1`, id))
}

// Serialize a definitive refusal with admission of the same signed command.
// The wallet can release its reserved inputs only after this receipt exists.
func (s *Store) RefuseTradeInputs(ctx context.Context, c wire.TradeCommand, failure wire.Failure) (Result, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, c.Actor+":"+c.CommandId); err != nil {
		return Result{}, err
	}
	refusal := result(409, failure)
	if _, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
		VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, c.Actor, c.CommandId, market.TradeDigest(c), refusal.Status, refusal.Body); err != nil {
		return Result{}, err
	}
	var saved Result
	var digest string
	if err = tx.QueryRow(ctx, `SELECT digest,status,result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`, c.Actor, c.CommandId).Scan(&digest, &saved.Status, &saved.Body); err != nil {
		return Result{}, err
	}
	if digest != market.TradeDigest(c) {
		return result(409, wire.Failure{Code: "command_reused", Message: "This command belongs to different bytes."}), nil
	}
	return saved, tx.Commit(ctx)
}
func (s *Store) Chat(ctx context.Context, id string) ([]wire.SignedTradeCommand, error) {
	rows, e := s.Pool.Query(ctx, `SELECT message FROM (SELECT message,created_at,command_id FROM arket_v1.trade_chat WHERE trade_id=$1 ORDER BY created_at DESC,command_id DESC LIMIT 100) recent ORDER BY created_at,command_id`, id)
	return chatRows(rows, e)
}

// ChatAfter reads a committed suffix. The trade row serializes inserts.
func (s *Store) ChatAfter(ctx context.Context, id, after string) ([]wire.SignedTradeCommand, error) {
	rows, err := s.Pool.Query(ctx, `WITH anchor AS (SELECT created_at, command_id FROM arket_v1.trade_chat WHERE trade_id=$1 AND command_id=$2)
        SELECT message FROM arket_v1.trade_chat
        WHERE trade_id=$1 AND (NOT EXISTS (SELECT 1 FROM anchor) OR (created_at,command_id) > (SELECT created_at,command_id FROM anchor))
        ORDER BY created_at,command_id`, id, after)
	return chatRows(rows, err)
}
func (s *Store) ChatAll(ctx context.Context, id string) ([]wire.SignedTradeCommand, error) {
	rows, e := s.Pool.Query(ctx, `SELECT message FROM arket_v1.trade_chat WHERE trade_id=$1 ORDER BY created_at,command_id`, id)
	return chatRows(rows, e)
}
func chatRows(rows pgx.Rows, e error) ([]wire.SignedTradeCommand, error) {
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []wire.SignedTradeCommand{}
	for rows.Next() {
		var raw []byte
		var c wire.SignedTradeCommand
		if e = rows.Scan(&raw); e != nil {
			return nil, e
		}
		if e = json.Unmarshal(raw, &c); e != nil {
			return nil, e
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// Standing issues the one replacement pass a terminal trade role earns.
// The count is decided from the trade's own outcome and the pass redeemed at
// its join; the blind signature is produced inside the transaction so a
// crash can never strand an issuance without its audit row, and the exact
// command receipt makes retries replays rather than re-issuance.
func (s *Store) Standing(ctx context.Context, c wire.TradeCommand,
	sign func(count int, blinded []byte) ([]byte, error), window ...StandingCloseAuthorization) (Result, error) {
	var p struct {
		Blinded string `json:"blinded"`
		Count   int    `json:"count"`
	}
	if json.Unmarshal([]byte(c.Payload), &p) != nil || len(p.Blinded) > 2048 || p.Count < 0 || p.Count > market.StandingKeyCount ||
		(p.Count == 0 && (len(window) == 0 || p.Blinded != "")) || (p.Count > 0 && p.Blinded == "") {
		return result(400, wire.Failure{Code: "standing_request", Message: "A blinded standing request bound to its count is required."}), nil
	}
	blinded, e := hex.DecodeString(p.Blinded)
	if e != nil || len(blinded) > 1024 {
		return result(400, wire.Failure{Code: "standing_request", Message: "A blinded standing request is required."}), nil
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return Result{}, err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, c.Actor+":"+c.CommandId); err != nil {
		return Result{}, err
	}
	var out Result
	var oldDigest string
	e = tx.QueryRow(ctx, `SELECT digest,status,result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2`, c.Actor, c.CommandId).Scan(&oldDigest, &out.Status, &out.Body)
	if e == nil {
		if oldDigest != market.TradeDigest(c) {
			return result(409, wire.Failure{Code: "command_reused", Message: "This command belongs to different exact bytes."}), nil
		}
		return out, tx.Commit(ctx)
	}
	if !errors.Is(e, pgx.ErrNoRows) {
		return Result{}, e
	}
	current, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, c.TradeId))
	if err != nil {
		return result(404, wire.Failure{Code: "trade_missing", Message: "Financial trade was not found."}), nil
	}
	d, err := market.ReadDetails(current)
	if err != nil {
		return Result{}, err
	}
	if current.Revision != c.ExpectedRevision {
		return result(409, wire.Failure{Code: "revision_changed", Message: "Trade changed. Refresh before continuing the saved financial operation."}), nil
	}
	if !slices.Contains([]string{"completed", "withdrawn", "refunded", "resolved"}, string(current.State)) &&
		!(current.State == "refunding" && d.Outcome == "early_refund" && d.EarlyCancellation != nil && d.EarlyCancellation.Returns[c.Actor].Observed != "") {
		return result(409, wire.Failure{Code: "standing_state", Message: "Standing is issued only when the trade has ended."}), nil
	}
	if market.Role(current, c.Actor) == "" {
		return result(403, wire.Failure{Code: "trade_participant", Message: "This persona is not a trade participant."}), nil
	}
	if len(window) != 0 {
		var belongs bool
		if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.standing_window_trades WHERE trade_id=$1 AND actor=$2 AND window_key=$3)`, c.TradeId, c.Actor, window[0].Proof.Key).Scan(&belongs); err != nil {
			return Result{}, err
		}
		if !belongs || window[0].Proof.Purpose != "close" {
			return result(403, wire.Failure{Code: "standing_participant", Message: "This trade cannot close the shared reputation update."}), nil
		}
		if err := closeStandingWindow(ctx, tx, window[0].Proof.Key, p.Count); err != nil {
			if errors.Is(err, errStandingWindow) {
				return result(409, wire.Failure{Code: "standing_changed", Message: "The reputation update is not ready or its score changed."}), nil
			}
			return Result{}, err
		}
		receipt := wire.Receipt{CommandId: c.CommandId, Trade: current}
		if p.Count != 0 {
			signature, err := sign(p.Count, blinded)
			if err != nil {
				return result(409, wire.Failure{Code: "standing_request", Message: "The replacement pass could not be signed."}), nil
			}
			receipt.Standing = &struct {
				Count     int    `json:"count"`
				Signature string `json:"signature"`
			}{p.Count, hex.EncodeToString(signature)}
		}
		if r := window[0].Archive; r != nil {
			if _, err := tx.Exec(ctx, `UPDATE arket_v1.standing_windows SET close_actor=$2,close_command=$3,close_account=$4,close_archive=$5 WHERE window_key=$1`, window[0].Proof.Key, c.Actor, c.CommandId, r.Account, market.RecoveryID(*r)); err != nil {
				return Result{}, err
			}
		}
		out = result(200, receipt)
		if _, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,$4,$5)`, c.Actor, c.CommandId, market.TradeDigest(c), out.Status, []byte(out.Body)); err != nil {
			return Result{}, err
		}
		return out, tx.Commit(ctx)
	}
	return result(409, wire.Failure{Code: "standing_admission", Message: "The private reputation update is required."}), nil
}

func sponsoredRefreshStopped(ctx context.Context, tx pgx.Tx, t wire.Trade, d market.TradeDetails) (bool, error) {
	var stopped bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=410)`,
		d.Arbiter, escrowRenewalID(t, d), market.RulingDigest(*d.EscrowBatchConsent())).Scan(&stopped)
	return stopped, err
}

func exitRenewalReady(ctx context.Context, tx pgx.Tx, t wire.Trade, d market.TradeDetails) (bool, error) {
	approval, current := market.CurrentEscrowRenewal(d)
	if current && approval.Refresh.FeeSats != 0 {
		return sponsoredRefreshStopped(ctx, tx, t, d)
	}
	var ready bool
	if d.Renewal != nil && !current {
		if !approval.ReplacedBy(t, d) {
			return false, nil
		}
		err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.commands
			WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=200
			AND convert_from(result,'UTF8')::jsonb->>'Commitment'=$4 AND convert_from(result,'UTF8')::jsonb->>'Leaf'=$5)`,
			d.Arbiter, escrowRenewalID(t, d), market.RulingDigest(*approval.Consent), d.RefreshProof.CommitmentTxid, d.Locks[0].Txid).Scan(&ready)
		return ready, err
	}
	err := tx.QueryRow(ctx, `SELECT NOT EXISTS(SELECT 1 FROM arket_v1.commands
		WHERE actor=$1 AND command_id=$2 AND status=202)`, d.Arbiter, escrowRenewalID(t, d)).Scan(&ready)
	return ready, err
}

// The internal receipt is scoped to one signed renewal authorization. Its
// namespaced command ID cannot be requested as a signed trade command UUID.
func escrowRenewalID(t wire.Trade, d market.TradeDetails) string {
	if market.QuietEscrow(t, d) {
		return "readiness-refresh:" + t.Id + ":" + d.EscrowBatchConsent().Command.CommandId
	}
	if d.Outcome == "take_return" {
		return "take-refresh:" + d.Locks[0].Txid
	}
	if d.Renewal == nil && d.Outcome != "withdrawal" && d.Outcome != "early_refund" {
		return "refresh:" + t.Id
	}
	return "refresh:" + t.Id + ":" + d.EscrowBatchConsent().Command.CommandId
}

// Give the three-minute ceremony and its late receipt write time to end.
// This delay alone never permits a restart. See RestartDisputeRefresh.
const RefreshTimeout = 3 * time.Minute

type RefreshAttempt struct {
	Signed             market.DisputeRefresh
	IntentID           string
	Commitment         string
	Leaf               string
	Stopped            bool  `json:",omitempty"`
	RecoverAt          int64 `json:",omitempty"`
	SignaturesReleased bool  `json:",omitempty"`
	// Distinguish two workers attempting the same registration or signing
	// checkpoint when SQL committed but its reply did not arrive.
	Owner string `json:",omitempty"`
}

func (s *Store) DisputeRefreshAttempt(ctx context.Context, t wire.Trade, d market.TradeDetails) (*RefreshAttempt, error) {
	var raw []byte
	var digest string
	err := s.Pool.QueryRow(ctx, `SELECT digest,result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND status IN (202,410)`, d.Arbiter, escrowRenewalID(t, d)).Scan(&digest, &raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if digest != market.RulingDigest(*d.EscrowBatchConsent()) {
		return nil, errors.New("dispute refresh authorization changed")
	}
	var attempt RefreshAttempt
	err = json.Unmarshal(raw, &attempt)
	return &attempt, err
}

// A fee change or unavailable input before registration can release this sponsor.
// Lock the trade and insert a tombstone against the exact batch receipt key.
// A started attempt wins this race and stays recoverable.
func (s *Store) StopSponsoredRefresh(ctx context.Context, t wire.Trade, d market.TradeDetails, signed market.DisputeRefresh, reason string) (bool, error) {
	if signed.FeeSats <= 0 || d.Renewal == nil {
		return false, errors.New("missing exact sponsored renewal")
	}
	return s.stopRefresh(ctx, t, d, signed, nil, reason)
}

// StopRecoveredRefresh retires an unusable attempt only after the old
// worker was fenced, its queue entry reconciled, and the inputs rechecked.
// A registration, signing checkpoint or new owner wins over a late cleanup.
func (s *Store) StopRecoveredRefresh(ctx context.Context, t wire.Trade, d market.TradeDetails, claim RefreshAttempt, reason string) (bool, error) {
	if claim.Stopped || claim.Owner == "" || claim.IntentID != "" || claim.Commitment != "" || claim.Leaf != "" ||
		claim.SignaturesReleased || claim.Signed.Queue == nil {
		return false, errors.New("renewal cannot be retired")
	}
	return s.stopRefresh(ctx, t, d, claim.Signed, &claim, reason)
}

func (s *Store) stopRefresh(ctx context.Context, t wire.Trade, d market.TradeDetails, signed market.DisputeRefresh, claim *RefreshAttempt, reason string) (bool, error) {
	consent := d.EscrowBatchConsent()
	if consent == nil || signed.FeeSats > 0 && d.Renewal == nil {
		return false, errors.New("missing renewal authorization")
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `SELECT id FROM arket_v1.trades WHERE id=$1 AND revision=$2 AND state=$3 FOR UPDATE`, t.Id, t.Revision, t.State)
	if err != nil || tag.RowsAffected() != 1 {
		return false, err
	}
	raw, err := json.Marshal(RefreshAttempt{Signed: signed, Stopped: true})
	if err != nil {
		return false, err
	}
	id, digest := escrowRenewalID(t, d), market.RulingDigest(*consent)
	if claim == nil {
		tag, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,410,$4)
			ON CONFLICT DO NOTHING`, d.Arbiter, id, digest, raw)
	} else {
		before, e := json.Marshal(claim)
		if e != nil {
			return false, e
		}
		tag, err = tx.Exec(ctx, `UPDATE arket_v1.commands SET status=410,result=$4 WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202 AND result=$5`,
			d.Arbiter, id, digest, raw, before)
	}
	if err != nil || tag.RowsAffected() != 1 {
		return false, err
	}
	if signed.FeeSats == 0 {
		return true, tx.Commit(ctx)
	}
	if claim != nil {
		// A pre-registration refusal owns no wallet input. A recovered
		// registration does. Release only its own reservation, atomically
		// with retirement of the fenced approval and its command receipt.
		point, err := renewalSponsorPoint(signed)
		if err != nil {
			return false, err
		}
		tag, err = tx.Exec(ctx, `DELETE FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202`,
			escrowReservationOwner, "renewal-sponsor-input:"+point, digest)
		if err != nil {
			return false, err
		}
		if tag.RowsAffected() != 1 {
			return false, errors.New("renewal sponsor reservation changed")
		}
	}
	command := d.Renewal.Command
	refusal := result(409, wire.Failure{Code: "renewal_fee_changed", Message: reason})
	tag, err = tx.Exec(ctx, `UPDATE arket_v1.commands SET status=$4,result=$5 WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=200`,
		command.Actor, command.CommandId, market.TradeDigest(command), refusal.Status, refusal.Body)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() != 1 {
		return false, errors.New("missing paid renewal command receipt")
	}
	return true, tx.Commit(ctx)
}

func newRefreshAttempt(signed market.DisputeRefresh) RefreshAttempt {
	claim := RefreshAttempt{Signed: signed, Owner: rand.Text()}
	if signed.Queue != nil {
		claim.RecoverAt = time.Now().Add(RefreshTimeout + 30*time.Second).Unix()
	}
	return claim
}

// The lifetime of the worker is separate from the lifetime of its queue
// proofs. Replacing an expired proof must never revive a signing session.
func (a RefreshAttempt) CanFence(now int64) bool {
	return !a.Stopped && !a.SignaturesReleased && a.Owner != "" && a.RecoverAt > 0 && now >= a.RecoverAt &&
		a.Signed.Queue != nil
}

func (a RefreshAttempt) CanRecover(now int64) bool {
	return a.CanFence(now) && a.Signed.Queue.ExpiresAt > now
}

// The same SQL receipt reserves both escrow inputs and any fee input throughout
// recovery. Replacing the exact owner also fences a late registration reply,
// a resumed listener and a worker which has already published public nonces.
func (s *Store) RestartDisputeRefresh(ctx context.Context, t wire.Trade, d market.TradeDetails, prior RefreshAttempt) (RefreshAttempt, error) {
	if !prior.CanFence(time.Now().Unix()) || len(d.Locks) != market.EscrowLockCount {
		return RefreshAttempt{}, errors.New("escrow batch is not safe to restart")
	}
	next := newRefreshAttempt(prior.Signed)
	return next, s.saveRefreshCheckpoint(ctx, t, d, &prior, next)
}

func (s *Store) StartDisputeRefresh(ctx context.Context, t wire.Trade, d market.TradeDetails, signed market.DisputeRefresh) (RefreshAttempt, error) {
	started := newRefreshAttempt(signed)
	return started, s.saveRefreshCheckpoint(ctx, t, d, nil, started)
}

func (s *Store) insertDisputeRefresh(ctx context.Context, t wire.Trade, d market.TradeDetails, signed market.DisputeRefresh, raw []byte) error {
	if signed.FeeSats > 0 {
		return s.startSponsoredRefresh(ctx, t, d, signed, raw)
	}
	if d.Outcome == "take_return" {
		// The locked return authorization permanently excludes this exact
		// contribution from matching, even after the offer is renewed.
		consent := d.EscrowBatchConsent()
		tag, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
			SELECT $1,$2,$3,202,$4 FROM arket_v1.commands
			WHERE actor=$1 AND command_id=$5 AND digest=$6 AND status=200
			AND convert_from(result,'UTF8')::jsonb ? 'refresh' FOR UPDATE
			ON CONFLICT DO NOTHING`, d.Arbiter, escrowRenewalID(t, d), market.RulingDigest(*consent), raw,
			"take-return:"+d.Locks[0].Txid, market.TradeDigest(consent.Command))
		if err == nil && tag.RowsAffected() != 1 {
			return errors.New("take return changed or batch already started")
		}
		return err
	}
	// Row lock orders registration against ruling admission. The command row
	// independently fences simultaneous reviews without holding SQL across Ark.
	// If a free attempt was cleared after a fee increase, its original approval
	// can be used again when the same renewal is free. Sponsors use a separate
	// admission path and must approve any changed price.
	tag, err := s.Pool.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
        SELECT $1,$2,$3,202,$4 FROM arket_v1.trades WHERE id=$5 AND revision=$6 AND state=$7 FOR UPDATE
        ON CONFLICT(actor,command_id) DO UPDATE SET status=202,result=excluded.result
        WHERE arket_v1.commands.status=410 AND arket_v1.commands.digest=excluded.digest`, d.Arbiter, escrowRenewalID(t, d), market.RulingDigest(*d.EscrowBatchConsent()), raw, t.Id, t.Revision, t.State)
	if err == nil && tag.RowsAffected() != 1 {
		return errors.New("escrow changed or batch already started")
	}
	return err
}

var ErrRenewalSponsorUnavailable = errors.New("renewal sponsor is unavailable")

func renewalSponsorPoint(signed market.DisputeRefresh) (string, error) {
	proof, err := market.ParsePSBT(signed.Proof)
	const sponsorInput = market.EscrowLockCount + 1 // Registration proof precedes the escrow inputs.
	if err != nil || len(proof.Inputs) != sponsorInput+1 {
		return "", errors.New("missing exact sponsor input")
	}
	return proof.UnsignedTx.TxIn[sponsorInput].PreviousOutPoint.String(), nil
}

func (s *Store) startSponsoredRefresh(ctx context.Context, t wire.Trade, d market.TradeDetails, signed market.DisputeRefresh, raw []byte) error {
	point, err := renewalSponsorPoint(signed)
	if err != nil {
		return err
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
		SELECT $1,$2,$3,202,$4 FROM arket_v1.trades WHERE id=$5 AND revision=$6 AND state=$7 FOR UPDATE
		ON CONFLICT DO NOTHING`, d.Arbiter, escrowRenewalID(t, d), market.RulingDigest(*d.EscrowBatchConsent()), raw, t.Id, t.Revision, t.State)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("escrow changed or batch already started")
	}
	var acquired, reserved bool
	if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,2))`, point).Scan(&acquired); err != nil {
		return err
	}
	if !acquired {
		return errors.New("renewal sponsor is in use")
	}
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE NOT completed AND input_points && ARRAY[$1]::text[])
		OR EXISTS(SELECT 1 FROM arket_v1.trade_bitcoin_inputs WHERE point=$1)
		OR EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=$2 AND command_id=$3)`, point, escrowReservationOwner, "retired-ruling-input:"+point).Scan(&reserved); err != nil {
		return err
	}
	if reserved {
		return ErrRenewalSponsorUnavailable
	}
	tag, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor, command_id, digest, status, result)
		VALUES($1,$2,$3,202,$4) ON CONFLICT DO NOTHING`, escrowReservationOwner, "renewal-sponsor-input:"+point, market.RulingDigest(*d.EscrowBatchConsent()), []byte(`{}`))
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrRenewalSponsorUnavailable
	}
	return tx.Commit(ctx)
}

// SaveDisputeRefreshRegistration holds the returned ID until SQL records it or
// its save deadline expires. An unsuccessful write may have committed.
func (s *Store) SaveDisputeRefreshRegistration(ctx context.Context, t wire.Trade, d market.TradeDetails, started RefreshAttempt, intentID string) error {
	if started.Owner == "" || started.IntentID != "" || intentID == "" {
		return errors.New("missing escrow registration attempt or receipt")
	}
	// A late Ark reply still needs time to reach SQL. Preserve a longer batch
	// budget and give persistence its own deadline without extending signing.
	deadline := time.Now().Add(30 * time.Second)
	if batchDeadline, ok := ctx.Deadline(); ok && batchDeadline.After(deadline) {
		deadline = batchDeadline
	}
	ctx, cancel := context.WithDeadline(context.WithoutCancel(ctx), deadline)
	defer cancel()

	registered := started
	registered.IntentID = intentID
	return s.saveRefreshCheckpoint(ctx, t, d, &started, registered)
}

func (s *Store) BindDisputeRefreshBatch(ctx context.Context, t wire.Trade, d market.TradeDetails, registered RefreshAttempt, commitment, leaf string) (RefreshAttempt, error) {
	if registered.Owner == "" || registered.IntentID == "" || registered.Commitment != "" || registered.Leaf != "" || registered.SignaturesReleased || commitment == "" || leaf == "" {
		return RefreshAttempt{}, errors.New("missing escrow registration receipt or batch")
	}
	batch := registered
	batch.Commitment, batch.Leaf, batch.Owner = commitment, leaf, rand.Text()
	if batch.RecoverAt != 0 {
		batch.RecoverAt = time.Now().Add(RefreshTimeout).Unix()
	}
	return batch, s.saveRefreshCheckpoint(ctx, t, d, &registered, batch)
}

// Mark the candidate irreversible before releasing any private signature
// share. A crash after this write can only lead to observation of this batch.
func (s *Store) ReleaseRefreshSignatures(ctx context.Context, t wire.Trade, d market.TradeDetails, batch RefreshAttempt) error {
	if batch.Owner == "" || batch.IntentID == "" || batch.Commitment == "" || batch.Leaf == "" || batch.SignaturesReleased || batch.Stopped {
		return errors.New("missing escrow signing checkpoint")
	}
	sent := batch
	sent.SignaturesReleased, sent.Owner = true, rand.Text()
	return s.saveRefreshCheckpoint(ctx, t, d, &batch, sent)
}

// Reconcile an uncertain write before allowing any Ark effect. Only this
// worker's exact checkpoint permits it to register or release signing nonces.
// Repeated persistence of the same received intent ID is harmless.
func (s *Store) saveRefreshCheckpoint(ctx context.Context, t wire.Trade, d market.TradeDetails, previous *RefreshAttempt, next RefreshAttempt) error {
	after, err := json.Marshal(next)
	if err != nil {
		return err
	}
	var before []byte
	if previous != nil {
		if before, err = json.Marshal(previous); err != nil {
			return err
		}
	}
	id, digest := escrowRenewalID(t, d), market.RulingDigest(*d.EscrowBatchConsent())
	write := func(attempt context.Context) error {
		if previous == nil {
			return s.insertDisputeRefresh(attempt, t, d, next.Signed, after)
		}
		tag, err := s.Pool.Exec(attempt, `UPDATE arket_v1.commands SET result=$4 WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202 AND result=$5`, d.Arbiter, id, digest, after, before)
		if err == nil && tag.RowsAffected() != 1 {
			return errors.New("escrow renewal checkpoint changed")
		}
		return err
	}
	var failed error
	for ctx.Err() == nil {
		if failed == nil {
			attempt, cancel := context.WithTimeout(ctx, 3*time.Second)
			failed = write(attempt)
			cancel()
			if failed == nil {
				return nil
			}
		}

		var raw []byte
		read, cancel := context.WithTimeout(ctx, 3*time.Second)
		err := s.Pool.QueryRow(read, `SELECT result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202`,
			d.Arbiter, id, digest).Scan(&raw)
		cancel()
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			return failed
		case err != nil:
			// Wait for a definitive read before trying another write.
		case bytes.Equal(raw, after):
			return nil
		case previous != nil && bytes.Equal(raw, before):
			failed = nil
		default:
			return errors.New("escrow renewal checkpoint changed")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
	return ctx.Err()
}

func (s *Store) FinishEscrowBatch(ctx context.Context, tradeID string, source market.TradeDetails, commitment, leaf string, locks []market.Lock, proof *market.DisputeRefreshProof, expiry int64) (wire.Trade, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return wire.Trade{}, err
	}
	defer tx.Rollback(ctx)
	current, err := scanTrade(tx.QueryRow(ctx, `SELECT `+tradeColumns+` FROM arket_v1.trades WHERE id=$1 FOR UPDATE`, tradeID))
	if err != nil {
		return wire.Trade{}, err
	}
	d, err := market.ReadDetails(current)
	if err != nil {
		return wire.Trade{}, err
	}
	withdrawal := source.Outcome == "withdrawal"
	// Concurrent reviewers can observe the same retired inputs and replacement
	// before either commits. Return the first receipt without advancing twice.
	latest := d.RefreshProof
	if source.Dispute == nil {
		latest = d.ReadinessProof
		if n := len(d.RenewalHistory); n > 0 {
			latest = &d.RenewalHistory[n-1].Proof
		}
	}
	if withdrawal && current.State == "withdrawn" || proof != nil && latest != nil && d.Generation == source.Generation &&
		latest.CommitmentTxid == commitment && slices.Equal(d.Locks, locks) {
		return current, nil
	}
	accepted := !withdrawal && d.Renewal != nil && market.AcceptedRulingRenewal(current, d, d.Renewal.Command.Actor)
	quiet := market.QuietEscrow(current, d) && market.QuietEscrow(current, source)
	validState := quiet && proof != nil || !withdrawal && (current.State == "disputed" && d.Executor == "" || accepted) && proof != nil ||
		withdrawal && current.State == "withdrawing" && d.Outcome == "withdrawal" && d.Released == nil
	consent := d.EscrowBatchConsent()
	early := source.Outcome == "early_refund"
	originalLocks := d.Locks
	if early && d.EarlyCancellation != nil && source.ReleaseConsent != nil {
		actor := source.ReleaseConsent.Command.Actor
		leg := d.EarlyCancellation.Returns[actor]
		if leg.Batch && leg.Observed == leaf {
			return current, nil
		}
		plan, e := market.EarlyReturnPlan(current, d, actor)
		validState = e == nil && current.State == "refunding" && leg.Batch && leg.Observed == "" && leg.Preparation == nil
		originalLocks = plan.Locks
		consent = plan.ReleaseConsent
	}
	if !validState || consent == nil || !withdrawal && !early && (len(d.Locks) != market.EscrowLockCount || len(locks) != market.EscrowLockCount || !slices.Equal(locks, proof.Locks)) || d.Generation != source.Generation || !slices.Equal(originalLocks, source.Locks) ||
		market.RulingDigest(*consent) != market.RulingDigest(*source.EscrowBatchConsent()) {
		return wire.Trade{}, errors.New("escrow changed before batch completion")
	}
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.commands SET status=200 WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202 AND convert_from(result,'UTF8')::jsonb->>'Commitment'=$4 AND convert_from(result,'UTF8')::jsonb->>'Leaf'=$5`, d.Arbiter, escrowRenewalID(current, source), market.RulingDigest(*consent), commitment, leaf)
	if err != nil {
		return wire.Trade{}, err
	}
	if tag.RowsAffected() != 1 {
		return wire.Trade{}, errors.New("observed batch differs from saved renewal")
	}
	if early {
		market.ObserveEarlyReturn(&current, &d, consent.Command.Actor, leaf)
	} else if quiet {
		if current.State == "cancelling" {
			d.RetiredCancellation, d.Cancellation = d.Cancellation, nil
			current.State = wire.TradeState(d.CancellationState)
			d.CancellationState = ""
		}
		if d.ReadinessProof == nil {
			d.ReadinessProof = proof
			d.ReadinessRenewal = consent
		} else {
			d.RenewalHistory = append(d.RenewalHistory, market.EscrowRenewalRecord{Consent: *consent, Proof: *proof})
		}
		d.Locks, d.Payout = locks, nil
		market.SetEscrowFollowUp(&d, expiry)
	} else if withdrawal {
		current.State = "withdrawn"
	} else {
		if accepted {
			prior := d.RulingConsents[consent.Command.Actor]
			d.PriorRulingConsent, d.PriorRulingSelection = &prior, d.RulingSelection
			d.RulingConsents, d.RulingSelection, d.Released = nil, nil, nil
			d.Executor = ""
			current.State = "disputed"
		}
		if d.Ruling != nil {
			if accepted || d.PriorRulingConsent == nil {
				d.PriorRuling = d.Ruling
			}
			d.Ruling = nil
		}
		// The original dispute proof names its opening, not the participant
		// who later authorized a change of signer. Retain only those changes.
		if consent.Command.Action == "renew_escrow" && d.Locks[0].Signer != locks[0].Signer {
			d.DisputeRotations = append(d.DisputeRotations, *consent)
		}
		d.Locks, d.RefreshProof = locks, proof
		market.SetEscrowFollowUp(&d, expiry)
	}
	market.PutDetails(&current, d)
	updated, err := scanTrade(tx.QueryRow(ctx, `UPDATE arket_v1.trades SET details=$2,state=$3,revision=revision+1 WHERE id=$1 RETURNING `+tradeColumns, tradeID, current.Details, current.State))
	if err != nil {
		return wire.Trade{}, err
	}
	if withdrawal || early {
		if err = applyStandingWindowOutcomes(ctx, tx, updated); err != nil {
			return wire.Trade{}, err
		}
	}
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(186202)`); err != nil {
		return wire.Trade{}, err
	}
	audience := []string{updated.Maker}
	if updated.Taker != nil {
		audience = append(audience, *updated.Taker)
	}
	var sequence string
	var at time.Time
	if err = tx.QueryRow(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at,actor,action,command_id,state) VALUES ('trade_changed',$1,$2,$3,clock_timestamp(),$4,'review',$5,$6) RETURNING seq::text,occurred_at`, updated.Id, updated.Revision, audience, d.Arbiter, commitment, updated.State).Scan(&sequence, &at); err != nil {
		return wire.Trade{}, err
	}
	stamp := at.UTC().Format(time.RFC3339Nano)
	updated.EventAt = &stamp
	updated.EventSeq = &sequence
	if _, err = tx.Exec(ctx, `SELECT pg_notify('arket_v1_events',array_to_string($1::text[],' '))`, audience); err != nil {
		return wire.Trade{}, err
	}
	return updated, tx.Commit(ctx)
}
