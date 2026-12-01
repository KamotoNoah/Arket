package httpapi

import (
	"arket/server/internal/market"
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
func (d writerDevice) sign(action wire.WriterCommandAction, fence, operation string, phase wire.WriterCommandPhase, digest string) wire.SignedWriterCommand {
	c := wire.WriterCommand{Key: d.key, Device: d.public, CommandId: randomToken()[:8] + "-0000-4000-8000-" + randomToken()[:12], Action: action, ExpectedFence: fence, OperationId: operation, Phase: phase, Digest: digest, Network: market.Network, Coordinator: market.Coordinator}
	c.Scope = d.scope
	signed := wire.SignedWriterCommand{Command: c, CoordinationSignature: hex.EncodeToString(ed25519.Sign(d.root, market.WriterBytes(c))), DeviceSignature: hex.EncodeToString(ed25519.Sign(d.device, market.WriterBytes(c)))}
	if d.scope != nil {
		signature := hex.EncodeToString(ed25519.Sign(d.root, market.WriterBytes(c)))
		signed.ActorSignature = &signature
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
	requireWriter(t, server, owner.sign("dispatch", "1", randomToken(), "submit", randomToken()), 409)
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

func TestAtomicWriterDispatchFenceSurvivesExpiryRestartAndUncertainOutcome(t *testing.T) {
	db, server := setup(t)
	a := newWriter(t, nil)
	b := newWriter(t, a.root)
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	op, digest := randomToken(), randomToken()
	// Finalization cannot create authority before submit, even on an idle wallet.
	requireWriter(t, server, a.sign("dispatch", "1", op, "finalize", randomToken()), 409)
	dispatch := a.sign("dispatch", "1", op, "submit", digest)
	response := requireWriter(t, server, dispatch, 200)
	if got := requireWriter(t, server, dispatch, 200); !bytes.Equal(got, response) {
		t.Fatal("dispatch result changed")
	}
	var active, savedDigest, device string
	var fence int64
	var dispatched bool
	if err := db.Pool.QueryRow(context.Background(), `SELECT w.active_operation,o.digest,o.device,o.fence,o.dispatched
        FROM arket_v1.wallet_writers w JOIN arket_v1.writer_operations o ON w.key=o.key
        WHERE w.key=$1 AND o.operation_id=$2 AND o.phase='submit'`, a.key, op).
		Scan(&active, &savedDigest, &device, &fence, &dispatched); err != nil || active != op || savedDigest != digest || device != a.public || fence != 1 || !dispatched {
		t.Fatal("dispatch did not atomically bind and fence the exact intent", err)
	}
	requireWriter(t, server, a.sign("dispatch", "1", op, "submit", randomToken()), 409)
	requireWriter(t, server, a.sign("dispatch", "1", randomToken(), "submit", randomToken()), 409)
	// A process restart and a long-expired lease cannot clear issued authority.
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.key); err != nil {
		t.Fatal(err)
	}
	restart := httptest.NewServer((&API{Store: db, Hub: &Hub{}, Origin: "http://arket.test"}).testHandler(nil))
	defer restart.Close()
	requireWriter(t, restart, b.sign("claim", "1", "", "", ""), 409)
	requireWriter(t, restart, a.sign("release", "1", "", "", ""), 409)
	if got := requireWriter(t, restart, dispatch, 200); !bytes.Equal(got, response) {
		t.Fatal("dispatch exact retry changed")
	}
	requireWriter(t, restart, a.sign("dispatch", "1", op, "finalize", randomToken()), 200)
	requireWriter(t, restart, b.sign("claim", "1", "", "", ""), 409)
	var count int
	if err := db.Pool.QueryRow(context.Background(), `SELECT count(*) FROM arket_v1.writer_operations WHERE key=$1 AND phase='submit' AND dispatched`, a.key).Scan(&count); err != nil || count != 1 {
		t.Fatal("exact dispatch was not singular", count, err)
	}
}

func TestAtomicDispatchRejectsExpiredIdleClaimsAndSerializesCompetingIntents(t *testing.T) {
	db, server := setup(t)
	a := newWriter(t, nil)
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.key); err != nil {
		t.Fatal(err)
	}
	requireWriter(t, server, a.sign("dispatch", "1", randomToken(), "submit", randomToken()), 409)
	requireWriter(t, server, a.sign("claim", "1", "", "", ""), 200)
	commands := []wire.SignedWriterCommand{
		a.sign("dispatch", "2", randomToken(), "submit", randomToken()),
		a.sign("dispatch", "2", randomToken(), "submit", randomToken()),
	}
	statuses := make([]int, 2)
	var wg sync.WaitGroup
	for i := range commands {
		wg.Add(1)
		go func() { defer wg.Done(); statuses[i], _ = writerCall(t, server, commands[i]) }()
	}
	wg.Wait()
	if !((statuses[0] == 200 && statuses[1] == 409) || (statuses[0] == 409 && statuses[1] == 200)) {
		t.Fatal("competing intents acquired dispatch authority", statuses)
	}
	var count int
	if err := db.Pool.QueryRow(context.Background(), `SELECT count(*) FROM arket_v1.writer_operations WHERE key=$1`, a.key).Scan(&count); err != nil || count != 1 {
		t.Fatal("rejected dispatch left partial authority", count, err)
	}
}

func TestWriterRecoveryTransfersOnlyExactIntentAndCancelsOnlyUnsentAuthority(t *testing.T) {
	db, server := setup(t)
	a := newWriter(t, nil)
	b := newWriter(t, a.root)
	op, digest := randomToken(), randomToken()
	requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
	requireWriter(t, server, a.sign("authorize", "1", op, "submit", digest), 200)
	requireWriter(t, server, b.sign("resume", "1", op, "submit", digest), 409)
	requireWriter(t, server, b.sign("reconcile", "1", op, "submit", digest), 409) // No client completion boolean.
	requireWriter(t, server, a.sign("cancel", "1", op, "submit", digest), 200)
	requireWriter(t, server, a.sign("dispatch", "1", op, "submit", digest), 409)
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 409)
	requireWriter(t, server, a.sign("release", "1", "", "", ""), 200)
	requireWriter(t, server, b.sign("claim", "1", "", "", ""), 200)
	other, nextDigest := randomToken(), randomToken()
	requireWriter(t, server, b.sign("dispatch", "2", other, "submit", nextDigest), 200)
	if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, a.key); err != nil {
		t.Fatal(err)
	}
	requireWriter(t, server, a.sign("cancel", "2", other, "submit", nextDigest), 409)
	requireWriter(t, server, a.sign("resume", "2", other, "submit", randomToken()), 409)
	requireWriter(t, server, a.sign("resume", "2", other, "submit", nextDigest), 200)
	requireWriter(t, server, b.sign("dispatch", "2", other, "submit", nextDigest), 409)
	requireWriter(t, server, a.sign("dispatch", "3", randomToken(), "submit", randomToken()), 409)
	requireWriter(t, server, a.sign("dispatch", "3", other, "submit", randomToken()), 409)
	requireWriter(t, server, a.sign("dispatch", "3", other, "finalize", randomToken()), 200)
	var dispatched bool
	if err := db.Pool.QueryRow(context.Background(), `SELECT dispatched FROM arket_v1.writer_operations WHERE key=$1 AND operation_id=$2 AND phase='submit'`, a.key, other).Scan(&dispatched); err != nil || !dispatched {
		t.Fatal("handover reset dispatch evidence", err)
	}
}

func TestClearingIntentRetainsOnlyExistingOwnerLease(t *testing.T) {
	for _, scenario := range []string{"owner", "expired", "foreign"} {
		t.Run(scenario, func(t *testing.T) {
			db, server := setup(t)
			a := newWriter(t, nil)
			var claimed wire.WriterState
			json.Unmarshal(requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200), &claimed)
			op, digest := randomToken(), randomToken()
			requireWriter(t, server, a.sign("authorize", "1", op, "submit", digest), 200)
			actor := a
			if scenario != "owner" {
				if _, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at=now()-interval '1 second' WHERE key=$1`, a.key); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "foreign" {
				actor = newWriter(t, a.root)
			}
			var cleared wire.WriterState
			json.Unmarshal(requireWriter(t, server, actor.sign("cancel", "1", op, "submit", digest), 200), &cleared)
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
