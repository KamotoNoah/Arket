package store

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const escrowReservationOwner = "escrow-reservation"

func retiredOperation(operation string) string { return "retired-operation:" + operation }
func retiredRulingInput(point string) string   { return "retired-ruling-input:" + point }
func renewalSponsorInput(point string) string  { return "renewal-sponsor-input:" + point }

// All participants acquire each outpoint once, in byte order. Trade changes
// wait inside their transaction. Renewal already holds the trade row and must
// be able to back off. A writer holds session locks through the external call.
func orderedInputs(points []string) []string {
	slices.Sort(points)
	return slices.Compact(points)
}

const inputLockOrder = ` FROM unnest($1::text[]) point ORDER BY point COLLATE "C"`

func tryLockInputs(ctx context.Context, tx pgx.Tx, points []string) (bool, error) {
	for _, point := range points {
		var acquired bool
		if err := tx.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,2))`, point).Scan(&acquired); err != nil || !acquired {
			return false, err
		}
	}
	return true, nil
}

type inputClaims struct {
	trade, writer, sponsor, retired bool
}

// Always a separate statement AFTER acquiring the locks. A competing claim
// may have committed during the wait. A trade or renewal must see all exact
// overlaps. Dispatch checks its account's writers, except this same operation,
// and can use its own trade reservation only in the exact generation.
// An older dispatch with unknown inputs blocks only its own account.
func readInputClaims(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, points []string, account string, dispatch *wire.WriterCommand) (inputClaims, error) {
	sponsors, retired := make([]string, len(points)), make([]string, len(points))
	for index, point := range points {
		sponsors[index], retired[index] = renewalSponsorInput(point), retiredRulingInput(point)
	}
	args := pgx.NamedArgs{
		"points": points, "owner": escrowReservationOwner, "sponsors": sponsors, "retired": retired,
		"account": nil, "writer": nil, "operation": nil, "trade": nil, "generation": nil,
	}
	if account != "" {
		args["account"] = account
	}
	if dispatch != nil {
		args["account"] = dispatch.Key
		args["writer"], args["operation"] = market.WriterKey(*dispatch), dispatch.OperationId
		if dispatch.Scope != nil {
			args["trade"], args["generation"] = dispatch.Scope.TradeId, dispatch.Scope.Generation
		}
	}
	var claims inputClaims
	err := q.QueryRow(ctx, `SELECT
        EXISTS(SELECT 1 FROM arket_v1.trade_bitcoin_inputs WHERE point=ANY(@points::text[])
            AND (@trade::text IS NULL OR (trade_id,generation,operation_id)<>(@trade,@generation,@operation))),
        EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE NOT completed
            AND (input_points && @points::text[] OR dispatched AND cardinality(input_points)=0 AND (account_key=@account OR key=@account))
            AND (@writer::text IS NULL OR (account_key=@account OR key=@account) AND (key,operation_id)<>(@writer,@operation))),
        EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=@owner AND command_id=ANY(@sponsors::text[])),
        EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=@owner AND command_id=ANY(@retired::text[]))`,
		args).Scan(&claims.trade, &claims.writer, &claims.sponsor, &claims.retired)
	return claims, err
}

// Recovery can finish pairing while the seller is offline. Reserve the
// publication bond and wallet inputs spent by the signed checkpoints.
func reserveSellerPairing(ctx context.Context, tx pgx.Tx, trade string, next wire.Trade) (bool, error) {
	d, err := market.ReadDetails(next)
	if err != nil {
		return false, err
	}
	if d.Released == nil {
		return false, errors.New("missing seller pairing")
	}
	points := make([]string, 0, len(d.Released.CheckpointTxs))
	for _, encoded := range d.Released.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 {
			return false, errors.New("invalid seller input")
		}
		points = append(points, cp.UnsignedTx.TxIn[0].PreviousOutPoint.String())
	}
	op, err := market.ParsePSBT(d.Released.SignedArkTx)
	if err != nil {
		return false, err
	}
	return reserveTradeInputs(ctx, tx, trade, d.Generation, op.UnsignedTx.TxID(), "", points)
}

func reserveBitcoin(ctx context.Context, tx pgx.Tx, trade string, next wire.Trade) (bool, error) {
	d, err := market.ReadDetails(next)
	if err != nil {
		return false, err
	}
	if d.Bitcoin == nil {
		return false, errors.New("missing Bitcoin authorization")
	}
	parent, err := market.ParsePSBT(d.Bitcoin.Parent)
	if err != nil {
		return false, err
	}
	child, err := market.BitcoinTransaction(d.Bitcoin.Child)
	if err != nil {
		return false, err
	}
	if len(child.TxIn) == 0 {
		return false, errors.New("missing Bitcoin fee child input")
	}
	// The child's first input spends the parent's own anchor.
	points := make([]string, 0, len(parent.UnsignedTx.TxIn)+len(child.TxIn)-1)
	for _, input := range parent.UnsignedTx.TxIn {
		points = append(points, input.PreviousOutPoint.String())
	}
	for _, input := range child.TxIn[1:] {
		points = append(points, input.PreviousOutPoint.String())
	}
	return reserveTradeInputs(ctx, tx, trade, d.Generation, d.Bitcoin.Operation, d.Bitcoin.Wallet, points)
}

// Only a confirmed overlap returns false without an error. Use the writer's
// lock order, then read a fresh snapshot after any competing commit.
func reserveTradeInputs(ctx context.Context, tx pgx.Tx, trade, generation, operation, account string, points []string) (bool, error) {
	if len(points) == 0 {
		return false, errors.New("missing trade inputs")
	}
	points = orderedInputs(points)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(point,2))`+inputLockOrder, points); err != nil {
		return false, err
	}
	claims, err := readInputClaims(ctx, tx, points, account, nil)
	if err != nil {
		return false, err
	}
	if claims.trade || claims.writer || claims.sponsor {
		return false, nil
	}
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.trade_bitcoin_inputs(point,trade_id,generation,operation_id) SELECT point,$2,$3,$4 FROM unnest($1::text[]) point`, points, trade, generation, operation)
	if err != nil {
		return false, err
	}
	if tag.RowsAffected() != int64(len(points)) {
		return false, errors.New("incomplete trade input reservation")
	}
	return true, nil
}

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
	points = orderedInputs(points)
	if acquired, err = tryLockInputs(ctx, tx, points); err != nil || !acquired {
		return false, err
	}
	claims, err := readInputClaims(ctx, tx, points, "", nil)
	if err != nil || claims.trade || claims.writer {
		return false, err
	}
	// Even a completed phase proves this exact payout was already attempted.
	var attempted bool
	if err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE operation_id=$1)`, operation).Scan(&attempted); err != nil || attempted {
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

func rulingRetirementReceipts(operation string, points []string) []string {
	receipts := []string{retiredOperation(operation)}
	for _, point := range points {
		receipts = append(receipts, retiredRulingInput(point))
	}
	return receipts
}

var ErrRenewalSponsorUnavailable = errors.New("renewal sponsor is unavailable")

func reserveRenewalSponsor(ctx context.Context, tx pgx.Tx, signed market.DisputeRefresh, digest string) error {
	input, _, err := signed.SponsorInput()
	if err != nil {
		return err
	}
	point := input.String()
	points := []string{point}
	acquired, err := tryLockInputs(ctx, tx, points)
	if err != nil {
		return err
	}
	if !acquired {
		// Contention alone cannot permanently retire a signed approval.
		return errors.New("renewal sponsor is in use")
	}
	claims, err := readInputClaims(ctx, tx, points, "", nil)
	if err != nil {
		return err
	}
	if claims.trade || claims.writer || claims.retired || claims.sponsor {
		return ErrRenewalSponsorUnavailable
	}
	tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.commands(actor, command_id, digest, status, result)
		VALUES($1,$2,$3,202,$4) ON CONFLICT DO NOTHING`, escrowReservationOwner, renewalSponsorInput(point), digest, []byte(`{}`))
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return ErrRenewalSponsorUnavailable
	}
	return nil
}

func releaseRenewalSponsor(ctx context.Context, tx pgx.Tx, signed market.DisputeRefresh, digest string) error {
	input, _, err := signed.SponsorInput()
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND digest=$3 AND status=202`,
		escrowReservationOwner, renewalSponsorInput(input.String()), digest)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("renewal sponsor reservation changed")
	}
	return nil
}

type writerInputGuard struct {
	conn   *pgxpool.Conn
	points []string
}

func (guard *writerInputGuard) admit(ctx context.Context, c wire.WriterCommand, inputs []string) (*wire.Failure, error) {
	if c.Action == "receipt" {
		return nil, nil
	}
	// Intermediate batch phases inherit the exact original intent's inputs.
	if len(inputs) == 0 && c.Phase != "submit" {
		err := guard.conn.QueryRow(ctx, `SELECT input_points FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='submit'`, market.WriterKey(c), c.OperationId).Scan(&inputs)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return nil, err
		}
	}
	inputs = orderedInputs(slices.Clone(inputs))
	if len(inputs) > 100 {
		return nil, errors.New("financial input set exceeds its bound")
	}
	for _, point := range inputs {
		pos := strings.IndexByte(point, ':')
		if pos != 64 || !market.ValidKey(point[:pos]) {
			return nil, errors.New("invalid financial input")
		}
		index, e := strconv.ParseUint(point[pos+1:], 10, 32)
		if e != nil || strconv.FormatUint(index, 10) != point[pos+1:] {
			return nil, errors.New("invalid financial input index")
		}
	}
	if len(inputs) == 0 {
		return nil, nil
	}
	if _, err := guard.conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended(point,2))`+inputLockOrder, inputs); err != nil {
		// A cancelled statement may have acquired a subset of the locks.
		_ = guard.conn.Conn().Close(context.Background())
		return nil, err
	}
	guard.points = inputs
	claims, err := readInputClaims(ctx, guard.conn, inputs, "", &c)
	if err != nil {
		return nil, err
	}
	switch {
	case claims.trade:
		return &wire.Failure{Code: "bitcoin_authorized", Message: "Another trade already reserved these inputs. Resume its saved transaction."}, nil
	case claims.sponsor || claims.retired:
		return &wire.Failure{Code: "ruling_renewed", Message: "The original escrow is reserved for renewal."}, nil
	case claims.writer:
		return &wire.Failure{Code: "financial_inputs_reserved", Message: "These inputs belong to another unresolved operation. Unrelated funds remain available."}, nil
	}
	return nil, nil
}

func (guard *writerInputGuard) release() {
	if len(guard.points) == 0 {
		return
	}
	cleanup, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := guard.conn.Exec(cleanup, `SELECT pg_advisory_unlock(hashtextextended(point,2)) FROM unnest($1::text[]) point`, guard.points); err != nil {
		_ = guard.conn.Conn().Close(cleanup)
	}
}

func recordWriterInputs(ctx context.Context, tx pgx.Tx, c wire.WriterCommand, inputs []string) error {
	_, err := tx.Exec(ctx, `UPDATE arket_v1.writer_operations SET input_points=$4,account_key=$5 WHERE key=$1 AND operation_id=$2 AND phase=$3`, market.WriterKey(c), c.OperationId, c.Phase, inputs, c.Key)
	return err
}
