package store

import (
	"context"
	"os"
	"strings"
	"testing"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestStandingWindowWriterCancellation(t *testing.T) {
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires isolated PostgreSQL")
	}
	ctx := context.Background()
	s, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Pool.Close()
	must := func(e error) {
		t.Helper()
		if e != nil {
			t.Fatal(e)
		}
	}
	must(s.Migrate(ctx))
	for i, name := range []string{"undispatched", "dispatched", "not-authorized"} {
		digit := string(rune('a' + i))
		dispatched := i == 1
		authorized := i != 2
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
			active := ""
			if authorized {
				active = operation
			}
			_, err = tx.Exec(ctx, `INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at,active_operation) VALUES($1,$2,1,now()+interval '1 minute',$3)`, writerKey, command.Device, active)
			must(err)
			if authorized {
				_, err = tx.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,device,fence,dispatched) VALUES($1,$2,'submit',$3,$4,1,$5)`, writerKey, operation, command.Digest, command.Device, dispatched)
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
			result, err := s.Writer(ctx, command)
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
				result, err := s.Writer(ctx, late)
				must(err)
				if result.Status != 409 {
					t.Fatalf("late dispatch returned %d after exact cancellation", result.Status)
				}
			}
		})
	}
}
