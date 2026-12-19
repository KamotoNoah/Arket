package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/jackc/pgx/v5/pgxpool"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCoordinatorRecoveryExactDurabilityAndAuthenticatedArchive(t *testing.T) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	api := &API{Store: db, Hub: &Hub{}, Fixture: true, TradeAuthority: authority}
	server := httptest.NewServer(api.testHandler(nil))
	defer server.Close()
	account := newWriter(t, nil)
	payload := `{"event":{"content":"encrypted fixture material"}}`
	h := sha256.Sum256([]byte(payload))
	record := wire.CoordinatorRecovery{Network: market.Network, Coordinator: market.Coordinator, Authority: authority.PublicKey,
		Account: account.key, Actor: account.key, TradeId: "00000001-0000-4000-8000-000000000001", Generation: "00000001-0000-4000-8000-000000000002",
		OperationId: randomToken(), Phase: "submit", RequestDigest: randomToken(), Recipient: account.key, Payload: payload, Digest: hex.EncodeToString(h[:])}
	record.Signature = hex.EncodeToString(ed25519.Sign(account.root, market.RecoveryBytes(record)))
	record.ActorSignature = record.Signature
	if err := market.ValidateRecovery(record, authority.PublicKey); err != nil {
		t.Fatal(err)
	}
	stored, err := authority.RecoveryReceipt(context.Background(), record)
	if err != nil {
		t.Fatal(err)
	}
	stored, err = db.SaveCoordinatorRecovery(context.Background(), stored)
	if err != nil {
		t.Fatal(err)
	}
	// Lost HTTP reply: exact retry must return the original durable signature.
	again, _ := authority.RecoveryReceipt(context.Background(), record)
	again, err = db.SaveCoordinatorRecovery(context.Background(), again)
	if err != nil || again.Signature != stored.Signature {
		t.Fatal("exact retry changed its storage receipt", err)
	}
	var archive wire.CoordinatorArchive
	if err = json.Unmarshal(requireWriter(t, server, account.sign("archive", "0", "", "", ""), 200), &archive); err != nil || len(archive.Records) != 1 || archive.Network != market.Network || archive.Coordinator != market.Coordinator {
		t.Fatal("account could not recover its encrypted record", err)
	}
	keyBytes, _ := hex.DecodeString(authority.PublicKey)
	key, _ := schnorr.ParsePubKey(keyBytes)
	signatureBytes, _ := hex.DecodeString(archive.Records[0].Signature)
	signature, _ := schnorr.ParseSignature(signatureBytes)
	digest := sha256.Sum256(market.RecoveryBytes(record))
	if !signature.Verify(digest[:], key) {
		t.Fatal("receipt does not bind exact storage")
	}
	other := newWriter(t, nil)
	if err = json.Unmarshal(requireWriter(t, server, other.sign("archive", "0", "", "", ""), 200), &archive); err != nil || len(archive.Records) != 0 {
		t.Fatal("archive leaked another account's recovery", err)
	}
	changed := stored
	changed.Recovery.RequestDigest = randomToken()
	if _, err = db.SaveCoordinatorRecovery(context.Background(), changed); err == nil {
		t.Fatal("conflicting bytes replaced exact recovery")
	}
	changed.Recovery = record
	changed.Recovery.Generation = "00000001-0000-4000-8000-000000000003"
	if market.ValidateRecovery(changed.Recovery, authority.PublicKey) == nil {
		t.Fatal("changed generation retained authority")
	}
	// SQL commit failure cannot produce a usable durable receipt.
	if _, err = db.Pool.Exec(context.Background(), `CREATE FUNCTION arket_v1.reject_recovery() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.command_id LIKE 'recovery:%' THEN RAISE EXCEPTION 'fixture storage unavailable'; END IF; RETURN NEW; END $$`); err != nil {
		t.Fatal(err)
	}
	if _, err = db.Pool.Exec(context.Background(), `CREATE TRIGGER reject_recovery BEFORE INSERT ON arket_v1.commands FOR EACH ROW EXECUTE FUNCTION arket_v1.reject_recovery()`); err != nil {
		t.Fatal(err)
	}
	changed.Recovery.OperationId = randomToken()
	if _, err = db.SaveCoordinatorRecovery(context.Background(), changed); err == nil {
		t.Fatal("failed storage was acknowledged")
	}
}

func insertWriterTrade(t *testing.T, db *store.Store, c wire.WriterCommand, maker string) {
	t.Helper()
	details, err := json.Marshal(market.TradeDetails{Generation: c.Scope.Generation, Maker: market.Participant{Actor: maker}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details) VALUES($1,'draft','buyer',$2,100000,'USD',10000,$4,true,$3)`, c.Scope.TradeId, maker, string(details), market.PolicyID); err != nil {
		t.Fatal(err)
	}
}

func TestWriterDispatchWithOneConnection(t *testing.T) {
	for _, path := range []string{"trade", "take funding", "take return"} {
		t.Run(path, func(t *testing.T) {
			db, _ := setup(t)
			cfg := db.Pool.Config()
			cfg.MaxConns = 1
			pool, err := pgxpool.NewWithConfig(t.Context(), cfg)
			if err != nil {
				t.Fatal(err)
			}
			defer pool.Close()
			authority, err := market.NewAuthority("")
			if err != nil {
				t.Fatal(err)
			}
			transport := &executionTransport{}
			api := &API{Store: &store.Store{Pool: pool}, TradeAuthority: authority, Offchain: transport}
			device := newWriter(t, nil)
			device.authority = authority.PublicKey
			device.scope = scopedCommand(wire.WriterCommand{Key: device.key}, "00000001-0000-4000-8000-000000000001").Scope
			id, payload, final := executionPayload(t, 0)
			submit := executionCommand(device, "1", id, "submit", payload)
			c := submit.Authorization.Command
			maker := device.key
			grant := store.TakeWriterGrant{Actor: device.key, Funding: id, Return: randomToken()}
			if path != "trade" {
				// A taker can have a grant before becoming a participant.
				maker = newWriter(t, nil).key
				if path == "take return" {
					grant.Funding, grant.Return = grant.Return, id
				}
				raw, err := json.Marshal(grant)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := pool.Exec(t.Context(), `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,202,$4)`,
					market.WriterKey(c), "take-writer:"+id, randomToken(), raw); err != nil {
					t.Fatal(err)
				}
			}
			insertWriterTrade(t, api.Store, c, maker)
			if out, err := api.Store.Writer(t.Context(), device.sign("claim", "0", "", "", "").Command); err != nil || out.Status != 200 {
				t.Fatal("claim", out.Status, err)
			}
			execute := func(request wire.WriterExecution, want int) applicationResult {
				t.Helper()
				ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
				defer cancel()
				out, failure := api.executeWriterCall(ctx, request)
				if failure != nil || out.Status != want || ctx.Err() != nil {
					t.Fatalf("%s received %d %s, want %d: %v, %v", request.Authorization.Command.Phase, out.Status, out.Body, want, failure, ctx.Err())
				}
				return out
			}
			if path == "take return" {
				// The grant alone cannot authorize a return.
				if out := execute(submit, 503); !strings.Contains(string(out.Body), "financial_not_started") || transport.submits != 0 {
					t.Fatal("return started without coordinator authorization")
				}
				if _, err := pool.Exec(t.Context(), `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES ($1,$2,$3,200,$4)`,
					authority.PublicKey, "take-return:"+grant.Funding, randomToken(), []byte("{}")); err != nil {
					t.Fatal(err)
				}
			}
			for _, request := range []wire.WriterExecution{submit, executionCommand(device, "1", id, "finalize", final)} {
				blocked := request
				if path != "trade" && request.Authorization.Command.Phase == "finalize" {
					cmd := wire.TradeCommand{Network: market.Network, Coordinator: market.Coordinator, CommandId: device.scope.TradeId,
						TradeId: device.scope.TradeId, Actor: device.key, Action: "complete", ExpectedRevision: "1", Payload: completionPayload(device.scope.Generation, id)}
					blocked.Completion = &wire.SignedTradeCommand{Command: cmd, Signature: hex.EncodeToString(ed25519.Sign(device.root, market.TradeCommandBytes(cmd)))}
					execute(blocked, 503)
					if transport.finalizes != 0 {
						t.Fatal("standalone take admitted a trade completion")
					}
				}
				first := execute(request, 200)
				transport.preflightFail = true
				again := execute(request, 200)
				if blocked.Completion != nil {
					execute(blocked, 409)
				}
				transport.preflightFail = false
				if first.Replayed || !again.Replayed || string(first.Body) != string(again.Body) || first.Recovery.Signature == "" || first.Recovery.Signature != again.Recovery.Signature {
					t.Fatal("exact replay changed the saved result or recovery receipt")
				}
			}
			if transport.submits != 1 || transport.finalizes != 1 {
				t.Fatalf("provider received %d submits and %d finalizations", transport.submits, transport.finalizes)
			}
		})
	}
}

func TestCurrentTradeDispatchInterruptionAndScopedHandover(t *testing.T) {
	for _, interrupted := range []bool{false, true} {
		t.Run(map[bool]string{false: "lost browser reply", true: "lost provider reply"}[interrupted], func(t *testing.T) {
			db, server, a := setupTradeWriter(t)
			api := fixtureAPI(server)
			transport := &executionTransport{entered: make(chan struct{}), release: make(chan struct{}), fail: interrupted}
			api.Offchain = transport
			b := a.otherDevice(t)
			requireWriter(t, server, a.sign("claim", "0", "", "", ""), 200)
			id, payload, _ := executionPayload(t, 0)
			request := executionCommand(a, "1", id, "submit", payload)
			transport.preflightFail = true
			if reply := executeCall(t, server, request, 503); !strings.Contains(string(reply), `"financial_not_started"`) || transport.submits != 0 {
				t.Fatal("failed preflight reached the provider or reported an uncertain submission")
			}
			transport.preflightFail = false
			want := 200
			if interrupted {
				want = 409
			}
			finished := make(chan []byte, 1)
			caller, disconnect := context.WithTimeout(context.Background(), 5*time.Second)
			defer disconnect()
			go func() {
				reply, failure := api.executeWriterCall(caller, request)
				if failure != nil || reply.Status != want {
					t.Errorf("original call: status %d, failure %v", reply.Status, failure)
				}
				finished <- reply.Body
			}()
			<-transport.entered
			disconnect()
			admission, _ := transport.preflight.Deadline()
			dispatch, bounded := transport.submit.Deadline()
			if transport.preflight.Err() == nil || transport.submit.Err() != nil || !bounded || !dispatch.After(admission) {
				t.Error("a committed submit must keep its own bounded provider budget after the caller stops")
			}
			// The ciphertext and exact input set already committed before transport.
			archive, err := db.CoordinatorArchive(context.Background(), a.key, "")
			if err != nil || len(archive.Records) != 1 {
				t.Fatal("effect preceded durable recovery", err)
			}
			var points []string
			if err = db.Pool.QueryRow(context.Background(), `SELECT input_points FROM arket_v1.writer_operations WHERE key=$1`, market.WriterKey(request.Authorization.Command)).Scan(&points); err != nil || len(points) != 1 {
				t.Fatal("input reservation missing", err)
			}
			if _, err = db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at='epoch' WHERE key=$1`, market.WriterKey(request.Authorization.Command)); err != nil {
				t.Fatal(err)
			}
			handover := make(chan struct{})
			go func() {
				requireWriter(t, server, b.sign("resume", "1", id, "submit", request.Authorization.Command.Digest), 200)
				close(handover)
			}()
			waitForInputLockWaiter(t, db)
			close(transport.release)
			original := <-finished
			<-handover
			executeCall(t, server, request, 409) // Old device cannot use a cached success.
			exact := executeCall(t, server, executionCommand(b, "2", id, "submit", payload), want)
			if transport.submits != 1 {
				t.Fatal("uncertain transport repeated", transport.submits)
			}
			if !interrupted && string(original) != string(exact) {
				t.Fatal("lost reply changed exact result")
			}
			var state wire.WriterState
			if err = json.Unmarshal(requireWriter(t, server, b.sign("status", "0", "", "", ""), 200), &state); err != nil || state.ActiveOperation != id {
				t.Fatal("lost reply cleared its fence", err)
			}
		})
	}
}

func scopedCommand(c wire.WriterCommand, trade string) wire.WriterCommand {
	c.Scope = &struct {
		Actor      string `json:"actor"`
		Generation string `json:"generation"`
		TradeId    string `json:"trade_id"`
	}{Actor: c.Key, Generation: "00000001-0000-4000-8000-000000000002", TradeId: trade}
	return c
}

func TestOverlappingTradeInputsStayReservedAcrossWriters(t *testing.T) {
	db, server, first := setupTradeWriter(t)
	second := first.otherDevice(t)
	c := scopedCommand(wire.WriterCommand{Key: first.key}, "00000001-0000-4000-8000-000000000003")
	second.scope = c.Scope
	insertWriterTrade(t, db, c, first.key)
	for _, writer := range []writerDevice{first, second} {
		requireWriter(t, server, writer.sign("claim", "0", "", "", ""), 200)
	}
	id, payload, _ := executionPayload(t, 0)
	executeCall(t, server, executionCommand(first, "1", id, "submit", payload), 200)
	if reply := executeCall(t, server, executionCommand(second, "1", id, "submit", payload), 409); !strings.Contains(string(reply), "financial_inputs_reserved") {
		t.Fatalf("other writer could use an overlapping input: %s", reply)
	}
	id, payload, _ = executionPayload(t, 1)
	executeCall(t, server, executionCommand(second, "1", id, "submit", payload), 200)
	if got := fixtureAPI(server).Offchain.(*executionTransport).submits; got != 2 {
		t.Fatalf("dispatched %d effects", got)
	}
}

// Store-level fixtures exercise admission separately from signature checks.
func fixtureDispatch(c wire.WriterCommand) store.TradeDispatch {
	record := wire.CoordinatorRecovery{Account: c.Key, Actor: c.Scope.Actor, TradeId: c.Scope.TradeId, Generation: c.Scope.Generation,
		OperationId: c.OperationId, Phase: string(c.Phase), RequestDigest: c.Digest, Digest: randomToken(), Payload: `{"ciphertext":"fixture"}`}
	return store.TradeDispatch{StoredCoordinatorRecovery: wire.StoredCoordinatorRecovery{Recovery: record, Signature: "fixture storage receipt"},
		CheckTrade: func(wire.Trade, bool) error { return nil }}
}

func TestEncryptedRecoveryAndInputReservationCommitBeforeEffect(t *testing.T) {
	db, server, device := setupTradeWriter(t)
	requireWriter(t, server, device.sign("claim", "0", "", "", ""), 200)
	command := device.sign("dispatch", "1", randomToken(), "submit", randomToken()).Command
	dispatch := fixtureDispatch(command)
	ctx := context.Background()
	effects := 0
	ready := func(context.Context) error { return nil }
	effect := func(context.Context) ([]byte, error) { effects++; return []byte(`{}`), nil }
	point := strings.Repeat("14", 32) + ":0"
	if _, err := db.Writer(ctx, command); err == nil {
		t.Fatal("metadata-only writer admitted financial work")
	}
	for _, partial := range []store.TradeDispatch{{StoredCoordinatorRecovery: dispatch.StoredCoordinatorRecovery}, {CheckTrade: dispatch.CheckTrade}} {
		if _, err := db.ExecuteWriter(ctx, command, partial, ready, effect, point); err == nil || effects != 0 {
			t.Fatal("incomplete dispatch reached the writer")
		}
	}
	if _, err := db.Pool.Exec(ctx, `CREATE FUNCTION arket_v1.reject_record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.command_id LIKE 'recovery:%' THEN RAISE EXCEPTION 'fixture storage unavailable'; END IF; RETURN NEW; END $$`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Pool.Exec(ctx, `CREATE TRIGGER reject_record BEFORE INSERT ON arket_v1.commands FOR EACH ROW EXECUTE FUNCTION arket_v1.reject_record()`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecuteWriter(ctx, command, dispatch, ready, effect, point); err == nil || effects != 0 {
		t.Fatal("failed storage started an effect", err, effects)
	}
	var count int
	if err := db.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.writer_operations`).Scan(&count); err != nil || count != 0 {
		t.Fatal("failed transaction left partial dispatch state", err, count)
	}
	if _, err := db.Pool.Exec(ctx, `DROP TRIGGER reject_record ON arket_v1.commands`); err != nil {
		t.Fatal(err)
	}
	ready = func(context.Context) error {
		archive, err := db.CoordinatorArchive(ctx, device.key, "")
		if err != nil || len(archive.Records) != 1 {
			t.Fatal("recovery was not durable before preflight", err)
		}
		var inputs []string
		if err := db.Pool.QueryRow(ctx, `SELECT input_points FROM arket_v1.writer_operations WHERE key=$1`, market.WriterKey(command)).Scan(&inputs); err != nil || len(inputs) != 1 || inputs[0] != point {
			t.Fatal("input reservation missing before effect", err)
		}
		return nil
	}
	first, err := db.ExecuteWriter(ctx, command, dispatch, ready, effect, point)
	if err != nil || first.Status != 200 || first.RecoverySignature != dispatch.Signature || effects != 1 {
		t.Fatal("durable effect failed", err, first.Status, effects)
	}
	// Lost response retries use the exact saved result, never another transmission.
	second, err := db.ExecuteWriter(ctx, command, dispatch, ready, effect, point)
	if err != nil || second.Status != 200 || string(first.Body) != string(second.Body) || effects != 1 {
		t.Fatal("exact retry repeated an effect", err, effects)
	}
}

func TestCoordinatorArchiveCursorResumesCommittedAppends(t *testing.T) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	account := newWriter(t, nil)
	var last wire.StoredCoordinatorRecovery
	save := func(i int) {
		t.Helper()
		payload := `{"event":{"content":"public fixture ciphertext"}}`
		h := sha256.Sum256([]byte(payload))
		r := wire.CoordinatorRecovery{Network: market.Network, Coordinator: market.Coordinator, Authority: authority.PublicKey, Account: account.key, Actor: account.key,
			TradeId: "00000001-0000-4000-8000-000000000001", Generation: "00000001-0000-4000-8000-000000000002", OperationId: fmt.Sprintf("%064x", i+1),
			Phase: "submit", RequestDigest: randomToken(), Recipient: account.key, Payload: payload, Digest: hex.EncodeToString(h[:])}
		payloadDigest := sha256.Sum256([]byte(r.Payload))
		r.Digest = hex.EncodeToString(payloadDigest[:])
		r.Signature = hex.EncodeToString(ed25519.Sign(account.root, market.RecoveryBytes(r)))
		r.ActorSignature = r.Signature
		last, err = authority.RecoveryReceipt(context.Background(), r)
		if err == nil {
			last, err = db.SaveCoordinatorRecovery(context.Background(), last)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 40; i++ {
		save(i)
	}
	first, err := db.CoordinatorArchive(context.Background(), account.key, "")
	if err != nil || len(first.Records) != 32 || first.Next == nil || *first.Next != first.Cursor {
		t.Fatal("first page", err)
	}
	second, err := db.CoordinatorArchive(context.Background(), account.key, first.Cursor)
	if err != nil || len(second.Records) != 8 || second.Next != nil {
		t.Fatal("final page", err)
	}
	// Hash-sorted IDs can be smaller than the final cursor. Insertion/commit order
	// still returns every append after the old, durably saved checkpoint.
	save(40)
	appended, err := db.CoordinatorArchive(context.Background(), account.key, second.Cursor)
	if err != nil || len(appended.Records) != 1 || appended.Records[0].Recovery.OperationId != last.Recovery.OperationId {
		t.Fatal("append skipped", err)
	}
	before := appended.Cursor
	if _, err = db.SaveCoordinatorRecovery(context.Background(), last); err != nil {
		t.Fatal(err)
	}
	empty, err := db.CoordinatorArchive(context.Background(), account.key, before)
	if err != nil || len(empty.Records) != 0 || empty.Cursor != before {
		t.Fatal("retry created a new position", err)
	}
}

func TestTypedRecoveryRetainsReceiptAcrossTradeRefusalAndReplay(t *testing.T) {
	f := fundedCancellation(t, "buyer", "funded")
	d, _ := market.ReadDetails(f.trade)
	// A second publication is invalid in a funded trade, but exact recovery
	// storage precedes that state refusal and its receipt must survive it.
	signed := tradeSigned(f.buyer, f.trade, "publish", market.TradePayload{})
	api := &API{Store: f.db, Hub: &Hub{}, TradeAuthority: f.authority, Fixture: true,
		WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
	in := recoveryInput{signed.Recovery, signed.Command.Actor, f.trade.Id, d.Generation, signed.Command.CommandId, "publish", market.TradeDigest(signed.Command)}
	stored, err := api.saveRecovery(context.Background(), in)
	if err != nil || stored.Signature == "" {
		t.Fatalf("typed recovery: %v", err)
	}
	again, err := api.saveRecovery(context.Background(), in)
	if err != nil || again.Signature != stored.Signature {
		t.Fatal("replay changed storage receipt", err)
	}
	result, rejected := api.applyTradeCall(context.Background(), authSession{Actor: f.buyer.actor, Actors: []string{f.buyer.actor}}, signed)
	if rejected == nil || result.Recovery.Signature != stored.Signature {
		t.Fatal("state refusal lost storage receipt", rejected)
	}
	in.Generation = "00000001-0000-4000-8000-000000000099"
	if _, err := api.saveRecovery(context.Background(), in); err == nil || err.Code != "recovery_invalid" {
		t.Fatal("wrong binding admitted", err)
	}
}

func TestCoordinatorArchiveComposesBytePagesWithoutLosingRecords(t *testing.T) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	account := newWriter(t, nil)
	for i := 0; i < 8; i++ {
		payload, _ := json.Marshal(map[string]any{"event": map[string]string{"content": strings.Repeat("界", 350000)}})
		h := sha256.Sum256(payload)
		r := wire.CoordinatorRecovery{Network: market.Network, Coordinator: market.Coordinator, Authority: authority.PublicKey, Account: account.key, Actor: account.key, TradeId: "00000001-0000-4000-8000-000000000001", Generation: "00000001-0000-4000-8000-000000000002", OperationId: fmt.Sprintf("%064x", i+1), Phase: "submit", RequestDigest: randomToken(), Recipient: account.key, Payload: string(payload), Digest: hex.EncodeToString(h[:])}
		payloadDigest := sha256.Sum256([]byte(r.Payload))
		r.Digest = hex.EncodeToString(payloadDigest[:])
		r.Signature = hex.EncodeToString(ed25519.Sign(account.root, market.RecoveryBytes(r)))
		r.ActorSignature = r.Signature
		stored, err := authority.RecoveryReceipt(context.Background(), r)
		if err == nil {
			_, err = db.SaveCoordinatorRecovery(context.Background(), stored)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	cursor := ""
	seen := map[string]bool{}
	pages := 0
	for {
		page, err := db.CoordinatorArchive(context.Background(), account.key, cursor)
		if err != nil {
			t.Fatal(err)
		}
		pages++
		raw, _ := json.Marshal(page)
		if len(raw) > 5<<20 {
			t.Fatal("archive page exceeds composable envelope size")
		}
		if len(page.Records) == 0 {
			t.Fatal("nonterminal empty page")
		}
		for _, row := range page.Records {
			if seen[row.Recovery.OperationId] {
				t.Fatal("record repeated")
			}
			seen[row.Recovery.OperationId] = true
		}
		if page.Next == nil {
			break
		}
		if *page.Next != page.Cursor || page.Cursor == cursor {
			t.Fatal("cursor did not advance")
		}
		cursor = page.Cursor
	}
	if len(seen) != 8 || pages < 3 {
		t.Fatal("byte paging lost history", len(seen), pages)
	}
}

func TestRecentTradesUsesCommittedOrderAndAccountRecoveryBindings(t *testing.T) {
	f := fundedCancellation(t, "buyer", "funded")
	account := newWriter(t, nil)
	ctx := context.Background()
	d, _ := market.ReadDetails(f.trade)
	for i := 0; i < 12; i++ {
		// UUID order deliberately opposes commit order.
		id := fmt.Sprintf("%08x-0000-4000-8000-000000000001", 100-i)
		_, err := f.db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window) SELECT $1,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window FROM arket_v1.trades WHERE id=$2`, id, f.trade.Id)
		if err != nil {
			t.Fatal(err)
		}
		r := wire.CoordinatorRecovery{Network: market.Network, Coordinator: market.Coordinator, Authority: f.authority.PublicKey, Account: account.key, Actor: f.buyer.actor, TradeId: id, Generation: d.Generation, OperationId: fmt.Sprintf("%064x", i+1), Phase: "submit", RequestDigest: randomToken(), Recipient: account.key, Payload: `{"encrypted":"fixture"}`, Digest: randomToken()}
		payloadDigest := sha256.Sum256([]byte(r.Payload))
		r.Digest = hex.EncodeToString(payloadDigest[:])
		r.Signature = hex.EncodeToString(ed25519.Sign(account.root, market.RecoveryBytes(r)))
		r.ActorSignature = hex.EncodeToString(ed25519.Sign(f.buyer.key, market.RecoveryBytes(r)))
		stored, err := f.authority.RecoveryReceipt(ctx, r)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = f.db.SaveCoordinatorRecovery(ctx, stored); err != nil {
			t.Fatal(err)
		}
		if _, err = f.db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at) VALUES ('trade_changed',$1,1,$2,clock_timestamp())`, id, []string{f.buyer.actor}); err != nil {
			t.Fatal(err)
		}
	}
	api := &API{Store: f.db}
	proof := account.sign("archive", "0", "", "", "")
	out, failure := api.snapshotCall(ctx, authSession{}, snapshotInput{Recent: true, Authorization: &proof})
	if failure != nil || len(out.Trades) != 10 {
		t.Fatalf("recent projection: %d / %v", len(out.Trades), failure)
	}
	if out.Trades[0].Id != "00000059-0000-4000-8000-000000000001" {
		t.Fatal("UUID order replaced committed recency")
	}
	for i, trade := range out.Trades {
		if trade.EventAt == nil || trade.EventSeq == nil || trade.Details == nil || i > 0 && (len(*trade.EventSeq) > len(*out.Trades[i-1].EventSeq) || len(*trade.EventSeq) == len(*out.Trades[i-1].EventSeq) && *trade.EventSeq >= *out.Trades[i-1].EventSeq) {
			t.Fatal("missing or misordered full committed metadata")
		}
	}
	known := map[string]string{out.Trades[0].Id: out.Trades[0].Revision, out.Trades[1].Id: "0"}
	delta, failure := api.snapshotCall(ctx, authSession{}, snapshotInput{Recent: true, Authorization: &proof, Known: known})
	if failure != nil || len(delta.Trades) != len(out.Trades) || delta.Cursor != out.Cursor {
		t.Fatal("revision hints changed the recent page")
	}
	for i, row := range delta.Trades {
		full := out.Trades[i]
		if row.Id != full.Id || row.EventSeq == nil || *row.EventSeq != *full.EventSeq || row.EventAt == nil || *row.EventAt != *full.EventAt || (row.Details == nil) != (i == 0) {
			t.Fatal("revision hints lost metadata or suppressed changed details")
		}
	}
	// A later commit can have an earlier timestamp. Use one event for both
	// pieces of metadata, just like opening a participant trade.
	changed := out.Trades[1].Id
	stamp := time.Now().UTC().Add(-time.Hour).Truncate(time.Microsecond)
	var seq string
	err := f.db.Pool.QueryRow(ctx, `WITH changed AS (
 UPDATE arket_v1.trades SET revision=revision+1 WHERE id=$1 RETURNING id,revision)
 INSERT INTO arket_v1.events(kind,trade_id,revision,audience,occurred_at)
 SELECT 'trade_changed',id,revision,$2,$3 FROM changed RETURNING seq::text`, changed, []string{f.buyer.actor}, stamp).Scan(&seq)
	if err != nil {
		t.Fatal(err)
	}
	known[changed] = out.Trades[1].Revision
	latest, failure := api.snapshotCall(ctx, authSession{}, snapshotInput{Recent: true, Authorization: &proof, Known: known})
	if failure != nil || len(latest.Trades) != 10 || latest.Cursor != seq {
		t.Fatal("new commit missing despite previous revision hint")
	}
	first := latest.Trades[0]
	if first.Id != changed || first.Details == nil || first.EventAt == nil || *first.EventAt != stamp.Format(time.RFC3339Nano) || first.EventSeq == nil || *first.EventSeq != seq {
		t.Fatal("recent trade event time, sequence and changed details must refer to the same commit")
	}
	for _, invalid := range []map[string]string{{changed: "not a revision"}, {"unknown": "1"}} {
		if _, failure = api.snapshotCall(ctx, authSession{}, snapshotInput{Recent: true, Authorization: &proof, Known: invalid}); failure == nil || failure.Status != 400 {
			t.Fatal("invalid revision hint reached the account query")
		}
	}
	// Full-size opaque evidence must not turn a bounded recent read into an
	// oversized transport reply. Account bindings and each returned row stay exact.
	d.Evidence = map[string]wire.SignedTradeCommand{f.buyer.actor: tradeSigned(f.buyer, f.trade, "evidence", market.TradePayload{Generation: d.Generation, Ciphers: []string{strings.Repeat("A", 1400<<10)}})}
	large, err := json.Marshal(d)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=$1 WHERE id!=$2`, string(large), f.trade.Id); err != nil {
		t.Fatal(err)
	}
	bounded, failure := api.snapshotCall(ctx, authSession{}, snapshotInput{Recent: true, Authorization: &proof})
	if failure != nil || len(bounded.Trades) == 0 || len(bounded.Trades) >= 10 {
		t.Fatalf("bounded recent ciphertext: %d / %v", len(bounded.Trades), failure)
	}
	for _, trade := range bounded.Trades {
		if trade.Details == nil || *trade.Details != string(large) {
			t.Fatal("recent projection truncated a signed record")
		}
	}
	payload, err := json.Marshal(bounded)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = newServiceMessage(wire.ServiceResponse{Payload: string(payload)}, time.Now().Add(time.Minute).Unix()); err != nil {
		t.Fatal("recent reply exceeded the real transport bound", err)
	}
	other := newWriter(t, nil)
	otherProof := other.sign("archive", "0", "", "", "")
	isolated, failure := api.snapshotCall(ctx, authSession{}, snapshotInput{Recent: true, Authorization: &otherProof})
	if failure != nil || len(isolated.Trades) != 0 {
		t.Fatal("another account received trade history")
	}
	proof.DeviceSignature = strings.Repeat("0", 128)
	if _, failure = api.snapshotCall(ctx, authSession{}, snapshotInput{Recent: true, Authorization: &proof}); failure == nil || failure.Status != 403 {
		t.Fatal("unauthenticated account read accepted")
	}
}

func TestCoordinatorArchiveAdmissionCoverage(t *testing.T) {
	db, _ := setup(t)
	ctx := context.Background()
	account := newWriter(t, nil)
	check := func(complete bool) {
		t.Helper()
		page, err := db.CoordinatorArchive(ctx, account.key, "")
		if err != nil || page.Complete != complete || page.Account != account.key || page.Network != market.Network {
			t.Fatalf("coverage: %+v %v", page, err)
		}
	}
	check(true)
	key := market.TradeWriterKey(account.key, "fixture", "generation")
	if _, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at) VALUES($1,'fixture',1,now())`, key); err != nil {
		t.Fatal(err)
	}
	check(true)
	insert := func(id string) error {
		_, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,account_key,input_points)
            VALUES($1,$2,'submit','exact',$3,ARRAY[$4::text])`, key, id, account.key, account.key+":0")
		return err
	}
	if err := insert("pending"); err != nil {
		t.Fatal(err)
	}
	check(false)
	if err := insert("another"); err == nil || !strings.Contains(err.Error(), "writer_active_submit") {
		t.Fatal("a single writer could have two active submissions", err)
	}
	if _, err := db.Pool.Exec(ctx, `UPDATE arket_v1.writer_operations SET completed=true WHERE key=$1`, key); err != nil {
		t.Fatal(err)
	}
	check(false)
	stored := wire.StoredCoordinatorRecovery{Recovery: wire.CoordinatorRecovery{Account: account.key, Actor: account.key, TradeId: "fixture", OperationId: "pending", Phase: "submit", RequestDigest: "exact"}}
	if _, err := db.SaveCoordinatorRecovery(ctx, stored); err != nil {
		t.Fatal(err)
	}
	check(true)
	if _, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.trades(id,state,maker_role,maker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture) VALUES('fixture','draft','buyer',$1,100000,'USD',10000,$2,true)`, account.key, market.PolicyID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.events(kind,trade_id,revision,actor,action,command_id,state,audience) VALUES('trade_changed','fixture',1,$1,'funding','lost-accepted', 'draft','{}')`, account.key); err != nil {
		t.Fatal(err)
	}
	check(false)
	stored.Recovery.OperationId = "lost-accepted"
	stored.Recovery.Phase = "funding"
	if _, err := db.SaveCoordinatorRecovery(ctx, stored); err != nil {
		t.Fatal(err)
	}
	check(true)
	textPointer := func(value string) *string { return &value }
	// An older authentic funding record cannot cover a newer pending contribution.
	if _, err := db.Pool.Exec(ctx, `UPDATE arket_v1.trades SET details=jsonb_build_object('funding',jsonb_build_object($1::text,jsonb_build_object('operation','unsent','locks','[]'::jsonb)))::text WHERE id='fixture'`, account.key); err != nil {
		t.Fatal(err)
	}
	check(false)
	receipt, _ := json.Marshal(wire.Receipt{Trade: wire.Trade{Id: "fixture", Details: textPointer(`{"funding":{"` + account.key + `":{"operation":"older","locks":[]}}}`)}})
	if _, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result) VALUES($1,'lost-accepted','fixture',200,$2)`, account.key, receipt); err != nil {
		t.Fatal(err)
	}
	check(false)
	receipt, _ = json.Marshal(wire.Receipt{Trade: wire.Trade{Id: "fixture", Details: textPointer(`{"funding":{"` + account.key + `":{"operation":"unsent","locks":[]}}}`)}})
	if _, err := db.Pool.Exec(ctx, `UPDATE arket_v1.commands SET result=$2 WHERE actor=$1 AND command_id='lost-accepted'`, account.key, receipt); err != nil {
		t.Fatal(err)
	}
	check(true)
	if _, err := db.CoordinatorArchive(ctx, account.key, strings.Repeat("0", 63)+"f"); err == nil {
		t.Fatal("cursor beyond account head admitted")
	}
}
