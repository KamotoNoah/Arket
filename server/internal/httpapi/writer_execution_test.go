package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fiatjaf.com/nostr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	btcwire "github.com/btcsuite/btcd/wire"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type executionTransport struct {
	mu                  sync.Mutex
	submits, finalizes  int
	entered, release    chan struct{}
	preflight, submit   context.Context
	fail, preflightFail bool
}

func (f *executionTransport) Ready(ctx context.Context) error {
	if f.entered != nil {
		f.preflight = ctx
	}
	if f.preflightFail {
		return errors.New("fixture network preflight failed")
	}
	return nil
}

func (f *executionTransport) SubmitTx(ctx context.Context, tx string, cps []string) (string, string, []string, error) {
	f.mu.Lock()
	f.submits++
	f.mu.Unlock()
	if f.entered != nil {
		f.submit = ctx
		close(f.entered)
		<-f.release
	}
	if err := ctx.Err(); err != nil {
		return "", "", nil, err
	}
	if f.fail {
		return "", "", nil, errors.New("fixture lost submit reply")
	}
	p, _ := psbt.NewFromRawBytes(bytes.NewBufferString(tx), true)
	return p.UnsignedTx.TxHash().String(), tx, cps, nil
}
func (f *executionTransport) FinalizeTx(context.Context, string, []string) error {
	f.mu.Lock()
	f.finalizes++
	f.mu.Unlock()
	if f.fail {
		return errors.New("fixture lost finalize acknowledgement")
	}
	return nil
}
func executionPayload(t *testing.T, index uint32) (string, string, string) {
	t.Helper()
	tx := btcwire.NewMsgTx(3)
	tx.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{Index: index}, nil, nil))
	tx.AddTxOut(btcwire.NewTxOut(10000, append([]byte{0x51, 0x20}, bytes.Repeat([]byte{1}, 32)...)))
	packet, _ := psbt.NewFromUnsignedTx(tx)
	encoded, _ := packet.B64Encode()
	payload, _ := json.Marshal(struct {
		SignedArkTx   string   `json:"signedArkTx"`
		CheckpointTxs []string `json:"checkpointTxs"`
	}{encoded, []string{encoded}})
	final, _ := json.Marshal(struct {
		ArkTxid            string   `json:"arkTxid"`
		FinalCheckpointTxs []string `json:"finalCheckpointTxs"`
	}{tx.TxHash().String(), []string{encoded}})
	return tx.TxHash().String(), string(payload), string(final)
}
func executionCommand(d writerDevice, fence, id string, phase wire.WriterCommandPhase, payload string) wire.WriterExecution {
	hash := sha256.Sum256([]byte(payload))
	request := wire.WriterExecution{Authorization: d.sign("dispatch", fence, id, phase, hex.EncodeToString(hash[:])), Payload: payload}
	if d.scope != nil {
		cipher := `{"event":{"content":"fixture encrypted phase"}}`
		digest := sha256.Sum256([]byte(cipher))
		recovery := wire.CoordinatorRecovery{Network: market.Network, Coordinator: market.Coordinator, Authority: d.authority, Account: d.key, Actor: d.scope.Actor,
			TradeId: d.scope.TradeId, Generation: d.scope.Generation, OperationId: id, Phase: string(phase), RequestDigest: hex.EncodeToString(hash[:]), Recipient: d.key, Payload: cipher, Digest: hex.EncodeToString(digest[:])}
		recovery.Signature = hex.EncodeToString(ed25519.Sign(d.root, market.RecoveryBytes(recovery)))
		recovery.ActorSignature = recovery.Signature
		request.Recovery = recovery
	}
	return request
}
func executeCall(t *testing.T, s *httptest.Server, request wire.WriterExecution, want int) []byte {
	t.Helper()
	r := fixtureRequest(fixtureAPI(s), nostr.Generate().Public(), "", "execute", request)
	if r.Status != want {
		t.Fatalf("execute status %d, want %d: %s", r.Status, want, r.Payload)
	}
	return []byte(r.Payload)
}

func TestPairingRefusesWalletDispatchEvenWithExactApproval(t *testing.T) {
	id, payload, _ := executionPayload(t, 0)
	var submit writerSubmission
	if err := json.Unmarshal([]byte(payload), &submit); err != nil {
		t.Fatal(err)
	}
	taker := "taker"
	trade := wire.Trade{Id: "trade", Maker: "maker", Taker: &taker, State: "matched"}
	command := scopedCommand(wire.WriterCommand{Key: trade.Maker, Action: "dispatch", OperationId: id}, trade.Id)
	d := market.TradeDetails{Generation: command.Scope.Generation, Outcome: "pairing", Released: &market.Submission{
		SignedArkTx: submit.SignedArkTx, CheckpointTxs: submit.CheckpointTxs,
	}}
	market.PutDetails(&trade, d)
	for _, role := range []wire.TradeMakerRole{"buyer", "seller"} {
		trade.MakerRole = role
		for _, actor := range []string{trade.Maker, taker} {
			command.Scope.Actor, command.Phase = actor, "submit"
			if _, err := checkTradePayout(trade, false, command, submit, nil, nil); matchesTradeSpend(trade, d, command, &submit) || err == nil {
				t.Fatalf("%s trade: %s could submit the pairing", role, actor)
			}
			command.Phase = "finalize"
			if _, err := checkTradePayout(trade, false, command, writerSubmission{}, submit.CheckpointTxs, nil); err == nil {
				t.Fatalf("%s trade: %s could finalize the pairing", role, actor)
			}
		}
	}
}

func TestPairingRefusesNewWriterBeforeReservationAndPreservesEarlierReceipt(t *testing.T) {
	db, server, maker := setupTradeWriter(t)
	requireWriter(t, server, maker.sign("claim", "0", "", "", ""), 200)
	id, payload, _ := executionPayload(t, 0)
	earlier := executionCommand(maker, "1", id, "submit", payload)
	receipt := executeCall(t, server, earlier, 200)
	pairing, payload, _ := executionPayload(t, 1)
	var released market.Submission
	if err := json.Unmarshal([]byte(payload), &released); err != nil {
		t.Fatal(err)
	}
	var trade wire.Trade
	market.PutDetails(&trade, market.TradeDetails{Generation: maker.scope.Generation, Outcome: "pairing", Released: &released})
	if _, err := db.Pool.Exec(t.Context(), `UPDATE arket_v1.trades SET state='matched', details=$1 WHERE id=$2`, trade.Details, maker.scope.TradeId); err != nil {
		t.Fatal(err)
	}
	request := executionCommand(maker, "1", pairing, "submit", payload)
	if got := executeCall(t, server, request, 409); !bytes.Contains(got, []byte("trade_state")) {
		t.Fatalf("new pairing reached writer admission: %s", got)
	}
	if got := executeCall(t, server, earlier, 200); !bytes.Equal(got, receipt) {
		t.Fatal("pairing prevented recovery of the saved submission")
	}
	if fixtureAPI(server).Offchain.(*executionTransport).submits != 1 {
		t.Fatal("wallet dispatched while the coordinator owned pairing")
	}
}

func TestReleasedTradeReturnsOnlyExactEarlierSubmission(t *testing.T) {
	db, server, a := setupTradeWriter(t)
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	id, payload, _ := executionPayload(t, 0)
	request := executionCommand(a, "1", id, "submit", payload)
	receipt := executeCall(t, server, request, 200)
	if _, err := db.Pool.Exec(t.Context(), `UPDATE arket_v1.trades SET state='releasing' WHERE id=$1`, a.scope.TradeId); err != nil {
		t.Fatal(err)
	}
	if got := executeCall(t, server, request, 200); !bytes.Equal(got, receipt) {
		t.Fatal("release changed the earlier receipt")
	}
	other := executionCommand(a, "1", id, "submit", changedCheckpoints(t, payload))
	if got := executeCall(t, server, other, 409); !bytes.Contains(got, []byte("trade_state")) {
		t.Fatalf("changed payload entered dispatch after release: %s", got)
	}
	if fixtureAPI(server).Offchain.(*executionTransport).submits != 1 {
		t.Fatal("release repeated the submission")
	}
}

func TestExecutionRequiresTradeScope(t *testing.T) {
	id, payload, _ := executionPayload(t, 0)
	request := executionCommand(newWriter(t, nil), "1", id, "submit", payload)
	_, failure := (&API{}).executeWriterCall(context.Background(), request)
	if failure == nil || failure.Status != 400 || failure.Code != "invalid_writer" {
		t.Fatalf("unscoped transaction reached execution: %v", failure)
	}
}

func waitForInputLockWaiter(t *testing.T, db *store.Store) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		var waiting bool
		if err := db.Pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))`).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			return
		}
	}
}

func TestInputGuardReadsTheCommitAfterItsWaitAndDoesNotArmBlockedWork(t *testing.T) {
	db, s, a := setupTradeWriter(t)
	f := fixtureAPI(s).Offchain.(*executionTransport)
	requireWriter(t, s, a.sign("claim", "0", "", "", ""), 200)
	ctx := context.Background()
	tx, e := db.Pool.Begin(ctx)
	if e != nil {
		t.Fatal(e)
	}
	defer tx.Rollback(ctx)
	point := (&btcwire.OutPoint{}).String()
	var trade string
	if e = tx.QueryRow(ctx, `SELECT id FROM arket_v1.trades LIMIT 1`).Scan(&trade); e != nil {
		t.Fatal(e)
	}
	if _, e = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,2))`, point); e != nil {
		t.Fatal(e)
	}
	if _, e = tx.Exec(ctx, `INSERT INTO arket_v1.trade_bitcoin_inputs(point,trade_id,generation,operation_id) VALUES($1,$2,$3,$4)`, point, trade, "11111111-1111-4111-8111-111111111111", strings.Repeat("a", 64)); e != nil {
		t.Fatal(e)
	}
	id, payload, _ := executionPayload(t, 0)
	finished := make(chan []byte, 1)
	request := executionCommand(a, "1", id, "submit", payload)
	go func() {
		r := fixtureRequest(fixtureAPI(s), nostr.Generate().Public(), "", "execute", request)
		if r.Status != 409 {
			t.Errorf("blocked input status %d: %s", r.Status, r.Payload)
		}
		finished <- []byte(r.Payload)
	}()
	waitForInputLockWaiter(t, db)
	if e = tx.Commit(ctx); e != nil {
		t.Fatal(e)
	}
	if !bytes.Contains(<-finished, []byte(`"bitcoin_authorized"`)) {
		t.Fatal("guard missed the authorization committed while waiting")
	}
	if f.submits != 0 {
		t.Fatal("blocked input reached Ark")
	}
	var state wire.WriterState
	if e = json.Unmarshal(requireWriter(t, s, a.sign("status", "0", "", "", ""), 200), &state); e != nil || state.ActiveOperation != "" {
		t.Fatal("blocked work armed a writer operation", e)
	}
}

func TestWriterInputOwnershipAndLockLifetime(t *testing.T) {
	ctx := t.Context()
	db, server, device := setupTradeWriter(t)
	requireWriter(t, server, device.sign("claim", "0", "", "", ""), 200)
	// Probe with a separate session because advisory locks are reentrant.
	probe, err := db.Pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Release()
	trade := device.scope.TradeId
	cmd := device.sign("dispatch", "1", randomToken(), "submit", randomToken()).Command
	// No active operation can be persisted without an account and its exact inputs.
	if _, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,account_key)
        VALUES($1,$2,'submit',$3,$4)`, device.leaseKey(), cmd.OperationId, cmd.Digest, device.key); err == nil {
		t.Fatal("accepted a pending operation without input reservations")
	}
	point := strings.Repeat("ac", 32) + ":1"
	if _, err := probe.Exec(ctx, `INSERT INTO arket_v1.trade_bitcoin_inputs(point,trade_id,generation,operation_id)
        VALUES($1,$2,$3,$4)`, point, trade, cmd.Scope.Generation, cmd.OperationId); err != nil {
		t.Fatal(err)
	}
	checkLock := func(free bool) {
		t.Helper()
		var acquired bool
		if err := probe.QueryRow(ctx, `SELECT pg_try_advisory_xact_lock(hashtextextended($1,2))`, point).Scan(&acquired); err != nil || acquired != free {
			t.Fatalf("input free = %v, want %v: %v", acquired, free, err)
		}
	}
	effects := 0
	execute := func(c wire.WriterCommand, want string, points ...string) {
		t.Helper()
		out, err := db.ExecuteWriter(ctx, c, fixtureDispatch(c), func(context.Context) error { return nil }, func(context.Context) ([]byte, error) {
			checkLock(false)
			effects++
			return []byte(`{}`), nil
		}, points...)
		if err != nil {
			t.Fatal(err)
		}
		var failure wire.Failure
		if want == "" && out.Status != 200 || want != "" && (out.Status != 409 || json.Unmarshal(out.Body, &failure) != nil || failure.Code != want) {
			t.Fatalf("expected %q, got %d %s", want, out.Status, out.Body)
		}
		checkLock(true)
	}
	wrong := cmd
	wrong.OperationId = randomToken()
	execute(wrong, "bitcoin_authorized", point)
	wrong = scopedCommand(cmd, trade)
	wrong.Scope.Generation = randomToken()
	execute(wrong, "bitcoin_authorized", point)
	execute(scopedCommand(cmd, "other"), "bitcoin_authorized", point)
	for _, marker := range []string{"renewal-sponsor-input:", "retired-ruling-input:"} {
		if _, err := probe.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
            VALUES('escrow-reservation',$1,'other',202,$2)`, marker+point, []byte(`{}`)); err != nil {
			t.Fatal(err)
		}
		execute(cmd, "ruling_renewed", point)
		if _, err := probe.Exec(ctx, `DELETE FROM arket_v1.commands WHERE command_id=$1`, marker+point); err != nil {
			t.Fatal(err)
		}
	}
	other := strings.Repeat("21", 32) + ":2"
	points := []string{point, other, point}
	execute(cmd, "", points...)
	var saved []string
	if err := probe.QueryRow(ctx, `SELECT input_points FROM arket_v1.writer_operations
		WHERE key=$1 AND operation_id=$2 AND phase='submit'`, market.WriterKey(cmd), cmd.OperationId).Scan(&saved); err != nil ||
		!slices.Equal(saved, []string{other, point}) || !slices.Equal(points, []string{point, other, point}) {
		t.Fatalf("expected distinct ordered reservations without changing the request: %v %v %v", saved, points, err)
	}
	// Each phase takes the inputs of its own signed checkpoints.
	finalize := device.sign("dispatch", "1", cmd.OperationId, "finalize", randomToken()).Command
	if _, err := db.ExecuteWriter(ctx, finalize, fixtureDispatch(finalize), nil, nil); err == nil {
		t.Fatal("finalization borrowed the submit inputs")
	}
	execute(finalize, "", points...)
	if effects != 2 {
		t.Fatalf("dispatched %d effects", effects)
	}
}

func TestLateSDKSuccessPersistsReceiptBeforeHandover(t *testing.T) {
	for _, phase := range []wire.WriterCommandPhase{"submit", "finalize"} {
		t.Run(string(phase), func(t *testing.T) {
			db, server, a := setupTradeWriter(t)
			b := a.otherDevice(t)
			id, submit, final := executionPayload(t, 0)
			submission := executionCommand(a, "1", id, "submit", submit)
			requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
			request := submission
			if phase == "finalize" {
				executeCall(t, server, submission, 200)
				request = executionCommand(a, "1", id, phase, final)
			} else {
				fixtureAPI(server).Offchain = &executionTransport{preflightFail: true}
				executeCall(t, server, submission, 503)
			}
			if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.leaseKey()); err != nil {
				t.Fatal(err)
			}
			checkCtx, cancelCheck := context.WithTimeout(context.Background(), 8*time.Second)
			defer cancelCheck()
			blocker, err := db.Pool.Begin(checkCtx)
			if err != nil {
				t.Fatal(err)
			}
			defer blocker.Rollback(context.Background())
			ctx, cancel := context.WithTimeout(checkCtx, time.Second)
			defer cancel()
			type outcome struct {
				result store.Result
				err    error
			}
			finished := make(chan outcome, 1)
			handover := make(chan outcome, 1)
			entered := make(chan struct{})
			body := []byte(`{"fixture":"exact late SDK receipt"}`)
			calls := 0
			point := (&btcwire.OutPoint{}).String()
			receipt, err := fixtureAPI(server).TradeAuthority.RecoveryReceipt(checkCtx, request.Recovery)
			if err != nil {
				t.Fatal(err)
			}
			dispatch := store.TradeDispatch{StoredCoordinatorRecovery: receipt, CheckTrade: func(wire.Trade, bool) error { return nil }}
			go func() {
				out, err := db.ExecuteWriter(ctx, request.Authorization.Command, dispatch, func(context.Context) error { return nil }, func(ctx context.Context) ([]byte, error) {
					calls++
					// Hold the phase row only after the attempted marker commits.
					// This lets us inspect the receipt write's lock independently.
					if _, err := blocker.Exec(checkCtx, `SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase=$3 FOR UPDATE`, a.leaseKey(), id, phase); err != nil {
						return nil, err
					}
					close(entered)
					<-ctx.Done() // Expire the actual SDK budget; no timing sleep.
					return body, nil
				}, point)
				finished <- outcome{out, err}
			}()
			select {
			case <-entered:
			case out := <-finished:
				t.Fatalf("SDK fixture did not start: %v", out.err)
			case <-checkCtx.Done():
				t.Fatal(checkCtx.Err())
			}
			waitForLock := func(query string) {
				t.Helper()
				for {
					select {
					case out := <-finished:
						t.Fatalf("receipt returned before its blocked write completed: %v", out.err)
					case out := <-handover:
						t.Fatalf("handover passed the receipt write: %v", out.err)
					default:
					}
					var waiting bool
					if err := db.Pool.QueryRow(checkCtx, query).Scan(&waiting); err != nil {
						t.Fatal(err)
					}
					if waiting {
						return
					}
				}
			}
			waitForLock(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE 'UPDATE arket_v1.writer_operations SET effect_result=%')`)
			if ctx.Err() != context.DeadlineExceeded {
				t.Fatal("SDK deadline did not expire")
			}
			go func() {
				out, err := db.Writer(checkCtx, b.sign("resume", "1", id, "submit", submission.Authorization.Command.Digest).Command)
				handover <- outcome{out, err}
			}()
			waitForLock(`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database()))`)
			if err := blocker.Commit(checkCtx); err != nil {
				t.Fatal(err)
			}
			out := <-finished
			if out.err != nil || out.result.Status != 200 || !bytes.Equal(out.result.Body, body) {
				t.Fatal("late receipt was not persisted", out.err)
			}
			originalTiming := out.result.Timing
			if originalTiming == nil || originalTiming["sdkMs"] <= 0 || originalTiming["writerLockMs"] < 0 || originalTiming["coordinatorDBQueueMs"] < 0 || out.result.Replayed {
				t.Fatal("original SDK timing was not saved with the receipt")
			}
			if out := <-handover; out.err != nil || out.result.Status != 200 {
				t.Fatal("handover did not finish after persistence", out.err)
			}
			// The new owner recovers the exact bytes even when the SDK is unavailable.
			retry := executionCommand(b, "2", id, phase, request.Payload)
			out.result, out.err = db.ExecuteWriter(checkCtx, retry.Authorization.Command, dispatch, func(context.Context) error {
				t.Error("saved receipt called preflight")
				return errors.New("fixture offline")
			}, func(context.Context) ([]byte, error) {
				calls++
				return nil, errors.New("saved receipt repeated the SDK call")
			}, point)
			if out.err != nil || !bytes.Equal(out.result.Body, body) || calls != 1 {
				t.Fatal("late receipt retry lost bytes or repeated the effect", out.err)
			}
			if !reflect.DeepEqual(out.result.Timing, originalTiming) || !out.result.Replayed {
				t.Fatal("handover lost the original SDK timing or reported it as a fresh call")
			}
		})
	}
}

func mustTime(t *testing.T, value string) time.Time {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}
