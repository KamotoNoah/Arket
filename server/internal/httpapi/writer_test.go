package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fiatjaf.com/nostr"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

type writerDevice struct {
	root, device ed25519.PrivateKey
	key, public  string
	scope        *struct {
		Actor      string `json:"actor"`
		Generation string `json:"generation"`
		TradeId    string `json:"trade_id"`
	}
	authority string
}

func newWriter(t *testing.T, root ed25519.PrivateKey) writerDevice {
	t.Helper()
	if root == nil {
		_, key, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		root = key
	}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return writerDevice{root: root, device: key, key: hex.EncodeToString(root.Public().(ed25519.PublicKey)), public: hex.EncodeToString(pub)}
}
func setupTradeWriter(t *testing.T) (*store.Store, *httptest.Server, writerDevice) {
	t.Helper()
	db, server := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	api := fixtureAPI(server)
	api.TradeAuthority = authority
	api.Offchain = &executionTransport{}
	d := newWriter(t, nil)
	d.authority = authority.PublicKey
	c := scopedCommand(wire.WriterCommand{Key: d.key}, "00000001-0000-4000-8000-000000000001")
	d.scope = c.Scope
	insertWriterTrade(t, db, c, d.key)
	return db, server, d
}

func (d writerDevice) otherDevice(t *testing.T) writerDevice {
	t.Helper()
	next := newWriter(t, d.root)
	next.scope, next.authority = d.scope, d.authority
	return next
}

func (d writerDevice) leaseKey() string {
	return market.WriterKey(wire.WriterCommand{Key: d.key, Scope: d.scope})
}

func (d writerDevice) sign(action wire.WriterCommandAction, fence, operation string, phase wire.WriterCommandPhase, digest string) wire.SignedWriterCommand {
	c := wire.WriterCommand{Key: d.key, Device: d.public, CommandId: randomToken()[:8] + "-0000-4000-8000-" + randomToken()[:12], Action: action, ExpectedFence: fence, OperationId: operation, Phase: phase, Digest: digest, Network: market.Network, Coordinator: market.Coordinator}
	c.Scope = d.scope
	signed := wire.SignedWriterCommand{Command: c, CoordinationSignature: hex.EncodeToString(ed25519.Sign(d.root, market.WriterBytes(c))), DeviceSignature: hex.EncodeToString(ed25519.Sign(d.device, market.WriterBytes(c)))}
	if d.scope != nil {
		signed.ActorSignature = &signed.CoordinationSignature
	}
	return signed
}
func writerCall(t *testing.T, server *httptest.Server, signed wire.SignedWriterCommand) (int, []byte) {
	t.Helper()
	r := fixtureRequest(fixtureAPI(server), nostr.Generate().Public(), "", "writer", signed)
	return r.Status, []byte(r.Payload)
}
func requireWriter(t *testing.T, server *httptest.Server, signed wire.SignedWriterCommand, want int) []byte {
	t.Helper()
	status, body := writerCall(t, server, signed)
	if status != want {
		t.Fatalf("writer status %d, expected %d: %s", status, want, body)
	}
	return body
}

func TestWriterAdmitsOnlyArkTransactionPhases(t *testing.T) {
	d := newWriter(t, nil)
	for _, action := range []wire.WriterCommandAction{"authorize", "dispatch", "resume", "reconcile", "cancel"} {
		if market.ValidateWriter(d.sign(action, "1", randomToken(), "submit", randomToken()).Command) == nil {
			t.Errorf("account writer admitted trade action %q", action)
		}
	}
	d.scope = scopedCommand(wire.WriterCommand{Key: d.key}, "00000001-0000-4000-8000-000000000001").Scope
	for _, phase := range []wire.WriterCommandPhase{"submit", "finalize", "", "confirm", "unknown"} {
		c := d.sign("dispatch", "1", randomToken(), phase, randomToken()).Command
		if err := market.ValidateWriter(c); (err == nil) != (phase == "submit" || phase == "finalize") {
			t.Fatalf("unexpected admission for phase %q: %v", phase, err)
		}
	}
}

func TestWriterRaceExactRetriesAndFencedHandover(t *testing.T) {
	db, server := setup(t)
	a := newWriter(t, nil)
	b := newWriter(t, a.root)
	statusRead := a.sign("status", "0", "", "", "")
	initial := requireWriter(t, server, statusRead, 200)
	var empty wire.WriterState
	if json.Unmarshal(initial, &empty) != nil || empty.Fence != "0" {
		t.Fatal("initial status is not fence zero")
	}
	commands := []wire.SignedWriterCommand{a.sign("claim", "0", "", "", ""), b.sign("claim", "0", "", "", "")}
	statuses := make([]int, 2)
	responses := make([][]byte, 2)
	var wg sync.WaitGroup
	for i := range commands {
		wg.Add(1)
		go func() { defer wg.Done(); statuses[i], responses[i] = writerCall(t, server, commands[i]) }()
	}
	wg.Wait()
	if !((statuses[0] == 200 && statuses[1] == 409) || (statuses[0] == 409 && statuses[1] == 200)) {
		t.Fatal("two devices acquired writer authority", statuses)
	}
	if bytes.Equal(initial, requireWriter(t, server, statusRead, 200)) {
		t.Fatal("writer status reused a cached result")
	}
	for i := range commands {
		if got := requireWriter(t, server, commands[i], statuses[i]); !bytes.Equal(got, responses[i]) {
			t.Fatal("writer exact retry changed")
		}
	}
	owner, other := a, b
	if statuses[1] == 200 {
		owner, other = b, a
	}
	changed := commands[0]
	changed.Command.ExpectedFence = "99"
	changed.Command.Device = other.public
	changed.CoordinationSignature = hex.EncodeToString(ed25519.Sign(a.root, market.WriterBytes(changed.Command)))
	changed.DeviceSignature = hex.EncodeToString(ed25519.Sign(other.device, market.WriterBytes(changed.Command)))
	requireWriter(t, server, changed, 409)
	requireWriter(t, server, other.sign("release", "1", "", "", ""), 409)
	requireWriter(t, server, owner.sign("release", "1", "", "", ""), 200)
	requireWriter(t, server, other.sign("claim", "1", "", "", ""), 200)
	requireWriter(t, server, owner.sign("claim", "1", "", "", ""), 409)
	requireWriter(t, server, owner.sign("dispatch", "1", randomToken(), "submit", randomToken()), 400)
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.key); err != nil {
		t.Fatal(err)
	}
	body := requireWriter(t, server, owner.sign("claim", "2", "", "", ""), 200)
	var state wire.WriterState
	if err := json.Unmarshal(body, &state); err != nil {
		t.Fatal(err)
	}
	if state.Fence != "3" || state.Device != owner.public {
		t.Fatal("fence was reused on device takeover", state)
	}
	bad := owner.sign("status", "0", "", "", "")
	bad.DeviceSignature = hex.EncodeToString(ed25519.Sign(other.device, market.WriterBytes(bad.Command)))
	requireWriter(t, server, bad, 403)
}

func changedCheckpoints(t *testing.T, payload string) string {
	t.Helper()
	var submission writerSubmission
	if err := json.Unmarshal([]byte(payload), &submission); err != nil {
		t.Fatal(err)
	}
	submission.CheckpointTxs = append(submission.CheckpointTxs, submission.CheckpointTxs[0])
	encoded, err := json.Marshal(submission)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestWriterRequiresAllThreeSignaturesForTradeScope(t *testing.T) {
	_, server, d := setupTradeWriter(t)
	id, payload, _ := executionPayload(t, 0)
	claim := d.sign("claim", "0", "", "", "")
	submit := executionCommand(d, "1", id, "submit", payload)
	for _, bad := range []func(*wire.SignedWriterCommand){
		func(s *wire.SignedWriterCommand) { s.CoordinationSignature = "" },
		func(s *wire.SignedWriterCommand) { s.DeviceSignature = "" },
		func(s *wire.SignedWriterCommand) { s.ActorSignature = nil },
		func(s *wire.SignedWriterCommand) { s.ActorSignature = &s.DeviceSignature },
	} {
		c, request := claim, submit
		bad(&c)
		bad(&request.Authorization)
		requireWriter(t, server, c, 403)
		executeCall(t, server, request, 403)
	}
	requireWriter(t, server, claim, 200)
	executeCall(t, server, submit, 200)
}

func TestAtomicWriterDispatchFenceSurvivesExpiryRestartAndUncertainOutcome(t *testing.T) {
	db, server, a := setupTradeWriter(t)
	b := a.otherDevice(t)
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	op, payload, final := executionPayload(t, 0)
	dispatch := executionCommand(a, "1", op, "submit", payload)
	digest := dispatch.Authorization.Command.Digest
	// Only execute can bind a financial intent, and submit must come first.
	requireWriter(t, server, dispatch.Authorization, 400)
	executeCall(t, server, executionCommand(a, "1", op, "finalize", final), 409)
	response := executeCall(t, server, dispatch, 200)
	if got := executeCall(t, server, dispatch, 200); !bytes.Equal(got, response) {
		t.Fatal("dispatch result changed")
	}
	var state wire.WriterState
	if err := json.Unmarshal(requireWriter(t, server, a.sign("status", "0", "", "", ""), 200), &state); err != nil || state.ActiveOperation != op {
		t.Fatal("submitted operation lost its fence", err)
	}
	var savedDigest, device string
	var fence int64
	var completed bool
	if err := db.Pool.QueryRow(context.Background(), `SELECT o.digest,w.device,w.fence,o.completed
        FROM arket_v1.wallet_writers w JOIN arket_v1.writer_operations o ON w.key=o.key
        WHERE w.key=$1 AND o.operation_id=$2 AND o.phase='submit'`, a.leaseKey(), op).
		Scan(&savedDigest, &device, &fence, &completed); err != nil || savedDigest != digest || device != a.public || fence != 1 || completed {
		t.Fatal("dispatch did not atomically bind and fence the exact intent", err)
	}
	other, next, _ := executionPayload(t, 1)
	executeCall(t, server, executionCommand(a, "1", op, "submit", changedCheckpoints(t, payload)), 409)
	executeCall(t, server, executionCommand(a, "1", other, "submit", next), 409)
	// A process restart and a long-expired lease cannot clear issued authority.
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.leaseKey()); err != nil {
		t.Fatal(err)
	}
	transport := &executionTransport{}
	restart := httptest.NewServer((&API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", TradeAuthority: fixtureAPI(server).TradeAuthority, Offchain: transport}).testHandler(nil))
	defer restart.Close()
	requireWriter(t, restart, b.sign("claim", "1", "", "", ""), 409)
	requireWriter(t, restart, a.sign("release", "1", "", "", ""), 409)
	if got := executeCall(t, restart, dispatch, 200); !bytes.Equal(got, response) {
		t.Fatal("dispatch exact retry changed")
	}
	executeCall(t, restart, executionCommand(a, "1", op, "finalize", final), 200)
	if fixtureAPI(server).Offchain.(*executionTransport).submits != 1 || transport.submits != 0 || transport.finalizes != 1 {
		t.Fatal("exact retry repeated provider work")
	}
	requireWriter(t, restart, b.sign("claim", "1", "", "", ""), 409)
	var count int
	if err := db.Pool.QueryRow(context.Background(), `SELECT count(*) FROM arket_v1.writer_operations WHERE key=$1 AND phase='submit' AND NOT completed`, a.leaseKey()).Scan(&count); err != nil || count != 1 {
		t.Fatal("exact dispatch was not singular", count, err)
	}
}

func TestAtomicDispatchRejectsExpiredIdleClaimsAndSerializesCompetingIntents(t *testing.T) {
	db, server, a := setupTradeWriter(t)
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.leaseKey()); err != nil {
		t.Fatal(err)
	}
	id, payload, _ := executionPayload(t, 0)
	other, next, _ := executionPayload(t, 1)
	executeCall(t, server, executionCommand(a, "1", id, "submit", payload), 409)
	requireWriter(t, server, a.sign("claim", "1", "", "", ""), 200)
	commands := []wire.WriterExecution{
		executionCommand(a, "2", id, "submit", payload),
		executionCommand(a, "2", other, "submit", next),
	}
	statuses := make([]int, 2)
	var wg sync.WaitGroup
	for i := range commands {
		wg.Add(1)
		go func() {
			defer wg.Done()
			statuses[i] = fixtureRequest(fixtureAPI(server), nostr.Generate().Public(), "", "execute", commands[i]).Status
		}()
	}
	wg.Wait()
	if !((statuses[0] == 200 && statuses[1] == 409) || (statuses[0] == 409 && statuses[1] == 200)) {
		t.Fatal("competing intents acquired dispatch authority", statuses)
	}
	var count int
	if err := db.Pool.QueryRow(context.Background(), `SELECT count(*) FROM arket_v1.writer_operations WHERE key=$1`, a.leaseKey()).Scan(&count); err != nil || count != 1 {
		t.Fatal("rejected dispatch left partial authority", count, err)
	}
}

func TestWriterRecoveryTransfersOnlyExactDispatchedIntent(t *testing.T) {
	db, server, a := setupTradeWriter(t)
	b := a.otherDevice(t)
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	requireWriter(t, server, a.sign("authorize", "1", randomToken(), "submit", randomToken()), 400)
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 409)
	requireWriter(t, server, a.sign("release", "1", "", "", ""), 200)
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 200)
	other, payload, final := executionPayload(t, 0)
	dispatch := executionCommand(b, "2", other, "submit", payload)
	nextDigest := dispatch.Authorization.Command.Digest
	executeCall(t, server, executionCommand(a, "1", other, "submit", payload), 409)
	executeCall(t, server, dispatch, 200)
	requireWriter(t, server, a.sign("resume", "2", other, "submit", nextDigest), 409)
	requireWriter(t, server, a.sign("reconcile", "2", other, "submit", nextDigest), 409)
	requireWriter(t, server, b.sign("cancel", "2", other, "submit", nextDigest), 409)
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.leaseKey()); err != nil {
		t.Fatal(err)
	}
	requireWriter(t, server, a.sign("cancel", "2", other, "submit", nextDigest), 409)
	requireWriter(t, server, a.sign("resume", "2", other, "submit", randomToken()), 409)
	requireWriter(t, server, a.sign("resume", "2", other, "submit", nextDigest), 200)
	executeCall(t, server, dispatch, 409)
	id, next, _ := executionPayload(t, 1)
	executeCall(t, server, executionCommand(a, "3", id, "submit", next), 409)
	executeCall(t, server, executionCommand(a, "3", other, "submit", changedCheckpoints(t, payload)), 409)
	executeCall(t, server, executionCommand(a, "3", other, "finalize", final), 200)
	var retained bool
	if err := db.Pool.QueryRow(context.Background(), `SELECT NOT completed AND digest=$3 AND device=$4 AND fence=3 FROM arket_v1.writer_operations JOIN arket_v1.wallet_writers USING(key) WHERE key=$1 AND operation_id=$2 AND phase='submit'`, a.leaseKey(), other, nextDigest, a.public).Scan(&retained); err != nil || !retained {
		t.Fatal("handover reset dispatch evidence", err)
	}
}

func TestClearingIntentRetainsOnlyExistingOwnerLease(t *testing.T) {
	for _, scenario := range []string{"owner", "expired", "foreign"} {
		t.Run(scenario, func(t *testing.T) {
			db, server, a := setupTradeWriter(t)
			var claimed wire.WriterState
			json.Unmarshal(requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200), &claimed)
			op, payload, _ := executionPayload(t, 0)
			dispatch := executionCommand(a, "1", op, "submit", payload)
			executeCall(t, server, dispatch, 200)
			observeWriter(t, server, dispatch)
			actor := a
			if scenario != "owner" {
				if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at=now()-interval '1 second' WHERE key=$1`, a.leaseKey()); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "foreign" {
				actor = a.otherDevice(t)
			}
			var cleared wire.WriterState
			json.Unmarshal(requireWriter(t, server, actor.sign("reconcile", "1", op, "submit", dispatch.Authorization.Command.Digest), 200), &cleared)
			if cleared.ActiveOperation != "" {
				t.Fatal("intent not cleared")
			}
			if scenario == "owner" {
				if cleared.ExpiresAt != claimed.ExpiresAt {
					t.Fatal("completion changed the existing lease deadline")
				}
			} else if time.Now().Before(mustTime(t, cleared.ExpiresAt)) {
				t.Fatal("completion renewed writer authority")
			}
		})
	}
}
