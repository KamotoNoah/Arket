package store

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/bitcoin"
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
func readInputClaims(ctx context.Context, q rowQuerier, points []string, dispatch *wire.WriterCommand) (inputClaims, error) {
	sponsors, retired := make([]string, len(points)), make([]string, len(points))
	for index, point := range points {
		sponsors[index], retired[index] = renewalSponsorInput(point), retiredRulingInput(point)
	}
	args := pgx.NamedArgs{
		"points": points, "owner": escrowReservationOwner, "sponsors": sponsors, "retired": retired,
		"account": nil, "writer": nil, "operation": nil, "trade": nil, "generation": nil,
	}
	if dispatch != nil {
		args["account"] = dispatch.Key
		args["writer"], args["operation"] = market.WriterKey(*dispatch), dispatch.OperationId
		args["trade"], args["generation"] = dispatch.Scope.TradeId, dispatch.Scope.Generation
	}
	var claims inputClaims
	err := q.QueryRow(ctx, `SELECT
        EXISTS(SELECT 1 FROM arket_v1.trade_bitcoin_inputs WHERE point=ANY(@points::text[])
            AND (@trade::text IS NULL OR (trade_id,generation,operation_id)<>(@trade,@generation,@operation))),
        EXISTS(SELECT 1 FROM arket_v1.writer_operations WHERE NOT completed
            AND input_points && @points::text[]
            AND (@writer::text IS NULL OR account_key=@account AND (key,operation_id)<>(@writer,@operation))),
        EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=@owner AND command_id=ANY(@sponsors::text[])),
        EXISTS(SELECT 1 FROM arket_v1.commands WHERE actor=@owner AND command_id=ANY(@retired::text[]))`,
		args).Scan(&claims.trade, &claims.writer, &claims.sponsor, &claims.retired)
	return claims, err
}

// Recovery can finish pairing while the maker is offline. Reserve the
// publication bond and wallet inputs spent by the signed checkpoints.
func reservePairingInputs(ctx context.Context, tx pgx.Tx, trade string, next wire.Trade) (bool, error) {
	d, err := market.ReadDetails(next)
	if err != nil {
		return false, err
	}
	if d.Released == nil {
		return false, errors.New("missing maker pairing")
	}
	points, err := pairingPoints(d.Released)
	if err != nil {
		return false, err
	}
	op, err := market.ParsePSBT(d.Released.SignedArkTx)
	if err != nil {
		return false, err
	}
	return reserveTradeInputs(ctx, tx, trade, d.Generation, op.UnsignedTx.TxID(), points)
}

func pairingPoints(spend *market.Submission) ([]string, error) {
	points := make([]string, 0, len(spend.CheckpointTxs))
	for _, encoded := range spend.CheckpointTxs {
		cp, err := market.ParsePSBT(encoded)
		if err != nil || len(cp.Inputs) != 1 {
			return nil, errors.New("invalid pairing input")
		}
		points = append(points, cp.UnsignedTx.TxIn[0].PreviousOutPoint.String())
	}
	return points, nil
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
	child, err := bitcoin.DecodeTransaction(d.Bitcoin.Child)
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
	return reserveTradeInputs(ctx, tx, trade, d.Generation, d.Bitcoin.Operation, points)
}

// Only a confirmed overlap returns false without an error. Use the writer's
// lock order, then read a fresh snapshot after any competing commit.
func reserveTradeInputs(ctx context.Context, tx pgx.Tx, trade, generation, operation string, points []string) (bool, error) {
	if len(points) == 0 {
		return false, errors.New("missing trade inputs")
	}
	points = orderedInputs(points)
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(point,2))`+inputLockOrder, points); err != nil {
		return false, err
	}
	claims, err := readInputClaims(ctx, tx, points, nil)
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

// An offline approval was admitted by the winning match. There is no
// pair_bond command to refuse. Keep the match, original outpoints and cap.
func retireOfflinePairing(ctx context.Context, conn *pgxpool.Conn, t wire.Trade, operation, timeoutSpend string) error {
	d, err := market.ReadDetails(t)
	if err != nil || t.State != "matched" || !d.OfflinePaired() ||
		d.OfflinePairing.Operation != operation || d.Outcome != "pairing" || d.MakerBondPaired ||
		d.Released == nil || d.PairingConsent == nil ||
		len(d.Locks) != market.EscrowLockCount || d.Locks[0].Role != "maker_bond" || d.Locks[0].Vout != 0 {
		return errors.New("invalid offline pairing retirement")
	}
	tx, err := conn.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// withApprovedSpend still holds the operation and bond. Back off if
	// there is a writer using the seller's approved sale output.
	count := 1
	if t.MakerRole == "seller" {
		count++
	} else if t.MakerRole != "buyer" || timeoutSpend == "" {
		return errors.New("buyer pairing requires a confirmed timeout")
	}
	points, err := pairingPoints(d.Released)
	if err != nil || len(points) != count || points[0] != d.Locks[0].Txid+":0" {
		return errors.New("offline pairing inputs differ")
	}
	if ok, err := tryLockInputs(ctx, tx, orderedInputs(points)); err != nil || !ok {
		return err
	}
	action, message := "fund_manually", "The approved sale funds were spent. Fund the sale manually."
	if timeoutSpend != "" {
		if !market.ValidKey(timeoutSpend) || timeoutSpend == operation ||
			time.Now().Unix() < max(d.FundingDeadline, d.LatestMatchAt+d.DirectFunding.FundingWindow) {
			return errors.New("invalid automatic pairing timeout")
		}
		action, message = "review", "The maker deposit has settled under the funding deadline."
	}
	refusal := result(409, wire.Failure{Code: "pairing_inputs", Message: message})
	ok, err := retirePairingWriter(ctx, tx, t.Id, d.Generation, operation, refusal, market.TradeDigest(d.PairingConsent.Command))
	if err != nil || !ok {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM arket_v1.trade_bitcoin_inputs
		WHERE trade_id=$1 AND generation=$2 AND operation_id=$3 AND point=ANY($4::text[])`,
		t.Id, d.Generation, operation, points)
	if err != nil || tag.RowsAffected() != int64(len(points)) {
		return errors.New("offline pairing reservations differ")
	}
	before := t.Details
	d.Outcome, d.Released, d.PairingConsent, d.OfflinePairing.Operation = "", nil, nil, ""
	market.PutDetails(&t, d)
	err = tx.QueryRow(ctx, `UPDATE arket_v1.trades SET details=$4,revision=revision+1
		WHERE id=$1 AND revision=$2 AND details=$3 AND state='matched'
		RETURNING revision::text`, t.Id, t.Revision, before, t.Details).Scan(&t.Revision)
	if err != nil {
		return err
	}
	if err := recordTradeChange(ctx, tx, t.State, &t, changeOrigin{actor: d.Arbiter, action: action}); err != nil {
		return err
	}
	return tx.Commit(ctx)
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
	claims, err := readInputClaims(ctx, tx, points, nil)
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
	claims, err := readInputClaims(ctx, tx, points, nil)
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
	inputs = orderedInputs(slices.Clone(inputs))
	if len(inputs) == 0 || len(inputs) > 100 {
		return nil, errors.New("expected one to 100 signed transaction inputs")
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
	if _, err := guard.conn.Exec(ctx, `SELECT pg_advisory_lock(hashtextextended(point,2))`+inputLockOrder, inputs); err != nil {
		// A cancelled statement may have acquired a subset of the locks.
		_ = guard.conn.Conn().Close(context.Background())
		return nil, err
	}
	guard.points = inputs
	claims, err := readInputClaims(ctx, guard.conn, inputs, &c)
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
