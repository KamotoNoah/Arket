package httpapi

import (
	"arket/server/internal/ark"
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
	"fmt"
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
func executionPayload(t *testing.T) (string, string, string) {
	t.Helper()
	tx := btcwire.NewMsgTx(3)
	tx.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{}, nil, nil))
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
		request.Recovery = &recovery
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

func TestPairingDispatchBoundToMakerAndApprovedSpend(t *testing.T) {
	id, payload, _ := executionPayload(t)
	var submit writerSubmission
	if err := json.Unmarshal([]byte(payload), &submit); err != nil {
		t.Fatal(err)
	}
	d := market.TradeDetails{Outcome: "pairing", Released: &market.Submission{
		SignedArkTx: submit.SignedArkTx, CheckpointTxs: submit.CheckpointTxs,
	}}
	taker := "taker"
	trade := wire.Trade{Id: "trade", Maker: "maker", Taker: &taker, State: "matched"}
	for _, role := range []wire.TradeMakerRole{"buyer", "seller"} {
		trade.MakerRole = role
		command := scopedCommand(wire.WriterCommand{Key: trade.Maker, OperationId: id}, trade.Id)
		if !matchesTradeSpend(trade, d, command, nil) || !matchesTradeSpend(trade, d, command, &submit) {
			t.Fatal("maker lost the approved pairing")
		}
		changed := submit
		changed.SignedArkTx = ""
		if matchesTradeSpend(trade, d, command, &changed) || matchesTradeSpend(trade, d, command, &writerSubmission{SignedArkTx: submit.SignedArkTx}) {
			t.Fatal("altered pairing reached the writer")
		}
		command.Scope.Actor = taker
		if matchesTradeSpend(trade, d, command, &submit) || matchesTradeSpend(trade, d, command, nil) {
			t.Fatal("taker could dispatch the maker's pairing")
		}
		command.Scope.Actor, command.OperationId = trade.Maker, randomToken()
		if matchesTradeSpend(trade, d, command, &submit) {
			t.Fatal("pairing operation changed")
		}
	}
}

func TestRetainedOffchainReceiptIsReadableWithoutRevivingItsExecutor(t *testing.T) {
	for _, lost := range []bool{false, true} {
		t.Run(fmt.Sprint("lost=", lost), func(t *testing.T) {
			db, _ := setup(t)
			server := httptest.NewServer((&API{Store: db}).testHandler(nil))
			defer server.Close()
			device := newWriter(t, nil)
			requireWriter(t, server, device.sign("claim", "0", "", "", ""), 200)
			id, payload, _ := executionPayload(t)
			original := executionCommand(device, "1", id, "submit", payload)
			effects := 0
			_, err := db.ExecuteWriter(context.Background(), original.Authorization.Command, nil, []byte(payload), func(context.Context) error { return nil }, func(context.Context) ([]byte, error) {
				effects++
				if lost {
					return nil, errors.New("fixture lost original reply")
				}
				return []byte(`{"exact":"original result"}`), nil
			})
			if err != nil {
				t.Fatal(err)
			}
			query := original
			query.Authorization = device.sign("receipt", "1", id, "submit", original.Authorization.Command.Digest)
			want := 200
			if lost {
				want = 409
			}
			body := executeCall(t, server, query, want)
			if lost && !bytes.Contains(body, []byte(`"financial_uncertain"`)) || !lost && string(body) != `{"exact":"original result"}` {
				t.Fatalf("receipt changed the original evidence: %s", body)
			}
			executeCall(t, server, original, 400)
			if effects != 1 {
				t.Fatal("receipt or unsupported retry repeated the original effect")
			}
		})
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
	db, _ := setup(t)
	f := &executionTransport{}
	s := httptest.NewServer((&API{Store: db, Offchain: f}).testHandler(nil))
	defer s.Close()
	a, b := newWriter(t, nil), newWriter(t, nil)
	requireWriter(t, s, a.sign("claim", "0", "", "", ""), 200)
	requireWriter(t, s, b.sign("claim", "0", "", "", ""), 200)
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
	id, payload, _ := executionPayload(t)
	finished := make(chan []byte, 1)
	request := executionCommand(a, "1", id, "submit", payload)
	go func() {
		out, err := db.ExecuteWriter(ctx, request.Authorization.Command, nil, []byte(payload), f.Ready, func(context.Context) ([]byte, error) { f.submits++; return []byte(`{}`), nil }, point)
		if err != nil || out.Status != 409 {
			t.Errorf("blocked input status %d: %v", out.Status, err)
		}
		finished <- out.Body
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
	var active string
	if e = db.Pool.QueryRow(ctx, `SELECT active_operation FROM arket_v1.wallet_writers WHERE key=$1`, a.key).Scan(&active); e != nil || active != "" {
		t.Fatal("blocked work armed a writer operation", e)
	}
	// The input-lock boundary above is independent of HTTP admission. Retired
	// account-wide off-chain commands are rejected before reaching that boundary.
	executeCall(t, s, request, 400)
}

func TestWriterInputOwnershipAndLockLifetime(t *testing.T) {
	ctx := t.Context()
	db, _ := setup(t)
	// Keep a different session for probing the writer's locks. PostgreSQL
	// lets the owning session acquire its own advisory lock again.
	probe, err := db.Pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer probe.Release()
	var trade string
	if err = probe.QueryRow(ctx, `SELECT id FROM arket_v1.trades LIMIT 1`).Scan(&trade); err != nil {
		t.Fatal(err)
	}
	device := newWriter(t, nil)
	cmd := scopedCommand(device.sign("dispatch", "1", randomToken(), "submit", randomToken()).Command, trade)
	claim := scopedCommand(device.sign("claim", "0", "", "", "").Command, trade)
	if out, err := db.Writer(ctx, claim); err != nil || out.Status != 200 {
		t.Fatal("claim", out.Status, err)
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
		out, err := db.ExecuteWriter(ctx, c, nil, nil, func(context.Context) error { return nil }, func(context.Context) ([]byte, error) {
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
	// Finalization inherits the same outpoint, even without explicit inputs.
	finalize := scopedCommand(device.sign("dispatch", "1", cmd.OperationId, "finalize", randomToken()).Command, trade)
	execute(finalize, "")
	if effects != 2 {
		t.Fatalf("dispatched %d effects", effects)
	}
}

func TestUnknownWriterInputsBlockOnlyTheirAccount(t *testing.T) {
	ctx := t.Context()
	db, _ := setup(t)
	owner := newWriter(t, nil)
	// An older maintenance dispatch has an account key but no input list.
	for _, signed := range []wire.SignedWriterCommand{
		owner.sign("claim", "0", "", "", ""),
		owner.sign("dispatch", "1", randomToken(), "submit", randomToken()),
	} {
		if out, err := db.Writer(ctx, signed.Command); err != nil || out.Status != 200 {
			t.Fatal("maintenance", out.Status, err)
		}
	}
	point := strings.Repeat("77", 32) + ":0"
	for _, device := range []writerDevice{owner, newWriter(t, nil)} {
		claim := scopedCommand(device.sign("claim", "0", "", "", "").Command, "trade")
		if out, err := db.Writer(ctx, claim); err != nil || out.Status != 200 {
			t.Fatal("claim", out.Status, err)
		}
		cmd := scopedCommand(device.sign("dispatch", "1", randomToken(), "submit", randomToken()).Command, "trade")
		started := false
		out, err := db.ExecuteWriter(ctx, cmd, nil, nil, func(context.Context) error { return nil }, func(context.Context) ([]byte, error) {
			started = true
			return []byte(`{}`), nil
		}, point)
		if err != nil {
			t.Fatal(err)
		}
		if device.key == owner.key {
			if started || out.Status != 409 || !bytes.Contains(out.Body, []byte(`"financial_inputs_reserved"`)) {
				t.Fatalf("unresolved inputs lost their exclusion: %d %s", out.Status, out.Body)
			}
		} else if !started || out.Status != 200 {
			t.Fatalf("unrelated account was blocked: %d %s", out.Status, out.Body)
		}
	}
}

func TestOrdinaryWriterInputLockCostFixture(t *testing.T) {
	db, _ := setup(t)
	ctx := context.Background()
	id, payload, _ := executionPayload(t)
	points := []string{strings.Repeat("1", 64) + ":0", strings.Repeat("2", 64) + ":0", strings.Repeat("3", 64) + ":0"}
	baseline, guarded := []float64{}, []float64{}
	for i := 0; i < 32; i++ {
		for _, withInputs := range []bool{false, true} {
			device := newWriter(t, nil)
			claim, e := db.Writer(ctx, device.sign("claim", "0", "", "", "").Command)
			if e != nil || claim.Status != 200 {
				t.Fatal("claim failed", e)
			}
			command := executionCommand(device, "1", id, "submit", payload).Authorization.Command
			var inputs []string
			if withInputs {
				inputs = points
			}
			start := time.Now()
			out, e := db.ExecuteWriter(ctx, command, nil, nil, func(context.Context) error { return nil }, func(context.Context) ([]byte, error) { return []byte(`{}`), nil }, inputs...)
			elapsed := float64(time.Since(start).Microseconds()) / 1000
			if e != nil || out.Status != 200 {
				t.Fatal("ordinary dispatch failed", e)
			}
			if withInputs {
				guarded = append(guarded, elapsed)
			} else {
				baseline = append(baseline, elapsed)
			}
		}
	}
	slices.Sort(baseline)
	slices.Sort(guarded)
	t.Logf("fixture only, uncontended PostgreSQL SDK boundary, 32 interleaved samples each: baseline median %.3f ms; three-input lock/index/guard median %.3f ms; added %.3f ms. Excludes claims, HTTP and SDK network; includes lock release/receipt writes; not live trade latency", baseline[16], guarded[16], guarded[16]-baseline[16])
}

func TestLateSDKSuccessPersistsReceiptBeforeHandover(t *testing.T) {
	for _, phase := range []wire.WriterCommandPhase{"submit", "finalize"} {
		t.Run(string(phase), func(t *testing.T) {
			db, server := setup(t)
			a := newWriter(t, nil)
			b := newWriter(t, a.root)
			id, submit, final := executionPayload(t)
			submission := executionCommand(a, "1", id, "submit", submit)
			requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
			requireWriter(t, server, submission.Authorization, 200)
			request := submission
			if phase == "finalize" {
				request = executionCommand(a, "1", id, phase, final)
			}
			if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.key); err != nil {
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
			go func() {
				out, err := db.ExecuteWriter(ctx, request.Authorization.Command, nil, nil, func(context.Context) error { return nil }, func(ctx context.Context) ([]byte, error) {
					calls++
					// Hold the phase row only after the attempted marker commits.
					// This lets us inspect the receipt write's lock independently.
					if _, err := blocker.Exec(checkCtx, `SELECT 1 FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase=$3 FOR UPDATE`, a.key, id, phase); err != nil {
						return nil, err
					}
					close(entered)
					<-ctx.Done() // Expire the actual SDK budget; no timing sleep.
					return body, nil
				})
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
			out.result, out.err = db.ExecuteWriter(checkCtx, retry.Authorization.Command, nil, nil, func(context.Context) error {
				t.Error("saved receipt called preflight")
				return errors.New("fixture offline")
			}, func(context.Context) ([]byte, error) {
				calls++
				return nil, errors.New("saved receipt repeated the SDK call")
			})
			if out.err != nil || !bytes.Equal(out.result.Body, body) || calls != 1 {
				t.Fatal("late receipt retry lost bytes or repeated the effect", out.err)
			}
			if !reflect.DeepEqual(out.result.Timing, originalTiming) || !out.result.Replayed {
				t.Fatal("handover lost the original SDK timing or reported it as a fresh call")
			}
		})
	}
}

func boardingPayloads(t *testing.T) (string, string, string, string) {
	t.Helper()
	tx := btcwire.NewMsgTx(2)
	tx.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{}, nil, nil))
	tx.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{Index: 1}, nil, nil))
	tx.AddTxOut(btcwire.NewTxOut(42000, append([]byte{0x51, 0x20}, bytes.Repeat([]byte{1}, 32)...)))
	proof, _ := psbt.NewFromUnsignedTx(tx)
	encoded, _ := proof.B64Encode()
	marshal := func(request ark.BatchRequest) string { raw, _ := json.Marshal(request); return string(raw) }
	return tx.TxHash().String(),
		marshal(ark.BatchRequest{Kind: "boarding-register", Intent: &ark.BatchIntent{Proof: encoded, Message: json.RawMessage(`{"type":"register"}`)}}),
		marshal(ark.BatchRequest{Kind: "boarding-abort", Intent: &ark.BatchIntent{Proof: encoded, Message: json.RawMessage(`{"type":"delete"}`)}}),
		marshal(ark.BatchRequest{Kind: "boarding-finalize", SignedCommitmentTx: encoded})
}
func mustTime(t *testing.T, value string) time.Time {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

// Seed a retained current store row, never the removed HTTP/SDK executor.
func retainBatchEffect(t *testing.T, db *store.Store, request wire.WriterExecution, lost bool) {
	t.Helper()
	_, err := db.ExecuteWriter(context.Background(), request.Authorization.Command, nil, []byte(request.Payload), func(context.Context) error { return nil }, func(context.Context) ([]byte, error) {
		if lost {
			return nil, errors.New("fixture lost retained reply")
		}
		return []byte(`{"intentId":"saved"}`), nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
func TestRetainedBatchHasOnlyExactReceiptsAndNoExecutor(t *testing.T) {
	for _, lost := range []bool{false, true} {
		t.Run(fmt.Sprint(lost), func(t *testing.T) {
			db, _ := setup(t)
			transport := &executionTransport{}
			server := httptest.NewServer((&API{Store: db, Offchain: transport}).testHandler(nil))
			defer server.Close()
			device := newWriter(t, nil)
			requireWriter(t, server, device.sign("claim", "0", "", "", ""), 200)
			id, initial, abort, final := boardingPayloads(t)
			request := executionCommand(device, "1", id, "submit", initial)
			retainBatchEffect(t, db, request, lost)
			receipt := request
			receipt.Authorization = device.sign("receipt", "1", id, "submit", request.Authorization.Command.Digest)
			status := 200
			if lost {
				status = 409
			}
			result := executeCall(t, server, receipt, status)
			if lost && !bytes.Contains(result, []byte("financial_uncertain")) {
				t.Fatal("lost reply was cleared")
			}
			for _, effect := range []wire.WriterExecution{request, executionCommand(device, "1", id, "abort", abort), executionCommand(device, "1", id, "finalize", final)} {
				executeCall(t, server, effect, 400)
			}
			if transport.submits != 0 || transport.finalizes != 0 {
				t.Fatal("retained batch reached transport")
			}
			stored, err := db.WriterRequest(context.Background(), device.key, id, "submit")
			if err != nil || string(stored) != initial {
				t.Fatal("retained bytes changed", err)
			}
		})
	}
}
