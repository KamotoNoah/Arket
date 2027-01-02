package store

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
)

// Return the maker's own signed consent only after a sibling sale settles.
// A restored wallet can check the exact input without local activation history.
// The lookup proof and raw parent transactions never leave the grant.
func (s *Store) SaleApprovalStatus(ctx context.Context, actors []string, id, bond string) (wire.SaleApprovalStatus, error) {
	var out wire.SaleApprovalStatus
	var status int
	var data []byte
	trade, err := scanTrade(s.Pool.QueryRow(ctx, `SELECT `+tradeColumns+`,coalesce(g.status,0),g.result
		FROM arket_v1.trades t LEFT JOIN arket_v1.commands g
		ON g.actor=$3 AND g.command_id=$4 AND g.digest=t.id
		WHERE t.id=$1 AND t.maker=ANY($2) AND t.maker_role='seller'`,
		id, actors, escrowReservationOwner, "offline-pairing:"+bond), &status, &data)
	if err != nil {
		return out, err
	}
	out.Trade = trade
	d, err := market.ReadDetails(trade)
	if err != nil || !market.CanActivateSale(trade, d, time.Now().Unix()) || d.Locks[0].Txid != bond {
		return out, err
	}
	out.Pending = status == 202 && string(data) == "{}"
	if status == 200 {
		if source, consent, e := saleSource(data); e == nil {
			out.SpentBy, _, err = observedSaleSpend(ctx, s.Pool, id, salePoint(bond, source), "")
			if out.SpentBy != "" {
				out.Pending, out.SpentConsent = true, consent
			}
		}
	}
	return out, err
}

func saleSource(data []byte) (market.SaleSource, *wire.SignedTradeCommand, error) {
	var grant struct{ Consent wire.SignedTradeCommand }
	if json.Unmarshal(data, &grant) != nil {
		return market.SaleSource{}, nil, errors.New("invalid private sale approval")
	}
	source, err := market.ApprovedSaleSource(grant.Consent)
	return source, &grant.Consent, err
}

func salePoint(bond string, source market.SaleSource) string {
	if source.Txid == "" {
		return bond + ":1"
	}
	return source.Txid + ":" + strconv.FormatUint(uint64(source.Vout), 10)
}

// The reservation survives settlement. Require the same trade generation and
// the exact observed automatic pairing. A late joint return spends the same
// publication output without recording a match. Only FinishJointReturn stores
// its signed take, after observing the refund. Also exclude any
// replacement already claimed, including the same outpoint under a new grant.
func observedSaleSpend(ctx context.Context, q rowQuerier, id, point, replacement string) (string, bool, error) {
	var operation string
	var reserved bool
	err := q.QueryRow(ctx, `SELECT i.operation_id,
		$3<>'' AND EXISTS (SELECT FROM arket_v1.trade_bitcoin_inputs WHERE point=$3)
		FROM arket_v1.trade_bitcoin_inputs i
		JOIN arket_v1.trades t ON t.id=i.trade_id
		WHERE i.point=$1 AND t.id<>$2 AND t.maker_role='seller'
		AND t.details::jsonb->>'generation'=i.generation
		AND ((t.taker IS NOT NULL AND t.details::jsonb->>'makerBondPaired'='true'
			AND t.details::jsonb#>>'{offlinePairing,operation}'=i.operation_id)
		OR (t.taker IS NULL AND t.state='withdrawn' AND t.details::jsonb#>>'{offlinePairing,joint}'='true'
			AND i.point=(t.details::jsonb#>>'{locks,0,txid}')||':1'
			AND t.details::jsonb#>>'{jointReturn,take,command,trade_id}'=t.id
			AND (t.details::jsonb#>>'{jointReturn,take,command,payload}')::jsonb->>'operation'=i.operation_id))`,
		point, id, replacement).Scan(&operation, &reserved)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	return operation, reserved, err
}

// Only the coordinator needs the sale outpoint before match. Read it with
// the listing so even a late approval needs just one Ark funding snapshot.
func (s *Store) MatchOffer(ctx context.Context, id string) (wire.Trade, market.SaleSource, error) {
	var status int
	var data []byte
	t, err := scanTrade(s.Pool.QueryRow(ctx, `SELECT `+tradeColumns+`, coalesce(g.status,0),g.result
		FROM arket_v1.trades t LEFT JOIN arket_v1.commands g
		ON g.actor=$2 AND g.digest=t.id AND g.command_id=CASE WHEN t.state='listed' AND t.maker_role='seller'
			THEN 'offline-pairing:' || (t.details::jsonb#>>'{locks,0,txid}') END
		WHERE t.id=$1`, id, escrowReservationOwner), &status, &data)
	if err != nil || status == 0 {
		return t, market.SaleSource{}, err
	}
	if status == 202 {
		return t, market.SaleSource{Pending: true}, nil
	}
	if status != 200 {
		return t, market.SaleSource{}, errors.New("invalid private sale approval")
	}
	source, _, err := saleSource(data)
	return t, source, err
}

func reserveOfflinePairing(ctx context.Context, tx pgx.Tx, next wire.Trade, preparation *WriterPreparation) error {
	d, err := market.ReadDetails(next)
	if err != nil || d.OfflinePairing == nil {
		return err
	}
	// Only a seller can leave its approval pending. A missing row is
	// never interpreted as an invitation to replace a lost or spent grant.
	status, data := 202, []byte(`{}`)
	if preparation.OfflineGrant != nil {
		status = 200
		data, err = json.Marshal(preparation.OfflineGrant)
		if err != nil {
			return err
		}
	} else if next.MakerRole != "seller" {
		return errors.New("missing buyer grant")
	}
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,$4,$5)`,
		escrowReservationOwner, "offline-pairing:"+preparation.Command.OperationId, next.Id, status, data)
	return err
}

// The same receipt and trade locks serialize activation with retries,
// matching and withdrawal. This private approval changes no public terms.
func activateSale(ctx context.Context, tx pgx.Tx, current wire.Trade, d market.TradeDetails, c wire.TradeCommand, now int64) (Result, error) {
	grant, spentBy, ok := market.SaleActivation(current, d, c, now)
	if !ok {
		return result(409, wire.Failure{Code: "trade_state", Message: "This offer can no longer approve sale funds."}), nil
	}
	data, err := json.Marshal(grant)
	if err != nil {
		return Result{}, err
	}
	bond := d.Locks[0].Txid
	status, previous := 202, []byte("{}")
	if spentBy != "" {
		// Compare exact outpoints, even if the old parent was implicit.
		// A new signature over the same spent coin is never a replacement.
		status = 200
		err = tx.QueryRow(ctx, `SELECT result FROM arket_v1.commands
			WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=200`,
			escrowReservationOwner, "offline-pairing:"+bond, current.Id).Scan(&previous)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return Result{}, err
		}
		source, _, oldErr := saleSource(previous)
		next, nextErr := market.ApprovedSaleSource(grant.Consent)
		var operation string
		var reserved bool
		if err == nil && oldErr == nil && nextErr == nil {
			operation, reserved, err = observedSaleSpend(ctx, tx, current.Id, salePoint(bond, source), salePoint(bond, next))
			if err != nil {
				return Result{}, err
			}
		}
		if operation != spentBy {
			return result(409, wire.Failure{Code: "sale_already_approved", Message: "Refresh the sale before approving new funds."}), nil
		}
		if reserved {
			return result(409, wire.Failure{Code: "sale_input_reserved", Message: "Another trade already claimed these sale funds."}), nil
		}
	}
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.commands SET status=200,result=$4
		WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=$5 AND result=$6`,
		escrowReservationOwner, "offline-pairing:"+bond, current.Id, data, status, previous)
	if err != nil {
		return Result{}, err
	}
	if tag.RowsAffected() != 1 {
		return result(409, wire.Failure{Code: "sale_already_approved", Message: "This offer already has a sale approval."}), nil
	}
	return result(200, wire.Receipt{CommandId: c.CommandId, Trade: current}), nil
}

// Activation is the only transition that changes a grant at the same
// listing revision. Roll the match back and observe that new output once.
var ErrSaleActivated = errors.New("sale activated during take observation")

func claimOfflinePairing(ctx context.Context, tx pgx.Tx, current wire.Trade, d market.TradeDetails, observed market.SaleSource) (*market.OfflineGrant, error) {
	var data []byte
	var status int
	err := tx.QueryRow(ctx, `DELETE FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 RETURNING status,result`,
		escrowReservationOwner, "offline-pairing:"+d.Locks[0].Txid, current.Id).Scan(&status, &data)
	if err != nil {
		return nil, err
	}
	if status == 202 && string(data) == "{}" && current.MakerRole == "seller" && observed.Pending {
		return nil, nil
	}
	var grant market.OfflineGrant
	if status != 200 || json.Unmarshal(data, &grant) != nil {
		return nil, errors.New("invalid private pairing grant")
	}
	if current.MakerRole == "seller" {
		source, err := market.ApprovedSaleSource(grant.Consent)
		if err != nil {
			return nil, err
		}
		if source != observed {
			return nil, ErrSaleActivated
		}
	}
	return &grant, nil
}

func discardOfflinePairing(ctx context.Context, tx pgx.Tx, t wire.Trade, d market.TradeDetails) error {
	if d.OfflinePairing == nil || len(d.Locks) != 1 {
		return nil
	}
	_, err := tx.Exec(ctx, `DELETE FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3`,
		escrowReservationOwner, "offline-pairing:"+d.Locks[0].Txid, t.Id)
	return err
}
