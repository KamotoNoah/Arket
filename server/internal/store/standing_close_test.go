package store

import (
	"errors"
	"strings"
	"testing"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestStandingWindowCloseReceipt(t *testing.T) {
	s := standingTestStore(t)
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	const trade, actor = "standing-close-fixture", "standing-close-persona"
	key := strings.Repeat("c", 64)
	tx, err := s.Pool.Begin(ctx)
	must(err)
	defer tx.Rollback(ctx)
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details) VALUES ($1,'completed','buyer',$2,$3,'EUR',1000,$4,true,'{}')`, trade, actor, market.MinPrincipal, market.PolicyID)
	must(err)
	first := wire.TradeCommand{TradeId: trade, Actor: actor, ExpectedRevision: "1", CommandId: "open", Action: "funding", Payload: `{"operation":"` + strings.Repeat("d", 64) + `","standing":{"sender":"fixture","box":"sealed"}}`}
	proofOpen := market.StandingWindowProof{Key: key, Purpose: "open", Initial: &market.StandingPresentation{New: true}}
	match := first
	match.Action = "match"
	if _, err := reserveStandingWindow(ctx, tx, match, proofOpen, false); !errors.Is(err, errStandingWindow) {
		t.Fatalf("funded match without preparation was not refused: %v", err)
	}
	_, err = reserveStandingWindow(ctx, tx, first, proofOpen, false)
	must(err)
	must(finishStandingWindowTrade(ctx, tx, key, trade, actor, standingEarn))
	must(tx.Commit(ctx))
	defer s.Pool.Exec(ctx, `DELETE FROM arket_v1.commands WHERE actor='standing-close-persona'; DELETE FROM arket_v1.standing_window_trades WHERE trade_id='standing-close-fixture'; DELETE FROM arket_v1.trades WHERE id='standing-close-fixture'; DELETE FROM arket_v1.standing_windows WHERE window_key=repeat('c',64)`)

	claim := wire.TradeCommand{TradeId: trade, Actor: actor, ExpectedRevision: "1", CommandId: "close", Action: "standing", Payload: `{"count":1,"blinded":"ab"}`}
	proof := market.StandingWindowProof{Key: key, Purpose: "close"}
	archive := wire.CoordinatorRecovery{Account: actor, TradeId: trade, OperationId: claim.CommandId, Phase: "standing"}
	calls := 0
	sign := func(count int, blind []byte) ([]byte, error) {
		calls++
		if count != 1 || len(blind) != 1 || blind[0] != 0xab {
			t.Fatal("different blinded request reached issuer")
		}
		if calls == 1 {
			return nil, errors.New("issuer unavailable")
		}
		return []byte{0xcd}, nil
	}
	stale := claim
	stale.Payload = `{"count":1,"blinded":"ab","standingRevision":"0"}`
	refused, err := s.Standing(ctx, stale, proof, archive, sign)
	must(err)
	if refused.Status != 409 || calls != 0 {
		t.Fatalf("stale claim reached issuer: status %d, calls %d", refused.Status, calls)
	}
	claim.Payload = `{"count":1,"blinded":"ab","standingRevision":"1"}`
	failed, err := s.Standing(ctx, claim, proof, archive, sign)
	must(err)
	if failed.Status != 409 {
		t.Fatalf("failed signing returned %d", failed.Status)
	}
	closed, err := s.Standing(ctx, claim, proof, archive, sign)
	must(err)
	// A second device can generate a different blind after observing the
	// same count. It cannot obtain an extra pass, or overwrite the receipt
	// the first device needs to recover after its response was lost.
	second := claim
	second.CommandId = "competing-device"
	second.Payload = `{"count":1,"blinded":"ef"}`
	competingArchive := archive
	competingArchive.OperationId = second.CommandId
	competing, err := s.Standing(ctx, second, proof, competingArchive, sign)
	must(err)
	if competing.Status != 409 {
		t.Fatalf("competing blind returned %d", competing.Status)
	}
	replay, err := s.Standing(ctx, claim, proof, archive, sign)
	must(err)
	var account, id string
	must(s.Pool.QueryRow(ctx, `SELECT close_account,close_archive FROM arket_v1.standing_windows WHERE window_key=$1`, key).Scan(&account, &id))
	if account != actor || id != market.RecoveryID(archive) {
		t.Fatal("competing or replayed claim changed the original recovery binding")
	}
	if closed.Status != 200 || replay.Status != 200 || string(closed.Body) != string(replay.Body) || calls != 2 {
		t.Fatalf("closure did not replay exactly: statuses %d %d, signer calls %d", closed.Status, replay.Status, calls)
	}
}
