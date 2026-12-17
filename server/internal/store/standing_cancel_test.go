package store

import (
	"strings"
	"testing"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestStandingWindowWriterCancellation(t *testing.T) {
	s := standingTestStore(t)
	ctx := t.Context()
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	for i, name := range []string{"undispatched", "dispatched"} {
		digit := string(rune('a' + i))
		dispatched := i == 1
		t.Run(name, func(t *testing.T) {
			trade, actor, key := "standing-cancel-"+name, "standing-cancel-persona", strings.Repeat(digit, 63)+"c"
			operation := strings.Repeat("f", 64)
			command := wire.WriterCommand{Action: "cancel", CommandId: "cancel", Key: strings.Repeat("d", 64), Device: strings.Repeat("e", 64), ExpectedFence: "1", OperationId: operation, Phase: "submit", Digest: strings.Repeat("c", 64)}
			command.Scope = &struct {
				Actor      string `json:"actor"`
				Generation string `json:"generation"`
				TradeId    string `json:"trade_id"`
			}{Actor: actor, Generation: "standing-cancel-generation", TradeId: trade}
			writerKey := market.WriterKey(command)
			tx, err := s.Pool.Begin(ctx)
			must(err)
			defer tx.Rollback(ctx)
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture) VALUES($1,'draft','buyer',$2,15000,'EUR',1000,$3,true)`, trade, actor, market.PolicyID)
			must(err)
			must(openStandingWindow(ctx, tx, key, 4))
			_, err = admitStandingWindowTrade(ctx, tx, key, trade, actor, operation, writerKey)
			must(err)
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at) VALUES($1,$2,1,now()+interval '1 minute')`, writerKey, command.Device)
			must(err)
			if dispatched {
				_, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,account_key,input_points) VALUES($1,$2,'submit',$3,$4,ARRAY[$5::text])`, writerKey, operation, command.Digest, command.Key, operation+":0")
				must(err)
			}
			must(tx.Commit(ctx))
			defer func() {
				for _, q := range []string{`DELETE FROM arket_v1.writer_commands WHERE key=$1`, `DELETE FROM arket_v1.writer_operations WHERE key=$1`, `DELETE FROM arket_v1.wallet_writers WHERE key=$1`} {
					_, _ = s.Pool.Exec(ctx, q, writerKey)
				}
				_, _ = s.Pool.Exec(ctx, `DELETE FROM arket_v1.standing_window_trades WHERE trade_id=$1`, trade)
				_, _ = s.Pool.Exec(ctx, `DELETE FROM arket_v1.trades WHERE id=$1`, trade)
				_, _ = s.Pool.Exec(ctx, `DELETE FROM arket_v1.standing_windows WHERE window_key=$1`, key)
			}()
			wrong := command
			wrong.OperationId, wrong.CommandId = strings.Repeat("1", 64), "wrong"
			result, err := s.Writer(ctx, wrong)
			must(err)
			if result.Status != 409 {
				t.Fatal("cancelled another operation")
			}
			result, err = s.Writer(ctx, command)
			must(err)
			status, err := s.StandingStatus(ctx, trade, actor, key)
			must(err)
			want := 200
			if dispatched {
				want = 409
			}
			if result.Status != want || status == nil || status.Ready == dispatched || status.Count != 4 {
				t.Fatalf("cancellation status %d, standing %+v", result.Status, status)
			}
			if !dispatched {
				late := command
				late.Action = "dispatch"
				late.CommandId = "late"
				dispatch := TradeDispatch{StoredCoordinatorRecovery: wire.StoredCoordinatorRecovery{Recovery: wire.CoordinatorRecovery{Account: late.Key, Actor: actor, TradeId: trade, Generation: late.Scope.Generation, OperationId: operation, RequestDigest: late.Digest, Phase: "submit"}, Signature: "fixture"}, CheckTrade: func(wire.Trade, bool) error { t.Fatal("cancelled operation reached payout check"); return nil }}
				result, err := s.ExecuteWriter(ctx, late, dispatch, nil, nil, operation+":0")
				must(err)
				if result.Status != 409 {
					t.Fatalf("late dispatch returned %d after exact cancellation", result.Status)
				}
			}
		})
	}
}
