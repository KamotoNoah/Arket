package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/deployment"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil"
	"github.com/btcsuite/btcd/btcutil/psbt"
	btcwire "github.com/btcsuite/btcd/wire"
	"net/http/httptest"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type tradeIndexer struct {
	filterPoints bool
	mu           sync.Mutex
	coins        []types.Vtxo
	reads        int
}

type deadlineIndexer struct {
	tradeIndexer
	read func(context.Context)
}

func (d *deadlineIndexer) GetVtxos(ctx context.Context, _ ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error) {
	d.read(ctx)
	return nil, context.DeadlineExceeded
}

func TestFundingObservationBoundsProviderWait(t *testing.T) {
	f := fundedCancellation(t, "buyer", "funded")
	details, err := market.ReadDetails(f.trade)
	if err != nil {
		t.Fatal(err)
	}
	for _, limit := range []time.Duration{20 * time.Second, 100 * time.Millisecond} {
		parent, cancel := context.WithTimeout(context.Background(), limit)
		read := false
		provider := &deadlineIndexer{read: func(ctx context.Context) {
			read = true
			deadline, ok := ctx.Deadline()
			remaining := time.Until(deadline)
			if !ok || remaining > min(limit, 5*time.Second) || remaining <= 0 {
				t.Errorf("unexpected funding observation deadline: %v", remaining)
			}
		}}
		api := &API{Ark: &ark.Observer{Indexer: provider}}
		_, err := api.checkLocks(parent, f.trade, details, details.Locks, time.Time{}, false)
		cancel()
		if !read || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("provider timeout did not refuse funding: %v", err)
		}
	}
}

func pendingPairing(t *testing.T) (cancellationFixture, types.Vtxo) {
	t.Helper()
	f := fundedCancellationFixture(t, "buyer", "matched", "", false, false)
	d, err := market.ReadDetails(f.trade)
	if err != nil {
		t.Fatal(err)
	}
	d.Outcome = "pairing"
	source := d
	source.Locks = slices.Clone(d.Locks[:1])
	outputs, err := market.PayoutOutputs(f.trade, source)
	if err != nil {
		t.Fatal(err)
	}
	tx := btcwire.NewMsgTx(3)
	tx.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{Index: 1}, nil, nil))
	tx.AddTxOut(outputs[0])
	tx.AddTxOut(btcwire.NewTxOut(0, []byte{0x51, 0x02, 0x4e, 0x73}))
	packet, err := psbt.NewFromUnsignedTx(tx)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := packet.B64Encode()
	if err != nil {
		t.Fatal(err)
	}
	d.Released = &market.Submission{SignedArkTx: encoded}
	pairing := tradeSigned(f.buyer, f.trade, "pair_bond", market.TradePayload{
		Generation: d.Generation, Locks: source.Locks, Payout: d.Released,
	})
	d.PairingConsent = &pairing
	market.PutDetails(&f.trade, d)
	if _, err := f.db.Pool.Exec(t.Context(), `UPDATE arket_v1.trades SET details=$1 WHERE id=$2`, f.trade.Details, f.trade.Id); err != nil {
		t.Fatal(err)
	}
	operation := tx.TxID()
	return f, types.Vtxo{Outpoint: types.Outpoint{Txid: operation}, Script: hex.EncodeToString(outputs[0].PkScript), Amount: uint64(outputs[0].Value)}
}

func TestTakerRecordsPairingAfterOutputSweep(t *testing.T) {
	f, coin := pendingPairing(t)
	operation := coin.Txid
	command := completionSigned(t, f.seller, f.trade, operation)
	f.reader.coins = nil
	f.seller.call(t, "command", command, 409, nil)
	// Ark confirms the exact output, but it is no longer spendable off-chain.
	coin.Swept, coin.ExpiresAt = true, time.Now().Add(-time.Minute)
	f.reader.coins = []types.Vtxo{coin}
	var receipt wire.Receipt
	f.seller.call(t, "command", command, 200, &receipt)
	got, err := market.ReadDetails(receipt.Trade)
	if err != nil || !got.MakerBondPaired || got.Outcome != "" || got.Released != nil || got.Locks[0].Txid != operation {
		t.Fatalf("paired output not recorded: %+v %v", got, err)
	}
	reads := f.reader.reads
	f.seller.call(t, "command", command, 200, &receipt)
	if f.reader.reads != reads {
		t.Fatal("completion receipt replay read the provider again")
	}
	lateMaker := completionSigned(t, f.buyer, f.trade, operation)
	var failure wire.Failure
	f.buyer.call(t, "command", lateMaker, 409, &failure)
	if failure.Code != "revision_changed" || f.reader.reads != reads {
		t.Fatalf("late maker did not receive the revision conflict without another provider read: %v", failure)
	}
}

// Race against the same trade, then simulate both clients losing their replies.
// Only the winning command may add its exact contribution or advance the row.
func raceTradeCommands(t *testing.T, before wire.Trade, reader *tradeIndexer, a *browser, first wire.SignedTradeCommand, b *browser, second wire.SignedTradeCommand) wire.Trade {
	t.Helper()
	clients := [2]*browser{a, b}
	commands := [2]wire.SignedTradeCommand{first, second}
	var replies [2]wire.ServiceResponse
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := range clients {
		wg.Go(func() {
			<-start
			replies[i] = clients[i].invoke("command", commands[i])
		})
	}
	close(start)
	wg.Wait()
	winner := 0
	if replies[1].Status == 200 {
		winner = 1
	}
	loser := 1 - winner
	if replies[winner].Status != 200 || replies[loser].Status != 409 {
		t.Fatalf("%s vs %s: got %d and %d", first.Command.Action, second.Command.Action, replies[0].Status, replies[1].Status)
	}
	reads := reader.reads
	var receipt wire.Receipt
	again := clients[winner].call(t, "command", commands[winner], 200, &receipt)
	if string(again) != replies[winner].Payload || reader.reads != reads {
		t.Fatal("replaying the winner changed its receipt or queried Ark again")
	}
	clients[loser].call(t, "command", commands[loser], 409, nil)
	current, err := a.api.Store.PublicTrade(t.Context(), before.Id)
	revision, parseErr := market.Decimal(before.Revision)
	won := commands[winner].Command
	if err != nil || parseErr != nil || current.Revision != strconv.FormatInt(revision+1, 10) ||
		receipt.CommandId != won.CommandId || receipt.Trade.Revision != current.Revision || receipt.Trade.State != current.State {
		t.Fatal("expected one committed transition matching the recovered receipt", err)
	}
	original, err := market.ReadDetails(before)
	if err != nil {
		t.Fatal(err)
	}
	want := original.Locks
	if won.Action == "match" {
		payload, err := market.DecodeTradePayload(won.Payload)
		if err != nil || len(payload.Locks) != 1 || current.Taker == nil || *current.Taker != won.Actor {
			t.Fatal("winner did not supply exactly one contribution", err)
		}
		want = append(want, payload.Locks[0])
	}
	after, err := market.ReadDetails(current)
	if err != nil || after.Generation != original.Generation || !slices.Equal(after.Locks, want) {
		t.Fatal("competing commands or retries changed the escrow", err)
	}
	return current
}

func TestWithdrawalReservesAgainstMatchAndRetainsExactReceipt(t *testing.T) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(t.Context(), `import {withdrawalCryptoFixture} from './web/test/trade-fixture.ts';const f=await withdrawalCryptoFixture('buyer',process.argv[1]);try{process.stdout.write(JSON.stringify({trade:f.trade,payout:f.unsigned,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, authority.PublicKey)
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal("public SDK fixture failed")
	}
	var fixture struct {
		Trade      wire.Trade
		Payout     market.Submission
		Checkpoint string
	}
	if json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("invalid fixture")
	}
	d, _ := market.ReadDetails(fixture.Trade)
	authority.CheckpointScript = fixture.Checkpoint
	reader := &tradeIndexer{}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, TradeAuthority: authority, Ark: &ark.Observer{Indexer: reader}, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
	server := httptest.NewServer(api.testHandler(nil))
	defer server.Close()
	maker, taker := newBrowser(t, server), newBrowser(t, server)
	d.Maker.Actor = maker.actor
	var receipt wire.Receipt
	base := wire.Trade{Id: fixture.Trade.Id, Revision: "0"}
	maker.call(t, "command", tradeSigned(maker, base, "draft", market.TradePayload{Minimum: "100000", Principal: "100000", Fiat: "10000", MakerRole: "buyer", Generation: d.Generation, LatestMatchAt: d.LatestMatchAt, Person: &d.Maker}), 200, &receipt)
	locked := d.Locks[0]
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: locked.Txid, VOut: locked.Vout}, Script: locked.Script, Amount: uint64(locked.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}}
	receipt = publishFixtureOffer(t, maker, receipt.Trade, locked)
	listed := receipt.Trade
	taker.call(t, "command", tradeSigned(taker, listed, "withdraw", market.TradePayload{Payout: &fixture.Payout}), 403, nil)
	altered := fixture.Payout
	packet, _ := market.ParsePSBT(altered.SignedArkTx)
	packet.UnsignedTx.TxOut[0].Value--
	altered.SignedArkTx, _ = packet.B64Encode()
	maker.call(t, "command", tradeSigned(maker, listed, "withdraw", market.TradePayload{Payout: &altered}), 409, nil)
	withdraw := tradeSigned(maker, listed, "withdraw", market.TradePayload{Payout: &fixture.Payout})
	match := taker.prepareFixtureTake(t, listed, taker.fundFixtureTake(t, listed, reader, listed.FiatMinor, nil))
	current := raceTradeCommands(t, listed, reader, maker, withdraw, taker, match)
	if current.State == "withdrawing" {
		if current.Taker != nil {
			t.Fatal("withdrawal retained a match")
		}
	} else if current.State == "matched" {
		if current.Taker == nil {
			t.Fatal("match missing")
		}
		maker.call(t, "command", tradeSigned(maker, current, "withdraw", market.TradePayload{Payout: &fixture.Payout}), 409, nil)
	} else {
		t.Fatal("neither match nor withdrawal reserved the listing")
	}
}

func (f *tradeIndexer) GetVtxos(_ context.Context, opts ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads++
	coins := slices.Clone(f.coins)
	if f.filterPoints {
		query, err := indexer.ApplyGetVtxosOptions(opts...)
		if err != nil {
			return nil, err
		}
		coins = slices.DeleteFunc(coins, func(v types.Vtxo) bool { return !slices.Contains(query.Outpoints, v.Outpoint) })
	}
	return &indexer.VtxosResponse{Vtxos: coins}, nil
}
func (f *tradeIndexer) GetVirtualTxs(context.Context, []string, ...indexer.PageOption) (*indexer.VirtualTxsResponse, error) {
	return &indexer.VirtualTxsResponse{}, nil
}
func fixturePaymentOptions(methods ...string) []market.PaymentOption {
	var options []market.PaymentOption
	for _, method := range methods {
		options = append(options, market.PaymentOption{Method: method, Class: market.MethodSpeedClass(method), Seconds: 86400})
	}
	return options
}
func tradeSigned(b *browser, t wire.Trade, action wire.TradeCommandAction, payload any) wire.SignedTradeCommand {
	if p, ok := payload.(market.TradePayload); ok {
		if action == "draft" {
			p.Policy = market.PolicyID
			p.Reserve = market.ConfiguredEscrowReserve()
			p.Currency = "USD"
			if p.PaymentOptions == nil {
				p.PaymentOptions = fixturePaymentOptions("ach")
			}
			if p.PublicDuration == 0 {
				p.PublicDuration = 86400
			}
			response := b.invoke("rates", map[string]string{"currency": "USD"})
			var quote wire.ExchangeRate
			if response.Status != 200 || json.Unmarshal([]byte(response.Payload), &quote) != nil {
				panic("fixture rate unavailable")
			}
			if p.LatestMatchAt == 0 {
				p.LatestMatchAt = time.Now().Unix() + p.PublicDuration + 1800
			}
			p.Rate = &quote
			if p.DirectFunding == nil {
				p.DirectFunding = &wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow}
			}
			amount, _ := strconv.ParseInt(p.Minimum, 10, 64)
			p.MinimumFiat = strconv.FormatInt(amount/10, 10)
		}
		if p.Standing == nil {
			switch {
			case action == "funding" && t.State == "draft":
				p.Standing = b.standingPresentation(t.Id, "open", &market.StandingPresentation{New: true})
			case action == "publish":
				p.Standing = b.standingPresentation(t.Id, "join", nil)
			}
		}
		payload = p
	}
	return signFixtureTrade(b, t, action, payload)
}

func signFixtureTrade(b *browser, t wire.Trade, action wire.TradeCommandAction, payload any) wire.SignedTradeCommand {
	raw, _ := json.Marshal(payload)
	c := wire.TradeCommand{Network: market.Network, Coordinator: market.Coordinator, CommandId: randomToken()[:8] + "-0000-4000-8000-" + randomToken()[:12], TradeId: t.Id, Actor: b.actor, ExpectedRevision: t.Revision, Action: action, Payload: string(raw)}
	signed := wire.SignedTradeCommand{Command: c, Signature: hex.EncodeToString(ed25519.Sign(b.key, market.TradeCommandBytes(c)))}
	config := b.api.walletNetworkCall()
	if config.Arbiter == nil {
		return signed
	}
	var p market.TradePayload
	_ = json.Unmarshal(raw, &p)
	generation := p.Generation
	if d, err := market.ReadDetails(t); err == nil {
		generation = d.Generation
	}
	// Ciphertext storage and SQL ordering are exercised here; TypeScript tests
	// use real encrypted bundles and genuinely discarded signers/storage.
	encrypted := `{"event":{"content":"fixture-ciphertext"}}`
	h := sha256.Sum256([]byte(encrypted))
	recovery := wire.CoordinatorRecovery{Network: market.Network, Coordinator: market.Coordinator, Authority: *config.Arbiter,
		Account: b.actor, Actor: b.actor, TradeId: c.TradeId, Generation: generation, OperationId: c.CommandId,
		Phase: string(action), RequestDigest: market.TradeDigest(c), Recipient: b.actor, Payload: encrypted, Digest: hex.EncodeToString(h[:])}
	recovery.Signature = hex.EncodeToString(ed25519.Sign(b.key, market.RecoveryBytes(recovery)))
	recovery.ActorSignature = recovery.Signature
	signed.Recovery = &recovery
	return signed
}
func buyerDraft(t *testing.T, network *wire.WalletNetwork) (*API, *browser, *browser, *browser, wire.Trade, *tradeIndexer) {
	t.Helper()
	db, _ := setup(t)
	authority, e := market.NewAuthority("")
	if e != nil {
		t.Fatal(e)
	}
	reader := &tradeIndexer{}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, WalletNetwork: network, TradeAuthority: authority, Ark: &ark.Observer{Indexer: reader}}
	server := httptest.NewServer(api.testHandler(nil))
	t.Cleanup(server.Close)
	maker, a, b := newBrowser(t, server), newBrowser(t, server), newBrowser(t, server)
	_, fee := api.financialConfig()
	person := func(actor string) market.Participant {
		key, _ := btcec.NewPrivateKey()
		chat, _ := btcec.NewPrivateKey()
		params, _ := deployment.BitcoinNetwork(market.Network)
		address, err := btcutil.NewAddressTaproot(schnorr.SerializePubKey(key.PubKey()), params)
		if err != nil {
			t.Fatal(err)
		}
		return market.Participant{Actor: actor, BitcoinAddress: address.EncodeAddress(), Key: hex.EncodeToString(schnorr.SerializePubKey(key.PubKey())), Chat: hex.EncodeToString(schnorr.SerializePubKey(chat.PubKey())), Address: fee, PayoutKey: api.TradeAuthority.PublicKey}
	}
	draft := wire.Trade{Id: "10000000-0000-4000-8000-" + randomToken()[:12], Revision: "0"}
	p := person(maker.actor)
	command := tradeSigned(maker, draft, "draft", market.TradePayload{Minimum: "100000", Principal: "200000", Fiat: "20000", MakerRole: "buyer", Generation: "20000000-0000-4000-8000-" + randomToken()[:12], Person: &p})
	var receipt wire.Receipt
	first := maker.call(t, "command", command, 200, &receipt)
	again := maker.call(t, "command", command, 200, nil)
	if string(first) != string(again) {
		t.Fatal("exact draft retry changed result")
	}
	draft = receipt.Trade
	reused := command
	reused.Command.Payload = "{}"
	reused.Signature = hex.EncodeToString(ed25519.Sign(maker.key, market.TradeCommandBytes(reused.Command)))
	maker.call(t, "command", reused, 409, nil)
	return api, maker, a, b, draft, reader
}

func fundedBuyerListing(t *testing.T, network *wire.WalletNetwork) (*API, *browser, *browser, *browser, wire.Trade, *tradeIndexer) {
	t.Helper()
	api, maker, a, b, draft, reader := buyerDraft(t, network)
	var receipt wire.Receipt
	d, _ := market.ReadDetails(draft)
	script, e := market.ContractScript(draft, d, "maker_bond")
	if e != nil {
		t.Fatal(e)
	}
	locked := market.Lock{Role: "maker_bond", Txid: strings.Repeat("01", 32), Value: 10000, Script: hex.EncodeToString(script)}
	reservation := tradeSigned(maker, draft, "funding", market.TradePayload{Operation: locked.Txid, Locks: []market.Lock{locked}})
	firstReservation := maker.call(t, "command", reservation, 200, &receipt)
	if receipt.Trade.State != "draft" || reader.reads != 0 {
		t.Fatal("saving an initial input reservation published or observed funding")
	}
	againReservation := maker.call(t, "command", reservation, 200, nil)
	if string(firstReservation) != string(againReservation) || reader.reads != 0 {
		t.Fatal("initial funding retry changed its exact receipt")
	}
	draft = receipt.Trade
	publish := tradeSigned(maker, draft, "publish", market.TradePayload{Locks: []market.Lock{locked}})
	var unobserved wire.Failure
	maker.call(t, "command", publish, 409, &unobserved)
	if unobserved.Code != "publish_unobserved" {
		t.Fatalf("missing publication deposit: %s", unobserved.Code)
	}
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: locked.Txid, VOut: 0}, Script: locked.Script, Amount: uint64(locked.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}}
	maker.call(t, "command", publish, 200, &receipt)
	listed := receipt.Trade
	reads := reader.reads
	maker.call(t, "command", publish, 200, nil)
	if reader.reads != reads {
		t.Fatal("exact publish retry rescanned Ark")
	}
	checkpoint := walletfixture.Command(t.Context(),
		`import {fixtureCheckpointScript} from './web/test/trade-fixture.ts'; console.log(await fixtureCheckpointScript());`)
	checkpointHex, err := checkpoint.Output()
	if err != nil {
		t.Fatal(err)
	}
	api.TradeAuthority.CheckpointScript = strings.TrimSpace(string(checkpointHex))
	return api, maker, a, b, listed, reader
}

func TestPublishWithSignedSubmit(t *testing.T) {
	for _, mode := range []string{"immediate", "lost reply", "needs finalize"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			api, maker, _, _, draft, reader := buyerDraft(t, nil)
			api.Service.watches = make(chan scriptWatch, 2)
			transport := &executionTransport{fail: mode == "lost reply"}
			api.Offchain = transport
			d, _ := market.ReadDetails(draft)
			script, err := market.ContractScript(draft, d, "maker_bond")
			if err != nil {
				t.Fatal(err)
			}
			writer := newWriter(t, maker.key)
			writer.authority = api.TradeAuthority.PublicKey
			writer.scope = scopedCommand(wire.WriterCommand{Key: maker.actor}, draft.Id).Scope
			writer.scope.Generation = d.Generation
			maker.call(t, "writer", writer.sign("claim", "0", "", "", ""), 200, nil)
			wallet, err := market.NewAuthority("")
			if err != nil {
				t.Fatal(err)
			}
			sign := func(packet *psbt.Packet) string {
				raw, err := packet.B64Encode()
				if err != nil {
					t.Fatal(err)
				}
				signed, err := wallet.Identity.SignTransaction(ctx, raw, nil)
				if err != nil {
					t.Fatal(err)
				}
				return signed
			}
			tx, cps, _ := twoKeyPackets(t, wallet.PublicKey, d.Operator, script)
			id := tx.UnsignedTx.TxID()
			lock := market.Lock{Role: "maker_bond", Txid: id, Vout: 1, Value: 10000, Script: hex.EncodeToString(script)}
			deposit := market.TradePayload{Generation: d.Generation, Operation: id, Locks: []market.Lock{lock},
				Standing: maker.standingPresentation(draft.Id, "open", &market.StandingPresentation{New: true})}
			reserved := draft
			revision, _ := market.Decimal(draft.Revision)
			reserved.Revision = strconv.FormatInt(revision+1, 10)
			funding := tradeSigned(maker, draft, "funding", deposit)
			publish := tradeSigned(maker, reserved, "publish", deposit)
			submission := writerSubmission{sign(tx), []string{sign(cps[1]), sign(cps[0])}}
			bundle := func(s writerSubmission) wire.WriterExecution {
				raw, _ := json.Marshal(s)
				request := executionCommand(writer, "1", id, "submit", string(raw))
				request.Preparation, request.Completion = &funding, &publish
				return request
			}
			submit := bundle(submission)
			coin := types.Vtxo{Outpoint: types.Outpoint{Txid: id, VOut: lock.Vout}, Amount: uint64(lock.Value), Script: lock.Script, ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}
			if mode == "immediate" {
				// Reject malformed bundles before the reservation can commit.
				partial, _ := cps[0].B64Encode()
				for _, cp := range []string{partial, submission.CheckpointTxs[0]} {
					maker.call(t, "execute", bundle(writerSubmission{submission.SignedArkTx, []string{submission.CheckpointTxs[0], cp}}), 400, nil)
				}
				wrong := deposit
				wrong.Locks = slices.Clone(deposit.Locks)
				wrong.Locks[0].Value++
				archive := publish
				archive.Recovery = funding.Recovery
				bad := submit
				bad.Preparation = nil
				maker.call(t, "execute", bad, 400, nil)
				bad.Preparation = &funding
				for _, cmd := range []wire.SignedTradeCommand{funding, archive, tradeSigned(maker, draft, "publish", deposit), tradeSigned(maker, reserved, "publish", wrong)} {
					bad.Completion = &cmd
					maker.call(t, "execute", bad, 400, nil)
				}
				denied := deposit
				denied.Standing = maker.standingPresentation(draft.Id, "join", nil)
				rejected := tradeSigned(maker, draft, "funding", denied)
				unused := tradeSigned(maker, reserved, "publish", denied)
				bad.Preparation, bad.Completion = &rejected, &unused
				var refusal wire.Failure
				maker.call(t, "execute", bad, 409, &refusal)
				if ok, err := api.Store.HasCoordinatorRecovery(ctx, *unused.Recovery); err != nil || ok || refusal.Code != "standing_admission" || transport.submits != 0 {
					t.Fatal("refused admission retained publication or reached Ark", refusal.Code, err)
				}
				defer func() {
					var replay wire.Failure
					maker.call(t, "execute", bad, 409, &replay)
					if replay != refusal || transport.submits != 1 {
						t.Fatal("refusal became executable on replay")
					}
				}()
				reader.coins = []types.Vtxo{coin}
			}
			if mode == "lost reply" {
				maker.call(t, "execute", submit, 409, nil)
				maker.call(t, "execute", submit, 409, nil)
				maker.call(t, "receipt", publish, 404, nil)
				reader.coins = []types.Vtxo{coin}
				api.observationHint(ctx, requireScriptWatch(t, api, id, lock.Script))
				if worked, err := api.checkPendingObservation(ctx); !worked || err != nil {
					t.Fatal("lost submission did not resume from the observed deposit", err)
				}
			} else {
				var receipts wire.WriterReceipts
				first := maker.call(t, "execute", submit, 200, &receipts)
				if receipts.Submission == nil || receipts.Submission.ArkTxid != id ||
					receipts.Preparation == nil || receipts.Preparation.CommandId != funding.Command.CommandId ||
					receipts.Recovery == nil || receipts.CompletionRecovery == nil ||
					(receipts.Completion != nil) != (mode == "immediate") {
					t.Fatal("wrong submit, reservation, publication or recovery acknowledgement")
				}
				key, _ := market.Key(api.TradeAuthority.PublicKey)
				for record, signature := range map[*wire.CoordinatorRecovery]*string{funding.Recovery: receipts.Recovery, publish.Recovery: receipts.CompletionRecovery} {
					hash := sha256.Sum256(market.RecoveryBytes(*record))
					raw, _ := hex.DecodeString(*signature)
					sig, err := schnorr.ParseSignature(raw)
					if err != nil || !sig.Verify(hash[:], key) {
						t.Fatal("incorrect recovery receipt for", record.Phase, err)
					}
				}
				if again := maker.call(t, "execute", submit, 200, nil); string(first) != string(again) {
					t.Fatal("signed submission replay changed its receipts")
				}
			}
			if transport.submits != 1 || transport.finalizes != 0 {
				t.Fatal("signed submission dispatched more than once")
			}
			if mode == "needs finalize" {
				reader.coins = []types.Vtxo{coin}
				checkpoints, _ := json.Marshal(submission.CheckpointTxs)
				final := executionCommand(writer, "1", id, "finalize", `{"arkTxid":"`+id+`","finalCheckpointTxs":`+string(checkpoints)+`}`)
				final.Completion = &publish
				maker.call(t, "execute", final, 200, nil)
				if transport.finalizes != 1 {
					t.Fatal("explicit finalization failed to reuse the pending publication")
				}
			}
			var receipt wire.Receipt
			maker.call(t, "receipt", publish, 200, &receipt)
			if receipt.CommandId != publish.Command.CommandId || receipt.Trade.State != "listed" {
				t.Fatal("missing exact publication")
			}
		})
	}
}

func TestPublishWithWriter(t *testing.T) {
	for _, mode := range []string{"immediate", "lost finalize response", "indexer lag", "wallet wins claim", "wrong archive"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			api, maker, _, _, draft, reader := buyerDraft(t, nil)
			api.Service.watches = make(chan scriptWatch, 2)
			transport := &executionTransport{}
			api.Offchain = transport
			d, _ := market.ReadDetails(draft)
			script, err := market.ContractScript(draft, d, "maker_bond")
			if err != nil {
				t.Fatal(err)
			}
			writer := newWriter(t, maker.key)
			writer.authority = api.TradeAuthority.PublicKey
			writer.scope = scopedCommand(wire.WriterCommand{Key: maker.actor}, draft.Id).Scope
			writer.scope.Generation = d.Generation
			maker.call(t, "writer", writer.sign("claim", "0", "", "", ""), 200, nil)

			tx := btcwire.NewMsgTx(3)
			tx.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{Index: 71}, nil, nil))
			tx.AddTxOut(btcwire.NewTxOut(10000, script))
			packet, _ := psbt.NewFromUnsignedTx(tx)
			encoded, _ := packet.B64Encode()
			raw, _ := json.Marshal(writerSubmission{encoded, []string{encoded}})
			id := tx.TxHash().String()
			submit := executionCommand(writer, "1", id, "submit", string(raw))
			lock := market.Lock{Role: "maker_bond", Txid: id, Value: 10000, Script: hex.EncodeToString(script)}
			deposit := market.TradePayload{Generation: d.Generation, Operation: id, Locks: []market.Lock{lock}}
			funding := tradeSigned(maker, draft, "funding", deposit)
			maker.call(t, "command", funding, 409, nil)
			if mode == "immediate" {
				for _, alter := range []func(*market.TradePayload){
					func(p *market.TradePayload) { p.Generation = randomToken() },
					func(p *market.TradePayload) { p.Operation = strings.Repeat("07", 32) },
					func(p *market.TradePayload) { p.Locks[0].Value++ },
					func(p *market.TradePayload) { p.Locks[0].Vout++ },
					func(p *market.TradePayload) { p.Locks[0].Script = "51" },
				} {
					p := deposit
					p.Locks = slices.Clone(p.Locks)
					alter(&p)
					wrong := tradeSigned(maker, draft, "funding", p)
					submit.Preparation = &wrong
					maker.call(t, "execute", submit, 400, nil)
				}
				// A refusal must remain a refusal even after this device has
				// acquired valid standing through a different command.
				missing := deposit
				missing.Standing = maker.standingPresentation(draft.Id, "join", nil)
				refused := tradeSigned(maker, draft, "funding", missing)
				submit.Preparation = &refused
				var denied wire.Failure
				maker.call(t, "execute", submit, 409, &denied)
				if denied.Code != "standing_admission" {
					t.Fatal(denied.Code)
				}
				if present, err := api.Store.HasCoordinatorRecovery(t.Context(), submit.Recovery); err != nil || present || transport.submits != 0 {
					t.Fatal("refused reservation persisted a submission or reached Ark", err)
				}
				defer func() {
					again := submit
					again.Preparation = &refused
					var replay wire.Failure
					maker.call(t, "execute", again, 409, &replay)
					if replay != denied || transport.submits != 1 {
						t.Fatal("replaying an admission refusal changed its result")
					}
				}()
			}
			submit.Preparation = &funding
			var reserved wire.WriterReceipts
			first := maker.call(t, "execute", submit, 200, &reserved)
			if reserved.Submission == nil || reserved.Submission.ArkTxid != id || reserved.Preparation == nil ||
				reserved.Preparation.Trade.State != "draft" || reserved.Preparation.CommandId != funding.Command.CommandId ||
				reserved.Recovery == nil || *reserved.Recovery == "" || reader.reads != 0 {
				t.Fatal("submit did not return the exact reservation and Ark reply")
			}
			if again := maker.call(t, "execute", submit, 200, nil); string(first) != string(again) || transport.submits != 1 {
				t.Fatal("duplicate submit changed the receipt or reached Ark twice")
			}
			for _, archive := range []wire.CoordinatorRecovery{*funding.Recovery, submit.Recovery} {
				if ok, err := api.Store.HasCoordinatorRecovery(t.Context(), archive); !ok || err != nil {
					t.Fatal("missing reservation or submission archive", err)
				}
			}
			base := reserved.Preparation.Trade
			publish := tradeSigned(maker, base, "publish", deposit)
			final := executionCommand(writer, "1", id, "finalize", `{"arkTxid":"`+id+`","finalCheckpointTxs":["`+encoded+`"]}`)
			final.Completion = &publish
			coin := types.Vtxo{Outpoint: types.Outpoint{Txid: id}, Amount: uint64(lock.Value), Script: lock.Script, ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}
			reader.coins = []types.Vtxo{coin}
			if mode != "immediate" && mode != "lost finalize response" {
				reader.coins[0].Amount--
			}
			if mode == "immediate" {
				for _, wrong := range []wire.SignedTradeCommand{funding, tradeSigned(maker, base, "publish", market.TradePayload{Locks: deposit.Locks})} {
					bad := final
					bad.Completion = &wrong
					maker.call(t, "execute", bad, 400, nil)
				}
				stale := tradeSigned(maker, draft, "publish", deposit)
				final.Completion = &stale
				maker.call(t, "execute", final, 503, nil)
				if transport.finalizes != 0 {
					t.Fatal("stale publication authorized an effect")
				}
				final.Completion = &publish
				var completed wire.WriterReceipts
				maker.call(t, "execute", final, 200, &completed)
				if completed.Completion == nil || completed.Completion.CommandId != publish.Command.CommandId ||
					completed.Completion.Trade.State != "listed" || completed.Recovery == nil || *completed.Recovery == "" {
					t.Fatal("missing observed publication receipt")
				}
				maker.call(t, "execute", final, 200, nil)
			} else {
				if mode == "lost finalize response" {
					transport.fail = true
					maker.call(t, "execute", final, 409, nil)
					maker.call(t, "execute", final, 409, nil)
					var fallback bool
					if err := api.Store.Pool.QueryRow(t.Context(), `SELECT due=expires_at-interval '10 minutes'+interval '8 seconds'
 FROM arket_v1.pending_observations WHERE operation=$1`, id).Scan(&fallback); err != nil || !fallback {
						t.Fatal("uncertain finalization moved the crash fallback", err)
					}
				} else {
					var reply wire.WriterReceipts
					maker.call(t, "execute", final, 200, &reply)
					if reply.Completion != nil {
						t.Fatal("wrong amount accepted as publication evidence")
					}
					var prompt bool
					if err := api.Store.Pool.QueryRow(t.Context(), `SELECT due<=now()+interval '250 milliseconds'
 FROM arket_v1.pending_observations WHERE operation=$1`, id).Scan(&prompt); err != nil || !prompt {
						t.Fatal("acknowledged publication left waiting for the crash fallback", err)
					}
				}
				before, err := api.Store.PublicTrade(t.Context(), draft.Id)
				if err != nil || before.State != "draft" || before.Revision != base.Revision {
					t.Fatal("publication advanced before exact observation", err)
				}
				reader.coins[0] = coin
				watch := requireScriptWatch(t, api, id, lock.Script)
				api.observationHint(t.Context(), watch)
				var due bool
				if err := api.Store.Pool.QueryRow(t.Context(), `SELECT count(*)=1 FROM arket_v1.pending_observations WHERE operation=$1 AND due<=now() AND NOT (signed ? 'recovery')`, id).Scan(&due); err != nil || !due {
					t.Fatal("stream hint did not wake the exact publication", err)
				}
				switch mode {
				case "wrong archive":
					// The writer's finalize archive cannot stand in for the maker's
					// publication, even when both belong to the same operation.
					if _, err := api.Store.Pool.Exec(t.Context(), `UPDATE arket_v1.pending_observations
 SET recovery_id=$1 WHERE operation=$2`, market.RecoveryID(final.Recovery), id); err != nil {
						t.Fatal(err)
					}
					reads := reader.reads
					if worked, err := api.checkPendingObservation(t.Context()); !worked || err == nil || reader.reads != reads {
						t.Fatal("mismatched archive reached observation", err)
					}
					maker.call(t, "receipt", publish, 404, nil)
					maker.call(t, "command", publish, 200, nil)
				case "wallet wins claim":
					// The wallet wins while the worker holds a claim. Finishing
					// that claim must not recreate the retired observation.
					worked, err := api.Store.ObservePending(t.Context(), api.TradeAuthority.PublicKey, func(job store.PendingObservation) (bool, error) {
						if job.Signed.Command != publish.Command || job.Signed.Recovery == nil || job.Operation != id {
							t.Fatal("claim lost the approved publication")
						}
						maker.call(t, "command", publish, 200, nil)
						return false, nil
					})
					if !worked || err != nil {
						t.Fatal("could not claim delayed publication", err)
					}
				default:
					// No wallet or live writer session participates in recovery.
					if worked, err := api.checkPendingObservation(t.Context()); err != nil || !worked {
						t.Fatal("publication observation did not resume", err)
					}
				}
			}
			var receipt wire.Receipt
			maker.call(t, "receipt", publish, 200, &receipt)
			var jobs int
			err = api.Store.Pool.QueryRow(t.Context(), `SELECT count(*) FROM arket_v1.pending_observations WHERE operation=$1`, id).Scan(&jobs)
			if err != nil || jobs != 0 || receipt.Trade.State != "listed" || receipt.CommandId != publish.Command.CommandId ||
				transport.submits != 1 || transport.finalizes != 1 {
				t.Fatalf("publish jobs=%d state=%s submits=%d finalizes=%d err=%v", jobs, receipt.Trade.State, transport.submits, transport.finalizes, err)
			}
		})
	}
}

func takeStatusRequest(signed wire.SignedTradeCommand) wire.TakeRequest {
	reference := *signed.Recovery
	reference.Payload = ""
	signed.Recovery = &reference
	return wire.TakeRequest{Phase: "status", Signed: signed}
}

func TestTakeStatusOnlyAcceptsSignedReferences(t *testing.T) {
	_, _, a, _, listed, reader := fundedBuyerListing(t, nil)
	signed := signFixtureTrade(a, listed, "match", a.fundFixtureTake(t, listed, reader, "12346", nil))
	var status wire.TakeStatus
	a.call(t, "take", takeStatusRequest(signed), 200, &status)
	if status.State != "unknown" {
		t.Fatal(status.State)
	}
	for _, phase := range []wire.TakeRequestPhase{"prepare", "return"} {
		reference := takeStatusRequest(signed)
		reference.Phase = phase
		a.call(t, "take", reference, 400, nil)
	}
	var stored map[string]string
	a.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signed}, 200, &stored)
	if len(stored) != 1 || stored["signature"] == "" {
		t.Fatal("preparation must return only the storage signature")
	}
	a.call(t, "take", wire.TakeRequest{Phase: "status", Signed: signed}, 400, nil)
	for _, corrupt := range []func(*wire.CoordinatorRecovery){
		func(r *wire.CoordinatorRecovery) { r.Digest = strings.Repeat("01", 32) },
		func(r *wire.CoordinatorRecovery) { r.ActorSignature = strings.Repeat("00", 64) },
		func(r *wire.CoordinatorRecovery) { r.Signature = strings.Repeat("00", 64) },
	} {
		bad := takeStatusRequest(signed)
		corrupt(bad.Signed.Recovery)
		a.call(t, "take", bad, 400, nil)
	}
	a.call(t, "take", takeStatusRequest(signed), 200, &status)
	if status.State != "prepared" {
		t.Fatal(status.State)
	}
}

func TestPeerChangeIncludesOnlyExactParticipantView(t *testing.T) {
	api, maker, taker, other, listed, reader := fundedBuyerListing(t, nil)
	signed := taker.prepareFixtureTake(t, listed, taker.fundFixtureTake(t, listed, reader, "12346", nil))
	var before wire.Snapshot
	maker.call(t, "snapshot", map[string]bool{"listed": true}, 200, &before)
	var receipt wire.Receipt
	taker.call(t, "command", signed, 200, &receipt)
	var expected wire.Trade
	maker.call(t, "trade", map[string]string{"id": listed.Id}, 200, &expected)
	changes := func(b *browser) []store.Event {
		var page struct{ Events []store.Event }
		reply := b.invoke("changes", map[string]string{"after": before.Cursor})
		if reply.Status != 200 || json.Unmarshal([]byte(reply.Payload), &page) != nil {
			t.Fatal("missing live changes")
		}
		if b == taker {
			if !reflect.DeepEqual(reply.MatchReceipt, &receipt) {
				t.Fatal("the taker did not receive its exact saved match receipt")
			}
		} else if reply.MatchReceipt != nil {
			t.Fatal("a taker's receipt was disclosed to another viewer")
		}
		return page.Events
	}
	peer := changes(maker)
	if len(peer) != 2 || !reflect.DeepEqual(peer[0].Change.Detail, &expected) || peer[1].Change.Detail != nil {
		t.Fatal("the live update must carry exactly the maker's participant view")
	}
	for _, actor := range []*browser{taker, other} {
		for _, event := range changes(actor) {
			if event.Change.Detail != nil {
				t.Fatal("a private view was repeated to the sender or disclosed to a bystander")
			}
		}
	}
	peer[0].Change.Detail = nil
	for _, mode := range []string{"unrelated", "revision", "sequence", "backlog"} {
		test := slices.Clone(peer)
		session := authSession{Actors: []string{maker.actor}}
		switch mode {
		case "unrelated":
			session.Actors = []string{other.actor}
		case "revision":
			test[0].Change.Revision = listed.Revision
		case "sequence":
			test[0].Seq = before.Cursor
		case "backlog":
			test = append(test, test[0])
		}
		api.includeTradeDetail(t.Context(), session, test)
		if test[0].Change.Detail != nil {
			t.Fatal("unexpected trade detail", mode)
		}
	}
}

func TestFundedListingExactRetryAndAtomicMatch(t *testing.T) {
	api, maker, a, b, listed, reader := fundedBuyerListing(t, nil)
	db, authority := api.Store, api.TradeAuthority
	pa := a.fundFixtureTake(t, listed, reader, "12346", nil)
	pb := b.fundFixtureTake(t, listed, reader, "18000", nil)
	before, err := db.Snapshot(t.Context(), nil, true, "", false, "")
	if err != nil {
		t.Fatal(err)
	}
	visible := false
	for _, offer := range before.Trades {
		if offer.Id == listed.Id && offer.State == "listed" && offer.Revision == listed.Revision {
			visible = true
		}
	}
	if !visible {
		t.Fatal("published offer missing from order book")
	}
	ca := a.prepareFixtureTake(t, listed, pa)
	// A prepared or replayed take must leave the listing open to every
	// other wallet. Only a verified funded match can remove it.
	a.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: ca}, 200, nil)
	cb := b.prepareFixtureTake(t, listed, pb)
	book, err := db.Snapshot(t.Context(), nil, true, "", false, "")
	if err != nil || !reflect.DeepEqual(book.Trades, before.Trades) {
		t.Fatalf("preparing a take changed the public order book: %v %+v", err, book.Trades)
	}
	d, _ := market.ReadDetails(listed)
	if _, err := db.Pool.Exec(t.Context(), `UPDATE arket_v1.trades SET details=(details::jsonb - 'directFunding')::text WHERE id=$1`, tradeUUID(listed.Id)); err != nil {
		t.Fatal(err)
	}
	reads := reader.reads
	refusal := a.invoke("command", ca)
	if refusal.Status != 409 || reader.reads != reads {
		t.Fatalf("offer without signed funding terms reached matching: %d %s", refusal.Status, refusal.Payload)
	}
	settleDetails(t, db, listed.Id, &d)
	wrong := pa
	wrong.Principal = "123457"
	bad := signFixtureTrade(a, listed, "match", wrong)
	a.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: bad}, 409, nil)
	current := raceTradeCommands(t, listed, reader, a, ca, b, cb)
	if current.State != "matched" || current.Taker == nil {
		t.Fatal("atomic match missing")
	}
	if current.MakerBondSats != "10000" || current.MinimumSats == nil || *current.MinimumSats != "100000" || current.MaximumSats == nil || *current.MaximumSats != "200000" {
		t.Fatal("matching rewrote the maker maximum or its deposit")
	}
	if *current.Taker == a.actor && (current.PrincipalSats != "123460" || current.TakerBondSats != "6173" || current.FiatMinor != "12346") || *current.Taker == b.actor && (current.PrincipalSats != "180000" || current.TakerBondSats != "9000" || current.FiatMinor != "18000") {
		t.Fatal("selected amount, deposit or price changed during concurrent matching")
	}
	loser, lost, contribution, winner, won := a, ca, pa, b, cb
	if *current.Taker == a.actor {
		loser, lost, contribution, winner, won = b, cb, pb, a, ca
	}
	winner.call(t, "take", wire.TakeRequest{Phase: "return", Signed: won}, 409, nil)
	expectedID := assertTakeReturn(t, loser, lost, contribution, d.Operator)
	// A late request can arrive after the buyer-maker pairs with the
	// winning seller. Only the other seller's original spend is refundable.
	paired, err := market.ReadDetails(current)
	if err != nil {
		t.Fatal(err)
	}
	paired.MakerBondPaired = true
	script, err := market.ContractScript(current, paired, "maker_bond")
	if err != nil {
		t.Fatal(err)
	}
	paired.Locks[0].Txid = strings.Repeat("a7", 32)
	paired.Locks[0].Script = hex.EncodeToString(script)
	later := current
	later.State = "funded"
	market.PutDetails(&later, paired)
	now := time.Now()
	late, err := authority.SignLosingTakeReturn(t.Context(), later, lost, d.Operator, now.Add(time.Hour), now)
	if err != nil {
		t.Fatal("losing seller could not recover after pairing", err)
	}
	replayed, err := market.ParsePSBT(late.SignedArkTx)
	if err != nil || replayed.UnsignedTx.TxID() != expectedID || market.VerifySignatures(replayed, d.Operator) != nil {
		t.Fatal("pairing changed the losing seller's return")
	}
	if _, err := authority.SignLosingTakeReturn(t.Context(), later, won, d.Operator, now.Add(time.Hour), now); err == nil {
		t.Fatal("winning seller could also claim a separate return")
	}
	loser.call(t, "command", tradeSigned(loser, current, "paid", struct{}{}), 403, nil)
	winner.call(t, "command", tradeSigned(winner, current, "chat", market.TradePayload{Cipher: strings.Repeat("b", 100), Commitment: strings.Repeat("22", 32)}), 409, nil)
	maker.call(t, "command", tradeSigned(maker, current, "chat", market.TradePayload{Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32)}), 200, nil)
}

func assertTakeReturn(t *testing.T, loser *browser, lost wire.SignedTradeCommand, contribution market.TradePayload, operator string) string {
	t.Helper()
	request := wire.TakeRequest{Phase: "return", Signed: lost}
	var returned market.Submission
	firstReturn := loser.call(t, "take", request, 200, &returned)
	if string(firstReturn) != string(loser.call(t, "take", request, 200, nil)) {
		t.Fatal("losing take return changed on retry")
	}
	refund, err := market.ParsePSBT(returned.SignedArkTx)
	if err != nil {
		t.Fatal(err)
	}
	expected, err := market.ParsePSBT(contribution.Payout.SignedArkTx)
	if err != nil || refund.UnsignedTx.TxID() != expected.UnsignedTx.TxID() ||
		len(contribution.Locks) != 1 || refund.UnsignedTx.TxOut[0].Value != contribution.Locks[0].Value ||
		market.VerifySignatures(refund, operator) != nil {
		t.Fatal("losing taker did not receive the co-signed full return to its original address")
	}
	return expected.UnsignedTx.TxID()
}

func TestFundedTakeAfterSignerRetirement(t *testing.T) {
	network := &wire.WalletNetwork{Signer: "03" + deployment.RetiredSignerKeys()[0], Fixture: true}
	api, _, a, b, listed, reader := fundedBuyerListing(t, network)
	d, err := market.ReadDetails(listed)
	if err != nil || !deployment.RetiredSigner(d.Operator) {
		t.Fatal("expected an offer made with the previous Ark signer", err)
	}
	contribution := a.fundFixtureTake(t, listed, reader, "12346", nil)
	signed := signFixtureTrade(a, listed, "match", contribution)
	prepare := wire.TakeRequest{Phase: "prepare", Signed: signed}
	first := a.call(t, "take", prepare, 200, nil)
	request := wire.TakeRequest{Phase: "return", Signed: signed}
	var failure wire.Failure
	a.call(t, "take", request, 409, &failure)
	if failure.Code != "take_return" {
		t.Fatalf("funded take could still match under the original signer: %+v", failure)
	}
	other := signFixtureTrade(b, listed, "match", b.fundFixtureTake(t, listed, reader, "18000", nil))

	// The active signer changes while the rate and both outputs are still good.
	api.WalletNetwork = nil
	if again := a.call(t, "take", prepare, 200, nil); string(first) != string(again) {
		t.Fatal("signer retirement changed the retained preparation")
	}
	a.call(t, "command", signed, 409, &failure)
	if failure.Code != "take_expired" {
		t.Fatalf("wrong refusal after retirement: %+v", failure)
	}
	coins := reader.coins
	reader.coins = coins[:1] // Only the maker bond is visible.
	a.call(t, "take", request, 409, &failure)
	if failure.Code != "take_unobserved" {
		t.Fatalf("retirement cannot prove the contribution exists: %+v", failure)
	}
	reader.coins = coins
	if err := market.VerifyRate(*contribution.Rate, d.Arbiter, true); err != nil {
		t.Fatal(err)
	}
	assertTakeReturn(t, a, signed, contribution, d.Operator)
	b.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: other}, 409, &failure)
	if failure.Code != "take_admission" {
		t.Fatalf("new preparation with retired signer: %+v", failure)
	}
	var status wire.TakeStatus
	b.call(t, "take", takeStatusRequest(other), 200, &status)
	if status.State != "refused" {
		t.Fatalf("new preparation refusal was not retained: %+v", status)
	}
}

type cancellationFixture struct {
	db *store.Store
	// The fixture's own coordinator authority, so a test can sign an honest
	// readiness clock (for example one whose agreed time has already passed).
	authority            *market.Authority
	trade                wire.Trade
	release, refund      market.Submission
	refresh, nextRefresh *market.DisputeRefresh
	reader               *tradeIndexer
	buyer, seller        *browser
	current              func() wire.Trade
}

func fundedCancellation(t *testing.T, role string, state wire.TradeState) cancellationFixture {
	t.Helper()
	return fundedCancellationFixture(t, role, state, "", false, true)
}

func fundedCancellationFixture(t *testing.T, role string, state wire.TradeState, batchOwner string, nextRenewal, paired bool) cancellationFixture {
	t.Helper()
	return escrowFixture(t, role, state, batchOwner, nextRenewal, paired, "", false)
}

func escrowFixture(t *testing.T, role string, state wire.TradeState, batchOwner string, nextRenewal, paired bool, retired string, expired bool) cancellationFixture {
	t.Helper()
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	// Public SDK templates share exact input scripts and the coordinator's arbiter.
	cmd := walletfixture.Command(t.Context(), `
import {unhex} from './web/src/protocol.ts';
import {tradeCryptoFixture,originalRefresh} from './web/test/trade-fixture.ts';
import {settlementPlan} from './web/src/trade/model.ts';
import {signPayout,signDisputeRefresh} from './web/src/wallet/trade.ts';
const [role,authority,paired,batchOwner,nextRenewal,retired,expired]=process.argv.slice(1);
const f=await tradeCryptoFixture(role,authority,undefined,undefined,paired==="true",retired?{async xOnlyPublicKey(){return unhex(retired);}}:undefined);
try{
  const normal=structuredClone(f.trade);
  const nextRefresh=retired||expired==="true"?await signDisputeRefresh(f.seller,f.sellerMember,normal):nextRenewal==="true"?await signDisputeRefresh(f.seller,f.sellerMember,
    {...normal,details:JSON.stringify({...f.data,locks:f.data.locks.map((l,vout)=>({...l,txid:"e2".repeat(32),vout}))})}):undefined;
  const liveClock=Date.now;
  if(expired==="true")Date.now=()=>liveClock()-46*86400_000;
  const refresh=retired?await originalRefresh(f):batchOwner
    ? await signDisputeRefresh(f[batchOwner],f[batchOwner+"Member"],settlementPlan(normal,{outcome:"early_refund",actor:f[batchOwner+"Member"].actor}))
    : f.data.makerBondPaired?await signDisputeRefresh(f.buyer,f.buyerMember,normal):undefined;
  Date.now=liveClock;
  const refund=await signPayout(f.wallet,f.buyer,f.buyerMember,settlementPlan(normal,{outcome:"refund"}));
  process.stdout.write(JSON.stringify({trade:normal,nextRefresh,refresh,release:f.early,refund,checkpoint:f.checkpointTapscript}));
}finally{f.close();}`, role, authority.PublicKey, strconv.FormatBool(paired), batchOwner, strconv.FormatBool(nextRenewal), retired, strconv.FormatBool(expired))
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("SDK fixture failed: %v %s", err, raw)
	}
	var f struct {
		Trade                wire.Trade
		Release, Refund      market.Submission
		Refresh, NextRefresh *market.DisputeRefresh
		Checkpoint           string
	}
	if json.Unmarshal(raw, &f) != nil {
		t.Fatal("fixture decode")
	}
	d, _ := market.ReadDetails(f.Trade)
	d.MatchedAt -= market.DefaultFundingWindow
	d.FundingDeadline = d.MatchedAt + market.DefaultFundingWindow
	market.PutDetails(&f.Trade, d)
	if state == "matched" {
		d.PaymentReadyAt = 0
		d.Deadline = 0
		d.TimingProof = nil
		d.Payout = nil
		market.PutDetails(&f.Trade, d)
	}
	authority.CheckpointScript = f.Checkpoint
	// A fixture that skips the HTTP match still carries the coordinator's
	// authenticated stamp: the authority signs its own match time exactly as
	// the matched transition would, so later executions verify real proofs.
	if d.MatchProof == nil && d.OfferWindow() >= market.MinWindow && d.MatchedAt > 0 {
		proof, e := authority.SignMatch(context.Background(), f.Trade.Id, d)
		if e != nil {
			t.Fatal(e)
		}
		d.MatchProof = &proof
		market.PutDetails(&f.Trade, d)
	}
	// A funded fixture has already passed its verified payout transition, so
	// it carries the coordinator's authenticated readiness clock exactly as
	// the real transition would have committed it.
	if d.TimingProof == nil && d.OfferWindow() >= market.MinWindow && (state == "funded" || state == "payment_sent" || state == "cancelling") {
		readyAt := d.MatchedAt
		if readyAt <= 0 {
			readyAt = time.Now().Unix() - 60
		}
		timing, e := authority.SignTiming(context.Background(), f.Trade.Id, d, readyAt)
		if e != nil {
			t.Fatal(e)
		}
		d.PaymentReadyAt, d.Deadline, d.TimingProof = timing.ReadyAt, timing.Deadline, &timing
		market.PutDetails(&f.Trade, d)
	}
	reader := &tradeIndexer{}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, TradeAuthority: authority, Ark: &ark.Observer{Indexer: reader}, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
	server := httptest.NewServer(api.testHandler(nil))
	t.Cleanup(server.Close)
	maker, taker := newBrowser(t, server), newBrowser(t, server)
	buyer, seller := maker, taker
	if role == "seller" {
		buyer, seller = taker, maker
	}
	f.Trade.Maker = maker.actor
	f.Trade.Taker = &taker.actor
	d.Maker.Actor = maker.actor
	d.Taker.Actor = taker.actor
	f.Trade.State = state
	d.ReleaseConsent = nil
	if state == "funded" || state == "payment_sent" {
		// Sign the preceding commands with the same personas as the SQL row.
		prior := f.Trade
		prior.Revision = "4"
		if state == "payment_sent" {
			prior.Revision = "3"
		}
		readiness := tradeSigned(buyer, prior, "payout", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Payout: &f.Release, Refresh: f.Refresh})
		readiness.Recovery = nil
		d.ReadinessRenewal = &readiness
		if state == "payment_sent" {
			prior.Revision = "4"
			market.PutDetails(&prior, d)
			report := tradeSigned(buyer, prior, "paid", paymentApproval(t, prior))
			report.Recovery = nil
			d.PaymentReport = &report
		}
	}
	market.PutDetails(&f.Trade, d)
	_, err = db.Pool.Exec(context.Background(), `INSERT INTO arket_v1.trades(id,revision,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window) VALUES ($1,5,$2,$3,$4,$5,100000,'USD',10000,$6,true,$7,100000,100000,10000,$8)`, f.Trade.Id, f.Trade.State, role, maker.actor, taker.actor, market.PolicyID, f.Trade.Details, *f.Trade.TradeWindow)
	if err != nil {
		t.Fatal(err)
	}
	for _, l := range d.Locks {
		reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: l.Txid, VOut: l.Vout}, Script: l.Script, Amount: uint64(l.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)})
	}

	current := func() wire.Trade {
		t.Helper()
		trade, err := db.PublicTrade(context.Background(), f.Trade.Id)
		if err != nil {
			t.Fatal(err)
		}
		return trade
	}
	return cancellationFixture{db, authority, f.Trade, f.Release, f.Refund, f.Refresh, f.NextRefresh, reader, buyer, seller, current}
}

func releaseApproval(t *testing.T, payout market.Submission) market.TradePayload {
	t.Helper()
	approval, err := market.ReleaseApproval(payout)
	if err != nil {
		t.Fatal(err)
	}
	return approval
}

func TestTradeRejectsUnknownActionsAndTermsBeforeObservation(t *testing.T) {
	f := fundedCancellation(t, "seller", "payment_sent")
	before := f.current()
	reads := f.reader.reads
	approval := releaseApproval(t, f.release)
	for _, tc := range []struct {
		action wire.TradeCommandAction
		extra  map[string]any
		code   int
	}{
		{"unknown", nil, 409},
		{"lock", nil, 409},
		{"release", map[string]any{"unknown": true}, 400},
		{"release", map[string]any{"directFunding": map[string]any{"fundingWindow": market.DefaultFundingWindow, "unknown": true}}, 400},
	} {
		payload := map[string]any{"operation": approval.Operation, "payoutDigest": approval.PayoutDigest}
		for k, v := range tc.extra {
			payload[k] = v
		}
		signed := tradeSigned(f.seller, before, tc.action, payload)
		f.seller.call(t, "command", signed, tc.code, nil)
	}
	current := f.current()
	if current.Revision != before.Revision || *current.Details != *before.Details || f.reader.reads != reads {
		t.Fatal("unknown command or terms reached Ark or changed the trade")
	}
}

func TestCooperativeCancellationRacesPaymentAndRelease(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, other := range []string{"paid", "release"} {
			t.Run(role+"/"+other, func(t *testing.T) {
				t.Parallel()
				state := wire.TradeState("funded")
				if other == "release" {
					state = "payment_sent"
				}
				f := fundedCancellation(t, role, state)
				buyer, seller, reader := f.buyer, f.seller, f.reader
				cancel := tradeSigned(seller, f.trade, "cancel", market.TradePayload{PreviousState: string(f.trade.State), Payout: &f.refund})
				competing := tradeSigned(buyer, f.trade, "paid", paymentApproval(t, f.trade))
				competitor := buyer
				if other == "release" {
					competing = tradeSigned(seller, f.trade, "release", releaseApproval(t, f.release))
					competitor = seller
				}
				current := raceTradeCommands(t, f.trade, reader, seller, cancel, competitor, competing)
				if current.State == "cancelling" {
					seller.call(t, "command", tradeSigned(seller, current, "refund", market.TradePayload{Payout: &f.refund}), 409, nil)
					buyer.call(t, "command", tradeSigned(buyer, current, "paid", paymentApproval(t, current)), 409, nil)
					seller.call(t, "command", tradeSigned(seller, current, "release", releaseApproval(t, f.release)), 409, nil)
					var receipt wire.Receipt
					buyer.call(t, "command", tradeSigned(buyer, current, "refund", market.TradePayload{Payout: &f.refund}), 200, &receipt)
					if receipt.Trade.State != "refunding" {
						t.Fatal("cooperative consent not reserved")
					}
				} else if current.State == "releasing" {
					seller.call(t, "command", tradeSigned(seller, current, "cancel", market.TradePayload{PreviousState: string(current.State), Payout: &f.refund}), 409, nil)
				} else if current.State != "payment_sent" {
					t.Fatal("unexpected race outcome")
				}
			})
		}
	}
}

func TestPendingCancellationCanContinueWithExactApproval(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, state := range []wire.TradeState{"funded", "payment_sent"} {
			for _, action := range []wire.TradeCommandAction{"decline", "retract"} {
				t.Run(role+"/"+string(state)+"/"+string(action), func(t *testing.T) {
					t.Parallel()
					f := fundedCancellation(t, role, state)
					before, _ := market.ReadDetails(f.trade)
					approval, _ := json.Marshal(before.Payout)
					var receipt wire.Receipt
					// A signed previous state cannot be replaced with a different funded state.
					f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: "matched", Payout: &f.refund}), 409, nil)
					f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: string(state), Payout: &f.refund}), 200, &receipt)
					pending := receipt.Trade
					d, _ := market.ReadDetails(pending)
					saved, _ := json.Marshal(d.Payout)
					if pending.State != "cancelling" || d.Outcome != "" || string(saved) != string(approval) || d.CancellationState != string(state) {
						t.Fatal("pending request lost the original state or exact payout approval")
					}
					reads := f.reader.reads
					// Chat remains bidirectional and never invalidates the revision for consent.
					for _, peer := range []*browser{f.buyer, f.seller} {
						peer.call(t, "command", tradeSigned(peer, pending, "chat", market.TradePayload{Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32)}), 200, &receipt)
						if receipt.Trade.Revision != pending.Revision {
							t.Fatal("chat changed the consent revision")
						}
						var messages []wire.SignedTradeCommand
						peer.call(t, "chat", map[string]any{"all": false, "id": pending.Id}, 200, &messages)
						if len(messages) == 0 {
							t.Fatal("pending cancellation hid chat")
						}
					}
					f.seller.call(t, "command", tradeSigned(f.seller, pending, "decline", market.TradePayload{}), 409, nil)
					f.buyer.call(t, "command", tradeSigned(f.buyer, pending, "retract", market.TradePayload{}), 409, nil)
					actor := f.buyer
					if action == "retract" {
						actor = f.seller
					}
					actor.call(t, "command", tradeSigned(actor, f.trade, action, market.TradePayload{}), 409, nil)
					command := tradeSigned(actor, pending, action, market.TradePayload{})
					first := actor.call(t, "command", command, 200, &receipt)
					again := actor.call(t, "command", command, 200, nil)
					d, _ = market.ReadDetails(receipt.Trade)
					saved, _ = json.Marshal(d.Payout)
					if string(first) != string(again) || f.reader.reads != reads {
						t.Fatal("undo retried effects or changed its saved receipt")
					}
					if receipt.Trade.State != state || string(saved) != string(approval) || d.Cancellation != nil || d.CancellationState != "" || d.Outcome != "" {
						t.Fatal("decline/retract did not restore the exact original approval and state")
					}
					// The prior funded/payment-sent path works with that same approval.
					if state == "funded" {
						f.buyer.call(t, "command", tradeSigned(f.buyer, receipt.Trade, "paid", paymentApproval(t, receipt.Trade)), 200, &receipt)
					}
					f.seller.call(t, "command", tradeSigned(f.seller, receipt.Trade, "release", releaseApproval(t, f.release)), 200, &receipt)
					if receipt.Trade.State != "releasing" {
						t.Fatal("original release cannot continue")
					}
				})
			}
		}
	}
}

func TestCancellationAcceptanceRacesUndo(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, action := range []wire.TradeCommandAction{"decline", "retract"} {
			t.Run(role+"/"+string(action), func(t *testing.T) {
				t.Parallel()
				f := fundedCancellation(t, role, "payment_sent")
				var receipt wire.Receipt
				f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: "payment_sent", Payout: &f.refund}), 200, &receipt)
				pending := receipt.Trade
				actor := f.buyer
				if action == "retract" {
					actor = f.seller
				}
				undo := tradeSigned(actor, pending, action, market.TradePayload{})
				accept := tradeSigned(f.buyer, pending, "refund", market.TradePayload{Payout: &f.refund})
				current := raceTradeCommands(t, pending, f.reader, actor, undo, f.buyer, accept)
				if current.State == "payment_sent" {
					// Also exercise the irreversible boundary deterministically when undo won.
					f.seller.call(t, "command", tradeSigned(f.seller, current, "cancel", market.TradePayload{PreviousState: "payment_sent", Payout: &f.refund}), 200, &receipt)
					f.buyer.call(t, "command", tradeSigned(f.buyer, receipt.Trade, "refund", market.TradePayload{Payout: &f.refund}), 200, &receipt)
					current = receipt.Trade
				}
				if current.State != "refunding" {
					t.Fatal("acceptance lost refund execution")
				}
				f.seller.call(t, "command", tradeSigned(f.seller, current, "retract", market.TradePayload{}), 409, nil)
				f.buyer.call(t, "command", tradeSigned(f.buyer, current, "decline", market.TradePayload{}), 409, nil)
				f.buyer.call(t, "command", tradeSigned(f.buyer, current, "chat", market.TradePayload{Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32)}), 409, nil)
			})
		}
	}
}

func TestMatchedCancellationReturnsOnlyObservedContributions(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, paired := range []bool{false, true} {
			t.Run(role+"/paired="+strconv.FormatBool(paired), func(t *testing.T) {
				t.Parallel()
				f := fundedCancellationFixture(t, role, "matched", "", false, paired)
				var receipt wire.Receipt
				request := tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: "matched", Payout: &f.refund})
				coins := f.reader.coins
				f.reader.coins = nil
				f.seller.call(t, "command", request, 409, nil)
				f.reader.coins = coins
				first := f.seller.call(t, "command", request, 200, &receipt)
				reads := f.reader.reads
				again := f.seller.call(t, "command", request, 200, nil)
				if string(first) != string(again) || reads != f.reader.reads {
					t.Fatal("duplicate request repeated observations or changed receipt")
				}
				pending := receipt.Trade
				d, _ := market.ReadDetails(pending)
				if d.Payout != nil || d.CancellationState != "matched" || len(d.Locks) != market.EscrowLockCount || d.MakerBondPaired != paired {
					t.Fatal("request invented a payout or contribution")
				}
				f.seller.call(t, "command", tradeSigned(f.seller, pending, "chat", market.TradePayload{Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32)}), 409, nil)
				f.buyer.call(t, "command", tradeSigned(f.buyer, pending, "chat", market.TradePayload{Cipher: strings.Repeat("b", 100), Commitment: strings.Repeat("22", 32)}), 200, nil)
				f.seller.call(t, "command", tradeSigned(f.seller, pending, "refund", market.TradePayload{Payout: &f.refund}), 409, nil)
				f.buyer.call(t, "command", tradeSigned(f.buyer, pending, "decline", market.TradePayload{}), 200, &receipt)
				if receipt.Trade.State != "matched" {
					t.Fatal("decline did not restore the matched trade")
				}
				f.seller.call(t, "command", tradeSigned(f.seller, receipt.Trade, "cancel", market.TradePayload{PreviousState: "matched", Payout: &f.refund}), 200, &receipt)
				f.buyer.call(t, "command", tradeSigned(f.buyer, receipt.Trade, "refund", market.TradePayload{Payout: &f.refund}), 200, &receipt)
				if receipt.Trade.State != "refunding" {
					t.Fatal("refund not reserved")
				}
				f.seller.call(t, "command", tradeSigned(f.seller, receipt.Trade, "retract", market.TradePayload{}), 409, nil)
			})
		}
	}
}

func TestMatchedCancellationRacesPaymentReadiness(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			t.Parallel()
			f := fundedCancellation(t, role, "matched")
			d, err := market.ReadDetails(f.trade)
			if err != nil {
				t.Fatal(err)
			}
			approval := tradeSigned(f.buyer, f.trade, "payout", market.TradePayload{Generation: d.Generation, Locks: d.Locks, Payout: &f.release, Refresh: f.refresh})
			cancel := tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: "matched", Payout: &f.refund})
			current := raceTradeCommands(t, f.trade, f.reader, f.buyer, approval, f.seller, cancel)
			after, err := market.ReadDetails(current)
			if err != nil || !slices.Equal(after.Locks, d.Locks) || len(after.Funding) != 0 {
				t.Fatal("race changed the secured contributions", err)
			}
			switch current.State {
			case "funded":
				if after.Cancellation != nil || after.Payout == nil || after.ReadinessRenewal == nil {
					t.Fatal("readiness committed without the exact payout and renewal")
				}
			case "cancelling":
				if after.Cancellation == nil || after.Payout != nil || after.PaymentReadyAt != 0 {
					t.Fatal("cancellation committed with payment authority")
				}
			default:
				t.Fatal("unexpected race outcome", current.State)
			}
		})
	}
}

func arbiterSigned(t *testing.T, a *market.Authority, trade wire.Trade, action wire.TradeCommandAction, p any) wire.SignedTradeCommand {
	t.Helper()
	raw, _ := json.Marshal(p)
	c := wire.TradeCommand{CommandId: randomToken()[:8] + "-0000-4000-8000-" + randomToken()[:12], Actor: a.PublicKey, TradeId: trade.Id, ExpectedRevision: trade.Revision, Action: action, Payload: string(raw), Network: market.Network, Coordinator: market.Coordinator}
	h := sha256.Sum256(market.TradeCommandBytes(c))
	sig, e := a.Identity.SignMessage(context.Background(), h[:])
	if e != nil {
		t.Fatal(e)
	}
	return wire.SignedTradeCommand{Command: c, Signature: sig}
}

func TestDisputeFreezesWholeChatAndAcceptsOneStatementPerParticipant(t *testing.T) {
	f := fundedCancellation(t, "buyer", "payment_sent")
	invalidChat := tradeSigned(f.buyer, f.trade, "chat", market.TradePayload{Cipher: strings.Repeat("a", 100)})
	f.buyer.call(t, "command", invalidChat, 409, nil)
	first := tradeSigned(f.buyer, f.trade, "chat", market.TradePayload{Cipher: strings.Repeat("a", 100), Commitment: strings.Repeat("11", 32)})
	second := tradeSigned(f.seller, f.trade, "chat", market.TradePayload{Cipher: strings.Repeat("b", 100), Commitment: strings.Repeat("22", 32)})
	f.buyer.call(t, "command", first, 200, nil)
	f.seller.call(t, "command", second, 200, nil)

	var suffix []wire.SignedTradeCommand
	f.buyer.call(t, "chat", map[string]any{"id": f.trade.Id, "after": first.Command.CommandId}, 200, &suffix)
	if len(suffix) != 1 || suffix[0].Command.CommandId != second.Command.CommandId {
		t.Fatal("chat cursor did not return exactly the unseen message")
	}

	d, _ := market.ReadDetails(f.trade)
	opening := tradeSigned(f.buyer, f.trade, "dispute", market.TradePayload{
		Generation: d.Generation, PreviousState: string(f.trade.State), Refresh: f.refresh, Locks: d.Locks,
	})
	// Even a fully funded trade with payment already reported waits until
	// the original funding deadline. An early request does not open a case.
	beforeDeadline := d
	beforeDeadline.FundingDeadline = time.Now().Unix() + 60
	settleDetails(t, f.db, f.trade.Id, &beforeDeadline)
	early := f.buyer.invoke("command", opening)
	if early.Status != 409 || !strings.Contains(string(early.Payload), "dispute_too_early") || f.current().State != "payment_sent" {
		t.Fatalf("unexpected early dispute result: %d %s", early.Status, early.Payload)
	}
	settleDetails(t, f.db, f.trade.Id, &d)
	var opened wire.Receipt
	f.buyer.call(t, "command", opening, 200, &opened)
	d, _ = market.ReadDetails(opened.Trade)
	want := []string{first.Command.CommandId, second.Command.CommandId}
	if !slices.Equal(d.DisputeTranscript, want) {
		t.Fatalf("frozen transcript = %v, want %v", d.DisputeTranscript, want)
	}
	wantDigest, err := market.DisputeTranscriptDigest([]wire.SignedTradeCommand{first, second})
	if err != nil || d.DisputeTranscriptDigest != wantDigest {
		t.Fatalf("frozen transcript digest = %q, want %q (err %v)", d.DisputeTranscriptDigest, wantDigest, err)
	}
	var transcript []wire.SignedTradeCommand
	f.buyer.call(t, "chat", map[string]any{"all": true, "id": opened.Trade.Id}, 200, &transcript)
	if len(transcript) != 2 || transcript[0].Command.CommandId != want[0] || transcript[1].Command.CommandId != want[1] {
		t.Fatalf("ordered transcript differs: %+v", transcript)
	}
	var numericAll []wire.SignedTradeCommand
	f.buyer.call(t, "chat", map[string]any{"all": true, "id": opened.Trade.Id}, 200, &numericAll)
	if !reflect.DeepEqual(transcript, numericAll) {
		t.Fatal("all=true and all=1 returned different frozen transcripts")
	}

	// Once the same row commits the boundary, a new message can be neither
	// appended nor selected for evidence.
	f.seller.call(t, "command", tradeSigned(f.seller, opened.Trade, "chat", market.TradePayload{Cipher: strings.Repeat("c", 100), Commitment: strings.Repeat("33", 32)}), 409, nil)
	invalid := tradeSigned(f.buyer, opened.Trade, "evidence", market.TradePayload{
		Generation: d.Generation, Dispute: d.Dispute.Command.CommandId,
		ChatDisclosure: "all", ChatIDs: want[:1], Ciphers: []string{strings.Repeat("d", 100)},
	})
	f.buyer.call(t, "command", invalid, 409, nil)

	all := tradeSigned(f.buyer, opened.Trade, "evidence", market.TradePayload{
		Generation: d.Generation, Dispute: d.Dispute.Command.CommandId,
		ChatDisclosure: "all", ChatIDs: want, Ciphers: []string{strings.Repeat("e", 100)},
	})
	firstReceipt := f.buyer.call(t, "command", all, 200, nil)
	retryReceipt := f.buyer.call(t, "command", all, 200, nil)
	if string(firstReceipt) != string(retryReceipt) {
		t.Fatal("exact statement retry changed its receipt")
	}
	current := f.current()
	d, _ = market.ReadDetails(current)
	if got := d.Evidence[f.buyer.actor].Command.CommandId; got != all.Command.CommandId {
		t.Fatalf("saved statement = %q, want %q", got, all.Command.CommandId)
	}
	replacement := tradeSigned(f.buyer, current, "evidence", market.TradePayload{
		Generation: d.Generation, Dispute: d.Dispute.Command.CommandId,
		ChatDisclosure: "none", ChatIDs: []string{}, Ciphers: []string{strings.Repeat("f", 100)},
	})
	f.buyer.call(t, "command", replacement, 409, nil)

	peer := tradeSigned(f.seller, current, "evidence", market.TradePayload{
		Generation: d.Generation, Dispute: d.Dispute.Command.CommandId,
		ChatDisclosure: "none", ChatIDs: []string{}, Ciphers: []string{strings.Repeat("1", 100)},
	})
	f.seller.call(t, "command", peer, 200, nil)
	d, _ = market.ReadDetails(f.current())
	if len(d.Evidence) != 2 {
		t.Fatalf("statements = %d, want one per participant", len(d.Evidence))
	}
}

func TestConcurrentChatIsIncludedOrRejectedAtDisputeBoundary(t *testing.T) {
	f := fundedCancellation(t, "buyer", "payment_sent")
	d, _ := market.ReadDetails(f.trade)
	chat := tradeSigned(f.seller, f.trade, "chat", market.TradePayload{
		Cipher: strings.Repeat("c", 100), Commitment: strings.Repeat("33", 32),
	})
	opening := tradeSigned(f.buyer, f.trade, "dispute", market.TradePayload{
		Generation: d.Generation, PreviousState: string(f.trade.State), Refresh: f.refresh, Locks: d.Locks,
	})
	type result struct {
		kind string
		code int
	}
	start := make(chan struct{})
	results := make(chan result, 2)
	var wg sync.WaitGroup
	for _, job := range []struct {
		kind    string
		browser *browser
		command wire.SignedTradeCommand
	}{{"chat", f.seller, chat}, {"dispute", f.buyer, opening}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			response := job.browser.invoke("command", job.command)

			results <- result{job.kind, response.Status}
		}()
	}
	close(start)
	wg.Wait()
	close(results)
	codes := map[string]int{}
	for outcome := range results {
		codes[outcome.kind] = outcome.code
	}
	if codes["dispute"] != 200 || codes["chat"] != 200 && codes["chat"] != 409 {
		t.Fatalf("race status = %#v", codes)
	}

	current := f.current()
	d, _ = market.ReadDetails(current)
	if current.State != "disputed" {
		t.Fatalf("race left trade in %s", current.State)
	}
	wantMessages := []wire.SignedTradeCommand{}
	wantIDs := []string{}
	if codes["chat"] == 200 {
		chat.Recovery = nil // Private coordinator recovery never enters public chat.
		wantMessages = append(wantMessages, chat)
		wantIDs = append(wantIDs, chat.Command.CommandId)
	}
	wantDigest, err := market.DisputeTranscriptDigest(wantMessages)
	if err != nil || !slices.Equal(d.DisputeTranscript, wantIDs) || d.DisputeTranscriptDigest != wantDigest {
		t.Fatalf("race boundary ids=%v digest=%q, want ids=%v digest=%q (err %v)", d.DisputeTranscript, d.DisputeTranscriptDigest, wantIDs, wantDigest, err)
	}
	var frozen []wire.SignedTradeCommand
	f.buyer.call(t, "chat", map[string]any{"all": true, "id": current.Id}, 200, &frozen)
	if !reflect.DeepEqual(frozen, wantMessages) {
		t.Fatalf("frozen records = %+v, want %+v", frozen, wantMessages)
	}
	// No later message can cross the already committed boundary.
	f.seller.call(t, "command", tradeSigned(f.seller, current, "chat", market.TradePayload{
		Cipher: strings.Repeat("d", 100), Commitment: strings.Repeat("44", 32),
	}), 409, nil)
}

func TestDisputeExactRulingAuthorizationAndReceipts(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, variant := range []string{"buyer", "seller", "timeout"} {
			t.Run(role+"/"+variant, func(t *testing.T) {
				t.Parallel()
				recipient := variant
				if variant == "timeout" {
					recipient = "buyer"
				}
				f := fundedCancellation(t, role, "payment_sent")
				d, _ := market.ReadDetails(f.trade)
				opening := tradeSigned(f.buyer, f.trade, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: string(f.trade.State), Refresh: f.refresh, Locks: d.Locks})
				var receipt wire.Receipt
				started := time.Now().Unix()
				f.buyer.call(t, "command", opening, 200, &receipt)
				original := f.buyer.call(t, "command", opening, 200, nil)
				again := f.buyer.call(t, "command", opening, 200, nil)
				if string(original) != string(again) {
					t.Fatal("lost opening reply changed receipt")
				}
				current := f.current()
				d, _ = market.ReadDetails(current)
				if d.StatementDeadline < started+86400 || d.StatementDeadline > time.Now().Unix()+86400 {
					t.Fatalf("unexpected statement deadline: %d", d.StatementDeadline)
				}
				f.seller.call(t, "command", tradeSigned(f.seller, current, "release", releaseApproval(t, f.release)), 409, nil)
				f.seller.call(t, "command", tradeSigned(f.seller, current, "cancel", market.TradePayload{PreviousState: "disputed", Payout: &f.refund}), 409, nil)
				evidence := tradeSigned(f.buyer, current, "evidence", market.TradePayload{Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, ChatDisclosure: "none", ChatIDs: []string{}, Ciphers: []string{strings.Repeat("a", 100)}})
				// Exercise both ways the deadline can pass, with zero or one statement.
				empty := variant == "timeout" && role == "buyer"
				if !empty {
					f.buyer.call(t, "command", evidence, 200, nil)
				}
				current = f.current()
				d, _ = market.ReadDetails(current)
				f.buyer.call(t, "arbiter", arbiterSigned(t, f.authority, current, "review", map[string]any{"at": time.Now().Unix()}), 200, nil)
				invalid := arbiterSigned(t, f.authority, current, "review", map[string]any{"at": time.Now().Unix()})
				invalid.Signature = strings.Repeat("00", 64)
				f.buyer.call(t, "arbiter", invalid, 403, nil)
				proposal := current
				d.Outcome = "dispute"
				d.Executor = recipient
				rows := market.Allocation{}
				for _, source := range []string{"principal", "maker_bond", "taker_bond"} {
					shares := market.Shares{}
					if recipient == "buyer" {
						shares.BuyerBps = 10000
					} else {
						shares.SellerBps = 10000
					}
					rows = append(rows, market.AllocationRow{Role: source, Shares: shares})
				}
				d.Allocation = &rows
				d.Approvers = "either"
				market.PutDetails(&proposal, d)
				encoded, _ := json.Marshal(proposal)
				cmd := walletfixture.Command(t.Context(), `import {CSVMultisigTapscript} from '@arkade-os/sdk';import {payoutTemplate} from './web/src/trade/model.ts';import {psbtString} from './web/src/wallet/psbt.ts';const t=JSON.parse(process.argv[1]),w={serverUnrollScript:CSVMultisigTapscript.decode(Uint8Array.from(Buffer.from(process.argv[2],'hex')))},bundles={};for(const executor of ['buyer','seller']){const d=JSON.parse(t.details);d.executor=executor;t.details=JSON.stringify(d);const x=payoutTemplate(w,t);bundles[executor]={signedArkTx:psbtString(x.arkTx),checkpointTxs:x.checkpoints.map(psbtString),pendingProof:psbtString(x.proof)}}process.stdout.write(JSON.stringify(bundles));`, string(encoded), f.authority.CheckpointScript)
				raw, e := cmd.Output()
				if e != nil {
					t.Fatal("SDK ruling template failed")
				}
				var bundles map[string]market.Submission
				if json.Unmarshal(raw, &bundles) != nil {
					t.Fatal("SDK ruling template decode")
				}
				sign := func(raw string) string {
					signed, e := f.authority.Identity.SignTransaction(context.Background(), raw, nil)
					if e != nil {
						t.Fatal(e)
					}
					return signed
				}
				for role, payout := range bundles {
					payout.SignedArkTx = sign(payout.SignedArkTx)
					payout.PendingProof = sign(payout.PendingProof)
					for i, cp := range payout.CheckpointTxs {
						payout.CheckpointTxs[i] = sign(cp)
					}
					bundles[role] = payout
				}
				payout := bundles[recipient]
				payload := market.TradePayload{Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, Approvers: "either", Bundles: bundles, Allocation: d.Allocation, FeeSats: "0", PenaltySats: "0", Reviewed: true, EvidenceIDs: market.EvidenceIDs(d)}
				signRuling := func(p market.TradePayload) wire.SignedTradeCommand {
					return arbiterSigned(t, f.authority, current, "ruling", p)
				}
				if empty {
					payload.NoStatementsAt = d.StatementDeadline
				}
				f.buyer.call(t, "arbiter", signRuling(payload), 409, nil)
				if variant == "timeout" {
					expired, _ := market.ReadDetails(current)
					expired.StatementDeadline = time.Now().Unix()
					settleDetails(t, f.db, current.Id, &expired)
					if empty {
						payload.NoStatementsAt = expired.StatementDeadline
						omitted := payload
						omitted.EvidenceIDs = nil
						f.buyer.call(t, "arbiter", signRuling(omitted), 409, nil)
					} else {
						f.buyer.call(t, "command", evidence, 200, nil) // Exact retry after the cutoff.
					}
				}
				status := 200
				if variant == "timeout" {
					status = 409
				}
				f.seller.call(t, "command", tradeSigned(f.seller, current, "evidence", market.TradePayload{Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, ChatDisclosure: "none", Ciphers: []string{strings.Repeat("b", 100)}}), status, nil)
				current = f.current()
				latest, _ := market.ReadDetails(current)
				payload.EvidenceIDs = market.EvidenceIDs(latest)
				for _, bad := range []string{"penalty", "fee", "recipient", "evidence"} {
					changed := payload
					switch bad {
					case "penalty":
						changed.PenaltySats = "1"
					case "fee":
						changed.FeeSats = "1"
					case "recipient":
						changed.Approvers = "split"
					case "evidence":
						changed.EvidenceIDs = []string{randomToken()[:8] + "-0000-4000-8000-" + randomToken()[:12]}
					}
					f.buyer.call(t, "arbiter", signRuling(changed), 409, nil)
				}
				ruling := signRuling(payload)
				first := f.buyer.call(t, "arbiter", ruling, 200, nil)
				retry := f.buyer.call(t, "arbiter", ruling, 200, nil)
				if string(first) != string(retry) {
					t.Fatal("ruling receipt changed")
				}
				current = f.current()
				d, _ = market.ReadDetails(current)
				if current.State != "disputed" || d.Released != nil {
					t.Fatal("arbiter alone started spending")
				}
				if variant == "timeout" {
					checkpoint := d
					checkpoint.Evidence, checkpoint.Executor = nil, recipient
					checkpoint.PriorRuling = &ruling
					if err := market.RulingApproved(current, checkpoint, payout); err != nil {
						t.Fatalf("lost the reviewed timeout in the financial checkpoint: %v", err)
					}
					changed := payload
					if empty {
						changed.NoStatementsAt--
					} else {
						changed.EvidenceIDs = []string{opening.Command.CommandId}
					}
					prior := signRuling(changed)
					checkpoint.PriorRuling = &prior
					if market.RulingApproved(current, checkpoint, payout) == nil {
						t.Fatal("renewed ruling changed the original timeout review")
					}
				}
				peer := f.buyer
				if recipient == "buyer" {
					peer = f.seller
				}
				if market.Role(current, peer.actor) == role {
					peer.call(t, "command", tradeSigned(peer, current, "payout", market.TradePayload{Payout: &payout}), 409, nil)
				}
				// The ordinary service refuses the experimental selection before any
				// role or payout is committed. One fixture subset then races both
				// settlement choices through the same SQL receipt owner.
				f.buyer.call(t, "command", tradeSigned(f.buyer, current, "accept_ruling", market.TradePayload{Generation: d.Generation, Ruling: d.Ruling.Command.CommandId, RulingDigest: market.RulingDigest(*d.Ruling), Executor: "buyer", BitcoinSelection: true}), 409, nil)
				if rejected, _ := market.ReadDetails(f.current()); rejected.Executor != "" {
					t.Fatal("disabled Bitcoin selection chose an executor")
				}
				f.buyer.api.BitcoinDisputesAcceptance = recipient == "seller"
				if f.buyer.api.BitcoinDisputesAcceptance {
					f.buyer.call(t, "command", tradeSigned(f.buyer, current, "accept_ruling", market.TradePayload{Generation: d.Generation, Ruling: d.Ruling.Command.CommandId, RulingDigest: market.RulingDigest(*d.Ruling), Executor: "buyer", BitcoinSelection: true}), 409, nil)
					f.buyer.api.AdminWebDir = t.TempDir()
					body, _ := json.Marshal(caseRequest{Trade: current.Id, Revision: current.Revision, Generation: d.Generation, Ruling: ruling.Command.CommandId})
					for attempt := 0; attempt < 2; attempt++ {
						response := httptest.NewRecorder()
						f.buyer.api.adminCase(response, httptest.NewRequest("POST", "/", strings.NewReader(string(body))), "open-bitcoin")
						if response.Code != 200 {
							t.Fatalf("open Bitcoin recovery: %d %s", response.Code, response.Body.String())
						}
						next := f.current()
						if attempt == 1 && next.Revision != current.Revision {
							t.Fatal("repeated invitation changed the trade revision")
						}
						current = next
					}
					d, _ = market.ReadDetails(current)
					if d.BitcoinRecoveryRuling != ruling.Command.CommandId {
						t.Fatal("Bitcoin recovery invitation missing")
					}
				}
				claims := []wire.SignedTradeCommand{}
				for _, person := range []*browser{f.buyer, f.seller} {
					claims = append(claims, tradeSigned(person, current, "accept_ruling", market.TradePayload{Generation: d.Generation, Ruling: d.Ruling.Command.CommandId, RulingDigest: market.RulingDigest(*d.Ruling), Executor: market.Role(current, person.actor), BitcoinSelection: recipient == "seller" && person == f.seller}))
				}
				// Keep response types in the current invoke owner; two simultaneous
				// accepted consents must serialize to exactly one selected branch.
				start := make(chan struct{})
				results := make(chan struct {
					index   int
					status  int
					payload string
				}, 2)
				for i, person := range []*browser{f.buyer, f.seller} {
					go func(i int, person *browser) {
						<-start
						r := person.invoke("command", claims[i])
						results <- struct {
							index   int
							status  int
							payload string
						}{i, r.Status, r.Payload}
					}(i, person)
				}
				close(start)
				firstClaim, secondClaim := <-results, <-results
				if firstClaim.status != 200 && secondClaim.status != 200 || firstClaim.status != 409 && secondClaim.status != 409 {
					t.Fatalf("claim race: %d / %d", firstClaim.status, secondClaim.status)
				}
				winner := firstClaim
				if winner.status != 200 {
					winner = secondClaim
				}
				winningBrowser := []*browser{f.buyer, f.seller}[winner.index]
				approvalReceipt := winningBrowser.call(t, "command", claims[winner.index], 200, nil)
				if string(approvalReceipt) != winner.payload {
					t.Fatal("lost approval reply changed its exact receipt")
				}
				current = f.current()
				d, _ = market.ReadDetails(current)
				selected := market.Role(current, winningBrowser.actor)
				bitcoin := recipient == "seller" && winner.index == 1
				if market.RulingUsesBitcoin(current, d) != bitcoin || bitcoin && (d.Released != nil || current.State != "disputed") || !bitcoin && (d.Released == nil || d.Released.SignedArkTx != bundles[selected].SignedArkTx) {
					t.Fatal("selection changed its settlement scope")
				}
				if d.Executor != selected || !market.RulingConsent(current, d, selected) || len(d.RulingConsents) != 1 {
					t.Fatal("race lost exact branch selection")
				}
				loser := []*browser{f.buyer, f.seller}[1-winner.index]
				loser.call(t, "command", tradeSigned(loser, current, "accept_ruling", market.TradePayload{Generation: d.Generation, Ruling: d.Ruling.Command.CommandId, RulingDigest: market.RulingDigest(*d.Ruling), Executor: market.Role(current, loser.actor)}), 200, nil)
				if recipient == "seller" {
					winningBrowser.call(t, "command", tradeSigned(winningBrowser, f.current(), "accept_ruling", market.TradePayload{Generation: d.Generation, Ruling: d.Ruling.Command.CommandId, RulingDigest: market.RulingDigest(*d.Ruling), Executor: selected, BitcoinSelection: !bitcoin}), 200, nil)
				}
				fresh := f.current()
				freshDetails, _ := market.ReadDetails(fresh)
				if market.RulingUsesBitcoin(fresh, freshDetails) != bitcoin || freshDetails.Executor != selected || freshDetails.RulingSelection.Signature != d.RulingSelection.Signature || market.RulingConsent(fresh, freshDetails, market.Role(current, loser.actor)) {
					t.Fatal("reload or late loser replaced original selection")
				}

				altered := ruling
				altered.Command.Payload = strings.Replace(altered.Command.Payload, `"feeSats":"0"`, `"feeSats":"1"`, 1)
				f.buyer.call(t, "arbiter", altered, 403, nil)
			})
		}
	}
}

func TestDisputeRacesSettlementAndCancellation(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, other := range []string{"paid", "release", "refund", "cancel"} {
			t.Run(role+"/"+other, func(t *testing.T) {
				t.Parallel()
				state := wire.TradeState("funded")
				if other == "release" {
					state = "payment_sent"
				}
				f := fundedCancellation(t, role, state)
				if other == "refund" {
					request := tradeSigned(f.seller, f.current(), "cancel", market.TradePayload{PreviousState: string(state), Payout: &f.refund})
					f.seller.call(t, "command", request, 200, nil)
				}
				current := f.current()
				d, _ := market.ReadDetails(current)
				opening := tradeSigned(f.buyer, current, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: string(current.State), Refresh: f.refresh, Locks: d.Locks})
				competitor := f.buyer
				payload := market.TradePayload{}
				if other == "paid" {
					payload = paymentApproval(t, current)
				}
				if other == "release" {
					competitor = f.seller
					payload = releaseApproval(t, f.release)
				}
				if other == "refund" {
					payload.Payout = &f.refund
				}
				if other == "cancel" {
					competitor = f.seller
					payload.PreviousState = string(current.State)
					payload.Payout = &f.refund
				}
				competing := tradeSigned(competitor, current, wire.TradeCommandAction(other), payload)
				current = raceTradeCommands(t, current, f.reader, f.buyer, opening, competitor, competing)
				d, _ = market.ReadDetails(current)
				if len(d.Locks) != market.EscrowLockCount || len(d.Funding) != 0 {
					t.Fatal("race changed the number of escrow contributions")
				}
			})
		}
	}
}

func TestFullChatBudgetComposesWithMultipartEvidenceAndExactRetry(t *testing.T) {
	f := fundedCancellation(t, "buyer", "payment_sent")
	accepted := 0
	for {
		command := tradeSigned(f.buyer, f.trade, "chat", market.TradePayload{Cipher: strings.Repeat("a", 12000), Commitment: strings.Repeat("11", 32)})
		encoded, _ := json.Marshal(command)
		var used int
		if err := f.db.Pool.QueryRow(context.Background(), `SELECT COALESCE(sum(octet_length(message::text)),0) FROM arket_v1.trade_chat WHERE trade_id=$1`, f.trade.Id).Scan(&used); err != nil {
			t.Fatal(err)
		}
		if used+len(encoded) > 524288 {
			f.buyer.call(t, "command", command, 409, nil)
			break
		}
		f.buyer.call(t, "command", command, 200, nil)
		accepted++
	}
	if accepted < 20 {
		t.Fatalf("only %d maximum-size messages accepted", accepted)
	}
	d, _ := market.ReadDetails(f.trade)
	var receipt wire.Receipt
	f.buyer.call(t, "command", tradeSigned(f.buyer, f.trade, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: string(f.trade.State), Refresh: f.refresh, Locks: d.Locks}), 200, &receipt)
	d, _ = market.ReadDetails(receipt.Trade)
	if len(d.DisputeTranscript) != accepted {
		t.Fatal("frozen messages changed at size limit")
	}
	parts := make([]string, 26)
	for i := range parts {
		parts[i] = strings.Repeat("a", 60000)
	}
	statement := tradeSigned(f.buyer, receipt.Trade, "evidence", market.TradePayload{Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, ChatDisclosure: "all", ChatIDs: d.DisputeTranscript, Ciphers: parts})
	original := f.buyer.call(t, "command", statement, 200, nil)
	retry := f.buyer.call(t, "command", statement, 200, nil)
	if string(original) != string(retry) {
		t.Fatal("multipart statement retry changed its exact receipt")
	}
	current, _ := market.ReadDetails(f.current())
	var payload market.TradePayload
	if json.Unmarshal([]byte(current.Evidence[f.buyer.actor].Command.Payload), &payload) != nil || !slices.Equal(payload.Ciphers, parts) {
		t.Fatal("stored evidence parts differ")
	}
	t.Logf("%d maximum-size chat messages retained; %d evidence bytes accepted through normal signed command", accepted, len(statement.Command.Payload))
}

type mockDisputeRefresher struct {
	queuedProof              string
	queueReads, queueCancels int
	minimumFee               int64
	queueOperator            *btcec.PublicKey
	stopAfterNonces          bool
	conflict                 bool
	info                     client.Info
	calls                    int
	registrationLost         bool
	lateRegistrationReply    bool
	stopAfterRegistration    bool
	resumes                  int
	pause                    chan struct{}
	delayIndex               bool
	published                []types.Vtxo
	commitmentTxid           string
	leafTxid                 string
	reader                   *tradeIndexer
	locks                    []market.Lock
	check                    func(cosigner *btcec.PrivateKey, proof, message string, forfeits []string, coins []types.Vtxo)
}

func (m *mockDisputeRefresher) QueuedRenewal(ctx context.Context, proof, message, registration, registerMessage string) (bool, error) {
	m.queueReads++
	if m.queueOperator == nil || !strings.HasPrefix(message, `{"type":"get-intent",`) || intent.Verify(proof, message, []*btcec.PublicKey{m.queueOperator}) != nil {
		return false, errors.New("invalid queue inspection")
	}
	if m.conflict || m.queuedProof != "" && m.queuedProof != registration {
		return false, errors.New("different queued intent")
	}
	return m.queuedProof != "", nil
}
func (m *mockDisputeRefresher) CancelQueuedRenewal(ctx context.Context, proof, message string) error {
	if m.queueOperator == nil || m.queuedProof == "" || !strings.HasPrefix(message, `{"type":"delete",`) || intent.Verify(proof, message, []*btcec.PublicKey{m.queueOperator}) != nil {
		return errors.New("invalid cancellation")
	}
	m.queueCancels++
	m.queuedProof = ""
	return nil
}

func expireRenewalSession(t *testing.T, db *store.Store, trade wire.Trade, d market.TradeDetails, m *mockDisputeRefresher) store.RefreshAttempt {
	t.Helper()
	saved, err := db.DisputeRefreshAttempt(t.Context(), trade, d)
	if err != nil || saved == nil || saved.RecoverAt == 0 {
		t.Fatalf("missing recovery window: %v", err)
	}
	before, _ := json.Marshal(saved)
	saved.RecoverAt = time.Now().Unix() - 1
	after, _ := json.Marshal(saved)
	changed, err := db.Pool.Exec(t.Context(), `UPDATE arket_v1.commands SET result=$1 WHERE result=$2 AND actor=$3 AND status=202`, after, before, d.Arbiter)
	if err != nil || changed.RowsAffected() != 1 {
		t.Fatalf("expire original session: %v", err)
	}
	m.queueOperator, err = market.Key(d.EscrowSigner())
	if err != nil {
		t.Fatal(err)
	}
	return *saved
}

func (m *mockDisputeRefresher) Ready(context.Context) error { return nil }
func (m *mockDisputeRefresher) SubmitTx(context.Context, string, []string) (string, string, []string, error) {
	return "", "", nil, errors.New("unused")
}
func (m *mockDisputeRefresher) FinalizeTx(context.Context, string, []string) error {
	return errors.New("unused")
}
func (m *mockDisputeRefresher) GetInfo(context.Context) (*client.Info, error) {
	return &m.info, nil
}
func (m *mockDisputeRefresher) CheckSponsoredRenewalFee(ctx context.Context, proof *psbt.Packet, coins []types.Vtxo, fee int64, rotation *ark.SignerRotation) error {
	return ark.CheckSponsoredRenewalFee(ctx, m, proof, coins, fee, rotation)
}
func (m *mockDisputeRefresher) RefreshDispute(ctx context.Context, cosigner *btcec.PrivateKey, proof, message string, forfeits []string, coins []types.Vtxo, checkpoints ark.RefreshCheckpoints) (string, string, error) {
	if checkpoints.IntentID == "" {
		if checkpoints.FeeSats < m.minimumFee {
			return "", "", &ark.RefreshFeeRequired{Sats: m.minimumFee}
		}
		if checkpoints.FeeSats > 0 {
			packet, err := market.ParsePSBT(proof)
			if err != nil {
				return "", "", err
			}
			if err := m.CheckSponsoredRenewalFee(ctx, packet, coins, checkpoints.FeeSats, checkpoints.Rotation); err != nil {
				return "", "", err
			}
		}
		if err := checkpoints.BeforeRegistration(ctx); err != nil {
			return "", "", err
		}
		m.calls++
		if m.registrationLost {
			m.queuedProof = proof
			return "", "", errors.New("lost registration reply")
		}
		if m.pause != nil {
			select {
			case <-m.pause:
			case <-ctx.Done():
				return "", "", ctx.Err()
			}
		}
		if m.lateRegistrationReply {
			// Ark returned the ID just as the batch deadline expired.
			var cancel context.CancelFunc
			ctx, cancel = context.WithDeadline(ctx, time.Now().Add(-time.Second))
			defer cancel()
		}
		if err := checkpoints.Registered(ctx, "opaque-provider-id"); err != nil {
			return "", "", err
		}
		if m.stopAfterRegistration {
			return "", "", errors.New("coordinator stopped before signing")
		}
	} else {
		if checkpoints.IntentID != "opaque-provider-id" {
			return "", "", errors.New("resumed a different registration")
		}
		m.resumes++
	}
	if err := checkpoints.BeforeSigning(ctx, m.commitmentTxid, m.leafTxid); err != nil {
		return "", "", err
	}
	if m.stopAfterNonces {
		return "", "", errors.New("lost signing session before shares")
	}
	if err := checkpoints.BeforeSignatures(ctx); err != nil {
		return "", "", err
	}
	if m.check != nil {
		m.check(cosigner, proof, message, forfeits, coins)
	}
	m.reader.mu.Lock()
	for i := range m.reader.coins {
		m.reader.coins[i].Spent = true
		m.reader.coins[i].SettledBy = m.commitmentTxid
	}
	for i, l := range m.locks {
		m.reader.coins = append(m.reader.coins, types.Vtxo{
			CommitmentTxids: []string{m.commitmentTxid},
			Outpoint:        types.Outpoint{Txid: m.leafTxid, VOut: uint32(i)},
			Script:          l.Script,
			Amount:          uint64(l.Value),
			ExpiresAt:       time.Now().Add(7 * 24 * time.Hour),
		})
	}
	if m.delayIndex {
		m.published = m.reader.coins
		m.reader.coins = nil
	}
	m.reader.mu.Unlock()
	return "", "", errors.New("lost finalization reply")
}

// The seller funds the renewal of a buyer-opened dispute. Its exact signed
// command owns the sponsor receipt even though the dispute owns the award.
func testSponsoredRenewal(t *testing.T, f cancellationFixture, trade wire.Trade, refresh market.DisputeRefresh, lost bool) {
	t.Helper()
	d, err := market.ReadDetails(trade)
	if err != nil {
		t.Fatal(err)
	}
	proof, err := market.ParsePSBT(refresh.Proof)
	if err != nil {
		t.Fatal(err)
	}
	if len(proof.Inputs) != 4 || len(proof.UnsignedTx.TxOut) != 3 || len(refresh.Forfeits) != 3 {
		t.Fatal("expected two escrow outputs and one sponsor")
	}
	point, input := proof.UnsignedTx.TxIn[3].PreviousOutPoint, proof.Inputs[3].WitnessUtxo
	f.reader.coins = append(f.reader.coins, types.Vtxo{
		Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index},
		Amount:   uint64(input.Value), Script: hex.EncodeToString(input.PkScript), ExpiresAt: time.Now().Add(7 * 24 * time.Hour),
	})
	batch := &mockDisputeRefresher{reader: f.reader, locks: d.Locks, registrationLost: lost,
		commitmentTxid: strings.Repeat("cf", 32), leafTxid: strings.Repeat("ef", 32)}
	batch.info.Fees.IntentFees.IntentOffchainInputProgram = "1.0"
	f.seller.api.Offchain = batch
	approve := func() (wire.SignedTradeCommand, []byte) {
		t.Helper()
		signed := tradeSigned(f.seller, trade, "renew_escrow", market.TradePayload{
			Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, Locks: d.Locks, Refresh: &refresh,
		})
		var receipt wire.Receipt
		body := f.seller.call(t, "command", signed, 200, &receipt)
		trade = receipt.Trade
		d, err = market.ReadDetails(trade)
		if err != nil || d.Renewal == nil || market.RulingDigest(*d.Renewal) != market.RulingDigest(signed) {
			t.Fatal("paid renewal lost the sponsor's command")
		}
		return signed, body
	}
	review := func() (wire.Trade, string) {
		t.Helper()
		api := &API{Store: f.db, TradeAuthority: f.authority, Ark: f.seller.api.Ark, Offchain: batch}
		updated, status, err := api.reviewEscrowFunding(t.Context(), trade, d)
		api.WaitDisputeRenewals()
		if err != nil {
			t.Fatal(err)
		}
		return updated, status
	}
	checkReserved := func(want bool) {
		t.Helper()
		var reserved bool
		err := f.db.Pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM arket_v1.commands WHERE command_id=$1 AND digest=$2 AND status=202)`,
			"renewal-sponsor-input:"+point.String(), market.RulingDigest(*d.Renewal)).Scan(&reserved)
		if err != nil || reserved != want {
			t.Fatalf("sponsor reservation = %t, want %t: %v", reserved, want, err)
		}
	}
	if !lost {
		// A fee input can disappear after command admission. Neither a
		// spent coin nor a conflicting reservation can reach registration.
		sponsor := &f.reader.coins[len(f.reader.coins)-1]
		spent, _ := approve()
		sponsor.Spent = true
		if _, status := review(); status != sponsoredRenewalStopped || batch.calls != 0 {
			t.Fatalf("unavailable sponsor was not stopped: %q", status)
		}
		f.seller.call(t, "receipt", spent, 409, nil)
		checkReserved(false)
		sponsor.Spent = false

		conflict, _ := approve()
		reservation := "renewal-sponsor-input:" + point.String()
		if _, err := f.db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.commands(actor,command_id,digest,status,result)
			VALUES('escrow-reservation',$1,'other',202,$2)`, reservation, []byte(`{}`)); err != nil {
			t.Fatal(err)
		}
		if _, status := review(); status != sponsoredRenewalStopped || batch.calls != 0 {
			t.Fatalf("conflicting sponsor was not stopped: %q", status)
		}
		f.seller.call(t, "receipt", conflict, 409, nil)
		if tag, err := f.db.Pool.Exec(t.Context(), `DELETE FROM arket_v1.commands WHERE command_id=$1 AND digest='other' AND status=202`, reservation); err != nil || tag.RowsAffected() != 1 {
			t.Fatalf("other reservation changed: %v", err)
		}

		// Reprice only after command admission. A pre-registration refusal
		// allows a fresh approval of these same inputs under a new command.
		refused, _ := approve()
		batch.info.Fees.IntentFees.IntentOffchainInputProgram = "2.0"
		if _, status := review(); status == "" || batch.calls != 0 {
			t.Fatal("registered a repriced approval")
		}
		checkReserved(false)
		var reason wire.Failure
		body := f.seller.call(t, "receipt", refused, 409, &reason)
		if reason.Code != "renewal_fee_changed" || !strings.Contains(reason.Message, "fee changed before registration") || string(f.seller.call(t, "command", refused, 409, nil)) != string(body) {
			t.Fatal("lost the exact fee refusal")
		}
		// The other participant can replace the stopped sponsorship with
		// a free approval, even while its original author is offline.
		progress := map[string]any{"id": trade.Id, "renewal_progress": true}
		f.buyer.call(t, "trade", progress, 409, &reason)
		if reason.Code != "renewal_fee_changed" {
			t.Fatal("the peer could not distinguish a stopped renewal")
		}
		var opening market.TradePayload
		if err := json.Unmarshal([]byte(d.Dispute.Command.Payload), &opening); err != nil {
			t.Fatal(err)
		}
		batch.info.Fees.IntentFees.IntentOffchainInputProgram = "0.0"
		var replaced wire.Receipt
		f.buyer.call(t, "command", tradeSigned(f.buyer, trade, "renew_escrow", market.TradePayload{
			Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, Locks: d.Locks, Refresh: opening.Refresh,
		}), 200, &replaced)
		trade = replaced.Trade
		batch.info.Fees.IntentFees.IntentOffchainInputProgram = "1.0"
	}
	signed, body := approve()
	if !lost {
		// A session lock alone is transient. Registration can retry the exact
		// approval after the competing writer releases the input.
		held, err := f.db.Pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer held.Rollback(t.Context())
		if _, err = held.Exec(t.Context(), `SELECT pg_advisory_xact_lock(hashtextextended($1,2))`, point.String()); err != nil {
			t.Fatal(err)
		}
		if _, status := review(); status == sponsoredRenewalStopped || batch.calls != 0 {
			t.Fatalf("lock contention retired or registered the approval: %q", status)
		}
		checkReserved(false)
		if pending, err := f.db.DisputeRefreshAttempt(t.Context(), trade, d); err != nil || pending != nil {
			t.Fatalf("contention left a checkpoint: %v %v", pending, err)
		}
		if err := held.Rollback(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		updated, status := review()
		if status == "" || updated.Revision != trade.Revision || batch.calls != 1 {
			t.Fatalf("unobserved renewal advanced or repeated: %q calls=%d", status, batch.calls)
		}
		checkReserved(true)
		if string(f.seller.call(t, "receipt", signed, 200, nil)) != string(body) {
			t.Fatal("paid approval receipt changed")
		}
	}
	if lost {
		attempt, err := f.db.DisputeRefreshAttempt(t.Context(), trade, d)
		if err != nil || attempt == nil || attempt.IntentID != "" || attempt.Stopped {
			t.Fatal("lost registration did not keep the original attempt")
		}
		// A delayed fee refusal from a competing reviewer cannot release an
		// input once registration has started, even with no registration ID.
		if stopped, err := f.db.StopSponsoredRefresh(t.Context(), trade, d, attempt.Signed, sponsoredRenewalStopped); err != nil || stopped {
			t.Fatalf("late fee refusal stopped a claimed registration: %v", err)
		}
		checkReserved(true)
		f.buyer.call(t, "trade", map[string]any{"id": trade.Id, "renewal_progress": true}, 200, nil)
		if string(f.seller.call(t, "receipt", signed, 200, nil)) != string(body) {
			t.Fatal("late fee refusal rewrote the paid receipt")
		}
		expireRenewalSession(t, f.db, trade, d, batch)
		if _, status := review(); status == "" || batch.calls != 2 || batch.queueCancels != 1 {
			t.Fatalf("sponsored registration did not recover: %q calls=%d cancels=%d", status, batch.calls, batch.queueCancels)
		}
		checkReserved(true)
		// Lose the second reply too, then reprice the renewal. Neither a
		// queue conflict nor the earlier price can release the sponsor.
		expireRenewalSession(t, f.db, trade, d, batch)
		batch.info.Fees.IntentFees.IntentOffchainInputProgram = "2.0"
		batch.conflict = true
		if _, status := review(); status == "" || batch.queueCancels != 1 {
			t.Fatal("conflicting registration was cleared")
		}
		checkReserved(true)
		batch.conflict = false
		if _, status := review(); status == "" || batch.calls != 2 || batch.queueCancels != 2 {
			t.Fatalf("repriced sponsorship was not retired: %q", status)
		}
		checkReserved(false)
		f.seller.call(t, "receipt", signed, 409, nil)
		// A fresh approval can reuse the exact same unspent wallet input.
		batch.info.Fees.IntentFees.IntentOffchainInputProgram = "1.0"
		batch.registrationLost = false
		signed, body = approve()
		if _, status := review(); status == "" || batch.calls != 3 {
			t.Fatalf("could not reuse the cleared sponsor: %q", status)
		}
		checkReserved(true)
	}
	// Both observed replacements are insufficient until the sponsor's
	// change is visible with the exact amount, destination and commitment.
	change := proof.UnsignedTx.TxOut[2]
	f.reader.coins = append(f.reader.coins, types.Vtxo{
		Outpoint: types.Outpoint{Txid: batch.leafTxid, VOut: 2}, CommitmentTxids: []string{batch.commitmentTxid},
		Amount: uint64(change.Value), Script: hex.EncodeToString(change.PkScript), ExpiresAt: time.Now().Add(7 * 24 * time.Hour),
	})
	updated, status := review()
	after, err := market.ReadDetails(updated)
	wantCalls := 1
	if lost {
		wantCalls = 3
	}
	if err != nil || status != "" || batch.calls != wantCalls || after.RefreshProof == nil || after.Locks[0].Txid != batch.leafTxid {
		t.Fatalf("missing paid renewal completion: %q, %v", status, err)
	}
	if old, current := market.CurrentEscrowRenewal(after); current || !old.ReplacedBy(updated, after) {
		t.Fatal("completed sponsorship did not retain the exact prior authorization")
	}
	if string(f.seller.call(t, "command", signed, 200, nil)) != string(body) {
		t.Fatal("completed renewal lost its original command receipt")
	}
}

// Losing the completed receipt must not turn a retained approval into
// permission to proceed. Restore the exact receipt and retry the same invitation.
func checkExitRenewalReceipt(t *testing.T, db *store.Store, trade wire.Trade, d market.TradeDetails) {
	t.Helper()
	id := "refresh:" + trade.Id + ":" + d.Renewal.Command.CommandId
	var original []byte
	if err := db.Pool.QueryRow(t.Context(), `SELECT result FROM arket_v1.commands WHERE actor=$1 AND command_id=$2 AND status=200`, d.Arbiter, id).Scan(&original); err != nil {
		t.Fatal(err)
	}
	set := func(status int, result []byte) {
		t.Helper()
		if _, err := db.Pool.Exec(t.Context(), `UPDATE arket_v1.commands SET status=$3,result=$4 WHERE actor=$1 AND command_id=$2`, d.Arbiter, id, status, result); err != nil {
			t.Fatal(err)
		}
	}
	cmd := d.Ruling.Command
	cmd.Action, cmd.CommandId, cmd.ExpectedRevision = "open_bitcoin", "open-bitcoin:"+market.RulingDigest(*d.Ruling), trade.Revision
	for _, status := range []int{202, 410, 200} {
		result := original
		if status == 200 {
			result = []byte(`{"Commitment":"different","Leaf":"different"}`)
		}
		set(status, result)
		out, err := db.ApplyTrade(t.Context(), cmd, trade, nil, time.Time{}, nil)
		if err != nil || out.Status != 409 || !strings.Contains(string(out.Body), "refresh_pending") {
			t.Fatalf("renewal receipt %d: %d %s %v", status, out.Status, out.Body, err)
		}
	}
	set(200, original)
}

// Exercise the admin invitation at the same boundary used by the dashboard.
func openRulingExit(t *testing.T, api *API, trade wire.Trade) wire.Trade {
	t.Helper()
	api.BitcoinDisputesAcceptance = true
	api.AdminWebDir = t.TempDir()
	d, err := market.ReadDetails(trade)
	if err != nil || d.Ruling == nil {
		t.Fatal("expected a fresh ruling")
	}
	body, _ := json.Marshal(caseRequest{Trade: trade.Id, Revision: trade.Revision, Generation: d.Generation, Ruling: d.Ruling.Command.CommandId})
	response := httptest.NewRecorder()
	api.adminCase(response, httptest.NewRequest("POST", "/", strings.NewReader(string(body))), "open-bitcoin")
	var receipt wire.Receipt
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &receipt) != nil {
		t.Fatalf("opening unilateral exit: %d %s", response.Code, response.Body.String())
	}
	next, err := market.ReadDetails(receipt.Trade)
	if err != nil || next.BitcoinRecoveryRuling != d.Ruling.Command.CommandId || next.Executor != "" ||
		next.RulingSelection != nil || next.Released != nil || !slices.Equal(next.Locks, d.Locks) ||
		d.Renewal != nil && (next.Renewal == nil || market.RulingDigest(*next.Renewal) != market.RulingDigest(*d.Renewal)) {
		t.Fatal("invitation failed to preserve the renewal or selected a payout")
	}
	return receipt.Trade
}

func TestDisputeRefreshAdmissionAndArbiterReviewRefresh(t *testing.T) {
	for _, openerRole := range []string{"buyer", "seller"} {
		for _, mode := range []string{"expired", "swept", "lost-registration", "lost-nonces", "accepted", "accepted-resume-registration", "accepted-revised-expiry", "accepted-dispatched", "accepted-lost-registration", "sponsored-change", "sponsored-lost-registration"} {
			accepted := strings.HasPrefix(mode, "accepted")
			sponsored := strings.HasPrefix(mode, "sponsored")
			if accepted && openerRole != "seller" || sponsored && openerRole != "buyer" {
				continue
			}
			t.Run(openerRole+"/"+mode, func(t *testing.T) {
				t.Parallel()
				f := fundedCancellation(t, "buyer", "payment_sent")
				cmd := walletfixture.Command(t.Context(), `
import {DefaultVtxo, SingleKey} from '@arkade-os/sdk';
import {tradeCryptoFixture} from './web/test/trade-fixture.ts';
import {signDisputeRefresh} from './web/src/wallet/trade.ts';
const [role,arb,paid]=process.argv.slice(1);
const f=await tradeCryptoFixture('buyer',arb);
try {
 const refresh=await signDisputeRefresh(f[role],f[role+'Member'],f.trade);
 let sponsored,again;
 if(paid==="true"){
  const signer=SingleKey.fromRandomBytes();
  const contract=new DefaultVtxo.Script({pubKey:await signer.xOnlyPublicKey(),serverPubKey:await f.operator.xOnlyPublicKey(),
   csvTimelock:{type:'seconds',value:BigInt(f.data.delay)}});
  const coin={txid:'db'.repeat(32),vout:1,value:5000,tapTree:contract.encode(),proofTapLeafScript:contract.forfeit(),
   forfeitTapLeafScript:contract.forfeit(),status:{confirmed:true},createdAt:new Date()};
  sponsored=await signDisputeRefresh(f.seller,f.sellerMember,f.trade,{coin,signer,script:Buffer.from(contract.pkScript).toString('hex'),feeSats:3});
 }else{
  const next={...f.trade,details:JSON.stringify({...f.data,locks:f.data.locks.map((l,i)=>({...l,txid:'e2'.repeat(32),vout:i}))})};
  again=await signDisputeRefresh(f[role],f[role+'Member'],next);
 }
 process.stdout.write(JSON.stringify({trade:f.trade,refresh,again,sponsored,checkpoint:f.checkpointTapscript}));
}finally{f.close();}`, openerRole, f.authority.PublicKey, strconv.FormatBool(sponsored))
				raw, err := cmd.Output()
				if err != nil {
					t.Fatalf("TS dispute refresh fixture failed: %v", err)
				}
				var fixture struct {
					Trade      wire.Trade
					Refresh    market.DisputeRefresh
					Again      market.DisputeRefresh
					Sponsored  market.DisputeRefresh
					Checkpoint string
				}
				if json.Unmarshal(raw, &fixture) != nil {
					t.Fatal("invalid TS dispute refresh fixture")
				}
				f.authority.CheckpointScript = fixture.Checkpoint
				d, _ := market.ReadDetails(fixture.Trade)
				f.buyer.api.WalletNetwork.Signer = "02" + d.Operator
				d.Maker.Actor = f.buyer.actor
				d.Taker.Actor = f.seller.actor
				d.FundingDeadline = time.Now().Add(-time.Minute).Unix()
				if d.MatchProof == nil {
					mp, _ := f.authority.SignMatch(context.Background(), fixture.Trade.Id, d)
					d.MatchProof = &mp
				}
				if d.TimingProof == nil {
					tp, _ := f.authority.SignTiming(context.Background(), fixture.Trade.Id, d, d.PaymentReadyAt)
					d.TimingProof = &tp
				}
				fixture.Trade.Maker = f.buyer.actor
				fixture.Trade.Taker = &f.seller.actor
				market.PutDetails(&fixture.Trade, d)
				if _, err := f.db.Pool.Exec(context.Background(), `UPDATE arket_v1.trades SET id=$2,details=$3 WHERE id=$1`, f.trade.Id, fixture.Trade.Id, fixture.Trade.Details); err != nil {
					t.Fatal(err)
				}
				f.trade = fixture.Trade
				originalLocks := slices.Clone(d.Locks)

				setCoins := func(expired, swept, spent bool) {
					f.reader.mu.Lock()
					defer f.reader.mu.Unlock()
					f.reader.coins = nil
					exp := time.Now().Add(30 * 24 * time.Hour)
					if expired {
						exp = time.Now().Add(-time.Minute)
					}
					for _, l := range originalLocks {
						f.reader.coins = append(f.reader.coins, types.Vtxo{
							Outpoint:  types.Outpoint{Txid: l.Txid, VOut: l.Vout},
							Script:    l.Script,
							Amount:    uint64(l.Value),
							ExpiresAt: exp,
							Swept:     swept,
							Spent:     spent,
						})
					}
				}
				setCoins(mode != "swept", mode == "swept", false)

				opener := f.buyer
				if openerRole == "seller" {
					opener = f.seller
				}
				// Off-chain release/cancel and refresh-less dispute are rejected on expired/swept locks.
				f.seller.call(t, "command", tradeSigned(f.seller, f.trade, "cancel", market.TradePayload{PreviousState: "payment_sent", Payout: &f.refund}), 409, nil)
				opener.call(t, "command", tradeSigned(opener, f.trade, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: "payment_sent", Locks: originalLocks}), 409, nil)

				setCoins(false, false, false)
				opener.call(t, "command", tradeSigned(opener, f.trade, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: "payment_sent", Locks: originalLocks}), 409, nil)
				// Tampered refresh is rejected.
				badRefresh := fixture.Refresh
				badRefresh.Message = "{}"
				opener.call(t, "command", tradeSigned(opener, f.trade, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: "payment_sent", Locks: originalLocks, Refresh: &badRefresh}), 409, nil)

				// Spent escrow lock is rejected even with a valid refresh.
				setCoins(mode != "swept", mode == "swept", true)
				opener.call(t, "command", tradeSigned(opener, f.trade, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: "payment_sent", Locks: originalLocks, Refresh: &fixture.Refresh}), 409, nil)

				// Unspent expired/swept locks with a valid pre-signed refresh open the dispute.
				setCoins(mode != "swept", mode == "swept", false)
				var receipt wire.Receipt
				opening := tradeSigned(opener, f.trade, "dispute", market.TradePayload{Generation: d.Generation, PreviousState: "payment_sent", Locks: originalLocks, Refresh: &fixture.Refresh})
				opener.call(t, "command", opening, 200, &receipt)
				current := receipt.Trade
				if current.State != "disputed" {
					t.Fatalf("state = %s, want disputed", current.State)
				}
				d, _ = market.ReadDetails(current)
				evidence := tradeSigned(opener, current, "evidence", market.TradePayload{Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, ChatDisclosure: "none", ChatIDs: []string{}, Ciphers: []string{strings.Repeat("a", 100)}})
				opener.call(t, "command", evidence, 200, &receipt)
				current = receipt.Trade

				peer := f.buyer
				if peer == opener {
					peer = f.seller
				}
				f.reader.filterPoints = true
				if sponsored {
					testSponsoredRenewal(t, f, current, fixture.Sponsored, mode == "sponsored-lost-registration")
					return
				}
				refresher := &mockDisputeRefresher{
					delayIndex: true, registrationLost: mode == "lost-registration", stopAfterNonces: mode == "lost-nonces",
					commitmentTxid: strings.Repeat("c1", 32),
					leafTxid:       strings.Repeat("e2", 32),
					reader:         f.reader,
					locks:          originalLocks,
					check: func(cosigner *btcec.PrivateKey, proof, message string, forfeits []string, coins []types.Vtxo) {
						if hex.EncodeToString(cosigner.PubKey().SerializeCompressed()) != "02"+f.authority.PublicKey {
							t.Fatal("cosigner pubkey differs from arbiter")
						}
						if err := market.ValidateDisputeRefresh(current, d, originalLocks, opener.actor, market.DisputeRefresh{Proof: proof, Message: message, Forfeits: forfeits, Queue: fixture.Refresh.Queue}, d.Arbiter); err != nil {
							t.Fatalf("co-signed dispute refresh invalid: %v", err)
						}
						// A second review during the first ceremony can only observe the claim.
						pendingReview := arbiterSigned(t, f.authority, current, "review", map[string]any{"at": time.Now().Unix()})
						var during struct{ RenewalStatus string }
						peer.call(t, "arbiter", pendingReview, 200, &during)
						if during.RenewalStatus == "" {
							t.Fatal("second review missed active renewal")
						}
						peer.call(t, "command", tradeSigned(peer, current, "evidence", market.TradePayload{Generation: d.Generation, Dispute: d.Dispute.Command.CommandId, ChatDisclosure: "none", ChatIDs: []string{}, Ciphers: []string{strings.Repeat("b", 100)}}), 200, nil)
						for _, coin := range coins {
							if !coin.IsRecoverable() {
								t.Fatal("expired or swept lock incorrectly requires a forfeit")
							}
						}
					},
				}
				f.buyer.api.Offchain = refresher

				// When locks still have >= 48h left, review does not trigger a batch refresh.
				setCoins(false, false, false)
				var reviewOut struct {
					Trade         wire.Trade `json:"trade"`
					RenewalStatus string
				}
				opener.call(t, "arbiter", arbiterSigned(t, f.authority, current, "review", map[string]any{"at": time.Now().Unix()}), 200, &reviewOut)
				if refresher.calls != 0 {
					t.Fatalf("refresh calls = %d on healthy locks, want 0", refresher.calls)
				}

				// A disconnected Ark transport keeps the case readable.
				setCoins(mode != "swept", mode == "swept", false)
				fresh := &API{Store: f.db, Ark: &ark.Observer{Indexer: f.reader}, TradeAuthority: f.authority}
				review := arbiterSigned(t, f.authority, current, "review", map[string]any{"at": time.Now().Unix()})
				var pending struct {
					RenewalStatus string
					Trade         wire.Trade
				}
				result, failure := fresh.arbiterCall(context.Background(), review)
				if failure != nil || json.Unmarshal(result.Body, &pending) != nil || pending.RenewalStatus == "" || pending.Trade.Id != current.Id {
					t.Fatal("unavailable renewal hid the case or allowed a ruling")
				}
				// Hold the Ark reply until the first review returns and shutdown starts.
				if mode == "expired" && openerRole == "seller" {
					refresher.pause = make(chan struct{})
					_, err := f.db.Pool.Exec(t.Context(), `
						CREATE SEQUENCE arket_v1.registration_save_attempts;
						CREATE FUNCTION arket_v1.fail_first_registration_save() RETURNS trigger LANGUAGE plpgsql AS $$
						BEGIN
							IF convert_from(OLD.result,'UTF8')::jsonb->>'IntentID' = ''
								AND convert_from(NEW.result,'UTF8')::jsonb->>'IntentID' = 'opaque-provider-id'
								AND nextval('arket_v1.registration_save_attempts') = 1 THEN
								RAISE EXCEPTION 'fixture registration write failed';
							END IF;
							RETURN NEW;
						END $$;
						CREATE TRIGGER fail_first_registration_save BEFORE UPDATE ON arket_v1.commands
						FOR EACH ROW EXECUTE FUNCTION arket_v1.fail_first_registration_save();`)
					if err != nil {
						t.Fatal(err)
					}
				}

				opener.call(t, "arbiter", arbiterSigned(t, f.authority, current, "review", map[string]any{"at": time.Now().Unix()}), 200, &reviewOut)
				if refresher.pause != nil {
					if reviewOut.RenewalStatus == "" {
						t.Fatal("slow batch blocked evidence review")
					}
					f.buyer.api.StopDisputeRenewals()
					close(refresher.pause)
					if f.buyer.api.beginDisputeRenewal(current.Id) {
						f.buyer.api.endDisputeRenewal(current.Id)
						t.Error("shutdown admitted a new renewal")
					}
					drained := make(chan struct{})
					go func() {
						f.buyer.api.WaitDisputeRenewals()
						close(drained)
					}()
					select {
					case <-drained:
					case <-time.After(5 * time.Second):
						t.Fatal("active renewal did not drain")
					}
					attempt, err := f.db.DisputeRefreshAttempt(t.Context(), current, d)
					if err != nil || attempt == nil || attempt.IntentID != "opaque-provider-id" || attempt.Commitment != refresher.commitmentTxid {
						t.Fatalf("drained renewal missed its SQL checkpoints: %v", err)
					}
					var writes int
					if err := f.db.Pool.QueryRow(t.Context(), `SELECT last_value FROM arket_v1.registration_save_attempts`).Scan(&writes); err != nil || writes != 2 {
						t.Fatalf("registration receipt writes = %d, want 2: %v", writes, err)
					}
				}
				f.buyer.api.WaitDisputeRenewals()
				if refresher.calls != 1 {
					t.Fatalf("refresh calls = %d, want 1", refresher.calls)
				}
				// No output was visible when the finalization reply went missing.
				later, err := f.db.PublicTrade(context.Background(), current.Id)
				if err != nil {
					t.Fatal(err)
				}
				old, _ := market.ReadDetails(later)
				if old.RefreshProof != nil || !slices.Equal(old.Locks, originalLocks) {
					t.Fatal("renewal advanced without observation")
				}
				// Fresh application owner has only its SQL receipt and public indexer.
				result, failure = fresh.arbiterCall(context.Background(), arbiterSigned(t, f.authority, later, "review", map[string]any{"at": time.Now().Unix()}))
				pending.RenewalStatus = ""
				if failure != nil || json.Unmarshal(result.Body, &pending) != nil || pending.RenewalStatus == "" {
					t.Fatal("missing renewal evidence did not stay pending")
				}
				if refresher.registrationLost {
					attempt, err := fresh.Store.DisputeRefreshAttempt(context.Background(), later, old)
					if err != nil || attempt == nil {
						t.Fatalf("missing saved renewal attempt: %v", err)
					}
					proof, err := market.ParsePSBT(attempt.Signed.Proof)
					if err != nil || !strings.Contains(pending.RenewalStatus, proof.UnsignedTx.TxHash().String()) {
						t.Fatalf("missing exact intent proof reference: %v", err)
					}
					opener.call(t, "arbiter", arbiterSigned(t, f.authority, later, "review", map[string]any{"at": time.Now().Unix()}), 200, nil)
					if refresher.calls != 1 || refresher.queueReads != 0 {
						t.Fatal("lost registration was repeated before the signing session ended")
					}
				}
				wantCalls := 1
				if refresher.registrationLost || refresher.stopAfterNonces {
					saved := expireRenewalSession(t, f.db, later, old, refresher)
					fresh.Offchain = refresher
					refresher.conflict = true
					if _, status, err := fresh.reviewEscrowFunding(t.Context(), later, old); err != nil || status == "" || refresher.calls != 1 || refresher.queueCancels != 0 {
						t.Fatal("conflicting queue entry was disturbed")
					}
					wantCancels := 0
					if refresher.registrationLost {
						wantCancels++
					}
					refresher.registrationLost, refresher.stopAfterNonces, refresher.conflict = false, false, false
					if _, status, err := fresh.reviewEscrowFunding(t.Context(), later, old); err != nil || status == "" {
						t.Fatalf("new session failed: %v", err)
					}
					fresh.WaitDisputeRenewals()
					wantCalls++
					if refresher.calls != wantCalls || refresher.queueCancels != wantCancels || refresher.queueReads < 3 {
						t.Fatalf("recovery calls=%d deletes=%d reads=%d", refresher.calls, refresher.queueCancels, refresher.queueReads)
					}
					if saved.Commitment != "" {
						if err := f.db.ReleaseRefreshSignatures(t.Context(), later, old, saved); err == nil {
							t.Fatal("a retired nonce session sent signatures")
						}
					} else if _, err := f.db.SaveDisputeRefreshRegistration(t.Context(), later, old, saved, "late"); err == nil {
						t.Fatal("a stale receipt overwrote the recovery session")
					}
					later, err = f.db.PublicTrade(t.Context(), current.Id)
					if err != nil {
						t.Fatal(err)
					}
					old, err = market.ReadDetails(later)
					if err != nil {
						t.Fatal(err)
					}
				}
				released := expireRenewalSession(t, f.db, later, old, refresher)
				beforeReads := refresher.queueReads
				if !released.SignaturesReleased || released.CanRecover(time.Now().Unix()) {
					t.Fatal("released shares became recoverable")
				}
				fresh.Offchain = refresher
				if _, _, err := fresh.reviewEscrowFunding(t.Context(), later, old); err != nil || refresher.queueReads != beforeReads || refresher.calls != wantCalls {
					t.Fatal("in-flight batch was replaced")
				}
				if len(old.Evidence) != 2 {
					t.Fatal("concurrent evidence missing")
				}
				f.reader.mu.Lock()
				f.reader.coins = refresher.published
				f.reader.mu.Unlock()
				result, failure = fresh.arbiterCall(context.Background(), arbiterSigned(t, f.authority, later, "review", map[string]any{"at": time.Now().Unix()}))
				if failure != nil || json.Unmarshal(result.Body, &reviewOut) != nil {
					t.Fatal("fresh owner failed to reconcile finalized renewal")
				}
				opener.call(t, "arbiter", arbiterSigned(t, f.authority, current, "review", map[string]any{"at": time.Now().Unix()}), 200, &reviewOut)
				if refresher.calls != wantCalls {
					t.Fatal("review repeated escrow registration")
				}
				refreshedTrade := reviewOut.Trade
				refreshedDetails, err := market.ReadDetails(refreshedTrade)
				if err != nil || refreshedDetails.RefreshProof == nil || len(refreshedDetails.Evidence) != 2 {
					t.Fatal("missing refreshProof after arbiter review")
				}
				if err := market.VerifyDisputeRefreshProof(refreshedTrade, refreshedDetails, originalLocks, &fixture.Refresh); err != nil {
					t.Fatalf("refresh proof verification failed: %v", err)
				}
				for i, l := range refreshedDetails.Locks {
					if l.Txid != refresher.leafTxid || l.Vout != uint32(i) || l.Value != originalLocks[i].Value || l.Script != originalLocks[i].Script {
						t.Fatalf("refreshed lock %d = %+v", i, l)
					}
				}

				if openerRole == "buyer" && mode == "swept" {
					f.reader.mu.Lock()
					f.reader.coins = slices.DeleteFunc(f.reader.coins, func(coin types.Vtxo) bool { return coin.Spent })
					for i := range f.reader.coins {
						f.reader.coins[i].ExpiresAt = time.Now().Add(30 * 24 * time.Hour)
					}
					f.reader.mu.Unlock()
					a := market.TradePayload{Generation: refreshedDetails.Generation, Dispute: refreshedDetails.Dispute.Command.CommandId, Locks: refreshedDetails.Locks, Refresh: &fixture.Again}
					invalid := a
					invalid.Refresh = &fixture.Refresh
					opener.call(t, "command", tradeSigned(opener, refreshedTrade, "renew_escrow", invalid), 409, nil)
					renew := tradeSigned(opener, refreshedTrade, "renew_escrow", a)
					opener.call(t, "command", renew, 200, &receipt)
					second := &mockDisputeRefresher{reader: f.reader, locks: slices.Clone(refreshedDetails.Locks), commitmentTxid: strings.Repeat("12", 32), leafTxid: strings.Repeat("ef", 32)}
					// The first API owner was intentionally stopped earlier. A fresh
					// owner uses the retained receipts, including the second approval.
					fresh.Offchain = second
					approvedDetails, err := market.ReadDetails(receipt.Trade)
					if err != nil {
						t.Fatal(err)
					}
					if _, status, err := fresh.reviewEscrowFunding(t.Context(), receipt.Trade, approvedDetails); err != nil || status != "" || second.calls != 0 {
						t.Fatalf("advance approval executed early: %q %v", status, err)
					}
					f.reader.mu.Lock()
					f.reader.coins[0].ExpiresAt = time.Now().Add(time.Hour)
					f.reader.mu.Unlock()
					result, failure := fresh.arbiterCall(t.Context(), arbiterSigned(t, f.authority, receipt.Trade, "review", map[string]any{"at": time.Now().Unix()}))
					if failure != nil {
						t.Fatalf("start second refresh: %+v", failure)
					}
					fresh.WaitDisputeRenewals()
					if mode == "accepted-resume-registration" {
						fresh.StopDisputeRenewals()
						fresh = &API{Store: f.db, Hub: &Hub{}, TradeAuthority: f.authority, Ark: f.buyer.api.Ark, Offchain: second}
					}
					result, failure = fresh.arbiterCall(t.Context(), arbiterSigned(t, f.authority, receipt.Trade, "review", map[string]any{"at": time.Now().Unix()}))
					reviewOut.RenewalStatus = "" // Omitted once the batch is observed.
					if failure != nil || json.Unmarshal(result.Body, &reviewOut) != nil || reviewOut.RenewalStatus != "" || second.calls != 1 {
						t.Fatalf("second refresh failed: %+v %q registrations %d", failure, reviewOut.RenewalStatus, second.calls)
					}
					refreshedTrade = reviewOut.Trade
					refreshedDetails, err = market.ReadDetails(refreshedTrade)
					if err != nil || refreshedDetails.Locks[0].Txid != second.leafTxid || len(refreshedDetails.Evidence) != 2 {
						t.Fatalf("second refresh lost its observed outputs or evidence: %v", err)
					}
					opener.call(t, "command", renew, 200, nil)
					fresh.arbiterCall(t.Context(), arbiterSigned(t, f.authority, refreshedTrade, "review", map[string]any{"at": time.Now().Unix()}))
					if second.calls != 1 {
						t.Fatal("second renewal was dispatched twice")
					}
				}

				// Build and sign a ruling against the refreshed locks, then verify TS + Go acceptance.
				proposal := refreshedTrade
				refreshedDetails.Outcome = "dispute"
				refreshedDetails.Executor = openerRole
				rows := market.Allocation{}
				for _, source := range []string{"principal", "maker_bond", "taker_bond"} {
					shares := market.Shares{}
					if openerRole == "buyer" {
						shares.BuyerBps = 10000
					} else {
						shares.SellerBps = 10000
					}
					rows = append(rows, market.AllocationRow{Role: source, Shares: shares})
				}
				refreshedDetails.Allocation = &rows
				refreshedDetails.Approvers = "either"
				buildBundles := func(proposal wire.Trade, details market.TradeDetails) map[string]market.Submission {
					market.PutDetails(&proposal, details)
					encoded, _ := json.Marshal(proposal)
					bundleCmd := walletfixture.Command(t.Context(), `import {CSVMultisigTapscript} from '@arkade-os/sdk';import {payoutTemplate} from './web/src/trade/model.ts';import {psbtString} from './web/src/wallet/psbt.ts';import {verifyDispute} from './web/src/trade/model.ts';const t=JSON.parse(process.argv[1]);verifyDispute(t);const w={serverUnrollScript:CSVMultisigTapscript.decode(Uint8Array.from(Buffer.from(process.argv[2],'hex')))},bundles={};for(const executor of ['buyer','seller']){const d=JSON.parse(t.details);d.executor=executor;t.details=JSON.stringify(d);const x=payoutTemplate(w,t);bundles[executor]={signedArkTx:psbtString(x.arkTx),checkpointTxs:x.checkpoints.map(psbtString),pendingProof:psbtString(x.proof)}}process.stdout.write(JSON.stringify(bundles));`, string(encoded), f.authority.CheckpointScript)
					bundleRaw, e := bundleCmd.Output()
					if e != nil {
						t.Fatalf("TS verifyDispute + payoutTemplate on refreshed locks failed: %v", e)
					}
					var bundles map[string]market.Submission
					if json.Unmarshal(bundleRaw, &bundles) != nil {
						t.Fatal("bundle decode")
					}
					sign := func(s string) string {
						out, err := f.authority.Identity.SignTransaction(context.Background(), s, nil)
						if err != nil {
							t.Fatal(err)
						}
						return out
					}
					for role, payout := range bundles {
						payout.SignedArkTx = sign(payout.SignedArkTx)
						payout.PendingProof = sign(payout.PendingProof)
						for i, cp := range payout.CheckpointTxs {
							payout.CheckpointTxs[i] = sign(cp)
						}
						bundles[role] = payout
					}
					return bundles
				}
				bundles := buildBundles(proposal, refreshedDetails)
				rulingPayload := market.TradePayload{Generation: refreshedDetails.Generation, Dispute: refreshedDetails.Dispute.Command.CommandId, Approvers: "either", Bundles: bundles, Allocation: refreshedDetails.Allocation, FeeSats: "0", PenaltySats: "0", Reviewed: true, EvidenceIDs: market.EvidenceIDs(refreshedDetails)}
				ruling := arbiterSigned(t, f.authority, refreshedTrade, "ruling", rulingPayload)
				f.reader.mu.Lock()
				last := len(f.reader.coins) - 1
				f.reader.coins[last].ExpiresAt = time.Now().Add(time.Hour)
				f.reader.mu.Unlock()
				opener.call(t, "arbiter", ruling, 409, nil)
				f.reader.mu.Lock()
				f.reader.coins[last].ExpiresAt = time.Now().Add(7 * 24 * time.Hour)
				f.reader.mu.Unlock()
				opener.call(t, "arbiter", ruling, 200, &receipt)
				ruled := receipt.Trade
				ruledDetails, _ := market.ReadDetails(ruled)
				if mode == "accepted" {
					stale := ruledDetails.Ruling.Command
					stale.ExpectedRevision = ruled.Revision
					stale.Action, stale.CommandId = "open_bitcoin", "open-bitcoin:"+market.RulingDigest(*ruledDetails.Ruling)
					advance := market.TradePayload{Generation: ruledDetails.Generation, Dispute: ruledDetails.Dispute.Command.CommandId, Locks: ruledDetails.Locks, Refresh: &fixture.Again}
					opener.call(t, "command", tradeSigned(opener, ruled, "renew_escrow", advance), 200, &receipt)
					ruled = receipt.Trade

					// A free approval raced the admin read. Its stale revision must
					// not consume the invitation ID used by the refreshed request.
					out, err := f.db.ApplyTrade(t.Context(), stale, ruled, nil, time.Time{}, nil)
					if err != nil || out.Status != 409 || !strings.Contains(string(out.Body), "revision_changed") {
						t.Fatalf("stale invitation: %d %s %v", out.Status, out.Body, err)
					}
					ruled = openRulingExit(t, f.buyer.api, ruled)
				}
				approval := market.TradePayload{Generation: ruledDetails.Generation, Ruling: ruledDetails.Ruling.Command.CommandId, RulingDigest: market.RulingDigest(*ruledDetails.Ruling), Executor: openerRole}
				signedApproval := tradeSigned(opener, ruled, "accept_ruling", approval)
				f.reader.mu.Lock()
				f.reader.coins[last].ExpiresAt = time.Now().Add(-time.Hour)
				f.reader.mu.Unlock()
				opener.call(t, "command", signedApproval, 409, nil)
				if openerRole == "seller" && (mode == "swept" || accepted) {
					var retiredOperation, retiredPoint string
					if accepted {
						f.reader.mu.Lock()
						f.reader.coins[last].ExpiresAt = time.Now().Add(7 * 24 * time.Hour)
						f.reader.mu.Unlock()
						opener.call(t, "command", signedApproval, 200, &receipt)
						ruled = receipt.Trade
						ruledDetails, _ = market.ReadDetails(ruled)
						if mode == "accepted" && ruledDetails.Renewal != nil {
							t.Fatal("unused renewal survived settlement selection")
						}
						payout, err := market.ParsePSBT(ruledDetails.Released.SignedArkTx)
						if err != nil {
							t.Fatal(err)
						}
						checkpoint, err := market.ParsePSBT(ruledDetails.Released.CheckpointTxs[0])
						if err != nil {
							t.Fatal(err)
						}
						retiredOperation, retiredPoint = payout.UnsignedTx.TxID(), checkpoint.UnsignedTx.TxIn[0].PreviousOutPoint.String()
						f.reader.mu.Lock()
						f.reader.coins[last].ExpiresAt = time.Now().Add(-time.Hour)
						f.reader.mu.Unlock()
					}
					renew := market.TradePayload{Generation: ruledDetails.Generation, Dispute: ruledDetails.Dispute.Command.CommandId,
						Locks: ruledDetails.Locks, Refresh: &fixture.Again}
					signedRenew := tradeSigned(opener, ruled, "renew_escrow", renew)
					if mode == "accepted-dispatched" {
						writer := market.TradeWriterKey(opener.actor, ruled.Id, ruledDetails.Generation)
						if _, err := f.db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.wallet_writers(key,device,fence,expires_at)
							VALUES($1,$2,1,clock_timestamp())`, writer, opener.actor); err != nil {
							t.Fatal(err)
						}
						if _, err := f.db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.writer_operations(key,operation_id,phase,digest,effect_started,account_key,input_points)
							VALUES($1,$2,'submit',$2,true,$3,ARRAY[$4::text])`, writer, retiredOperation, opener.actor, retiredPoint); err != nil {
							t.Fatal(err)
						}
						refused := opener.call(t, "command", signedRenew, 409, nil)
						if !strings.Contains(string(refused), "writer_uncertain") {
							t.Fatalf("renewal replaced a disclosed payout: %s", refused)
						}
						return
					}
					if accepted {
						peer.call(t, "command", tradeSigned(peer, ruled, "renew_escrow", renew), 409, nil)
						tx, err := f.db.Pool.Begin(t.Context())
						if err != nil {
							t.Fatal(err)
						}
						defer tx.Rollback(t.Context())
						if _, err = tx.Exec(t.Context(), `SELECT pg_advisory_xact_lock(hashtextextended($1,2))`, retiredPoint); err != nil {
							t.Fatal(err)
						}
						refused := opener.call(t, "command", signedRenew, 409, nil)
						if !strings.Contains(string(refused), "writer_uncertain") {
							t.Fatalf("renewal did not respect in-flight dispatch: %s", refused)
						}
						if err = tx.Rollback(t.Context()); err != nil {
							t.Fatal(err)
						}
					}
					opener.call(t, "command", signedRenew, 200, &receipt)
					if accepted {
						// A delayed writer must be rejected before it can arm the old payout.
						command := wire.WriterCommand{Key: opener.actor, Digest: randomToken(), OperationId: retiredOperation, Action: "dispatch", Phase: "submit", Scope: &struct {
							Actor      string `json:"actor"`
							Generation string `json:"generation"`
							TradeId    string `json:"trade_id"`
						}{Actor: opener.actor, Generation: ruledDetails.Generation, TradeId: ruled.Id}}
						out, err := f.db.ExecuteWriter(t.Context(), command, fixtureDispatch(command), func(context.Context) error {
							t.Fatal("retired payout reached provider preflight")
							return nil
						}, func(context.Context) ([]byte, error) {
							t.Fatal("retired payout reached provider transport")
							return nil, nil
						}, retiredPoint)
						if err != nil || out.Status != 409 || !strings.Contains(string(out.Body), "ruling_renewed") {
							t.Fatalf("retired payout dispatch: %d %s %v", out.Status, out.Body, err)
						}
						command.OperationId = strings.Repeat("88", 32)
						out, err = f.db.ExecuteWriter(t.Context(), command, fixtureDispatch(command), func(context.Context) error {
							t.Fatal("another payout reached preflight on escrow reserved for renewal")
							return nil
						}, nil, retiredPoint)
						if err != nil || out.Status != 409 || !strings.Contains(string(out.Body), "ruling_renewed") {
							t.Fatalf("competing payout dispatch: %d %s %v", out.Status, out.Body, err)
						}
					}
					if mode == "accepted-revised-expiry" {
						// The provider revises the expiry estimate after the old payout was retired.
						f.reader.mu.Lock()
						f.reader.coins[last].ExpiresAt = time.Now().Add(7 * 24 * time.Hour)
						f.reader.mu.Unlock()
					}
					second := &mockDisputeRefresher{registrationLost: mode == "accepted-lost-registration", stopAfterRegistration: mode == "accepted-resume-registration", reader: f.reader, locks: slices.Clone(ruledDetails.Locks), commitmentTxid: strings.Repeat("34", 32), leafTxid: strings.Repeat("af", 32)}
					fresh.Offchain = second
					result, failure := fresh.arbiterCall(t.Context(), arbiterSigned(t, f.authority, receipt.Trade, "review", map[string]any{"at": time.Now().Unix()}))
					if failure != nil {
						t.Fatalf("start expired ruling refresh: %+v", failure)
					}
					fresh.WaitDisputeRenewals()
					if mode == "accepted-resume-registration" {
						fresh.StopDisputeRenewals()
						fresh = &API{Store: f.db, Hub: &Hub{}, TradeAuthority: f.authority, Ark: f.buyer.api.Ark, Offchain: second}
					}
					result, failure = fresh.arbiterCall(t.Context(), arbiterSigned(t, f.authority, receipt.Trade, "review", map[string]any{"at": time.Now().Unix()}))
					if mode == "accepted-lost-registration" {
						if failure != nil || json.Unmarshal(result.Body, &reviewOut) != nil || reviewOut.RenewalStatus == "" || second.calls != 1 || reviewOut.Trade.State != "adjudicating" {
							t.Fatalf("accepted renewal lost its pending registration: %+v, calls %d", failure, second.calls)
						}
						return
					}
					fresh.WaitDisputeRenewals()
					if mode == "accepted-resume-registration" && second.resumes != 1 {
						t.Fatalf("saved registration was resumed %d times", second.resumes)
					}
					reviewOut.RenewalStatus = ""
					if failure != nil || json.Unmarshal(result.Body, &reviewOut) != nil || reviewOut.RenewalStatus != "" || second.calls != 1 {
						t.Fatalf("expired ruling refresh failed: %+v %q registrations %d", failure, reviewOut.RenewalStatus, second.calls)
					}
					renewed, err := market.ReadDetails(reviewOut.Trade)
					if err != nil || renewed.Ruling != nil || renewed.PriorRuling == nil ||
						market.RulingDigest(*renewed.PriorRuling) != market.RulingDigest(*ruledDetails.Ruling) ||
						renewed.Allocation == nil || !slices.Equal(*renewed.Allocation, rows) || renewed.Locks[0].Txid != second.leafTxid {
						t.Fatal("refresh failed to retain the award while retiring its old transaction")
					}
					signatures := market.InspectTrade(reviewOut.Trade).Signatures
					for _, signed := range []*wire.SignedTradeCommand{renewed.Renewal, renewed.PriorRuling} {
						if signed == nil || !slices.ContainsFunc(signatures, func(record wire.AdminSignature) bool {
							return record.CommandId == signed.Command.CommandId && record.Verified
						}) {
							t.Fatal("inspector omitted a verified renewal or prior ruling")
						}
					}
					opener.call(t, "command", tradeSigned(opener, reviewOut.Trade, "accept_ruling", approval), 409, nil)
					if accepted {
						executor, err := market.PriorRulingExecutor(reviewOut.Trade, renewed)
						if err != nil || executor != openerRole || renewed.Released != nil || renewed.Executor != "" || reviewOut.Trade.State != "disputed" {
							t.Fatalf("renewed payout lost executor or retained executable old bundle: %s %v", executor, err)
						}
						rulingPayload.Bundles = buildBundles(reviewOut.Trade, renewed)
						opener.call(t, "arbiter", arbiterSigned(t, f.authority, reviewOut.Trade, "ruling", rulingPayload), 200, &receipt)
						replacement := receipt.Trade
						latest, _ := market.ReadDetails(replacement)
						if _, current := market.CurrentEscrowRenewal(latest); current || latest.Renewal == nil || needsDisputeFundingReview(replacement, latest) {
							t.Fatal("expected historical approval for the replaced locks")
						}
						if mode == "accepted" {
							checkExitRenewalReceipt(t, f.db, replacement, latest)
						}
						replacement = openRulingExit(t, f.buyer.api, replacement)
						approval.Ruling, approval.RulingDigest = latest.Ruling.Command.CommandId, market.RulingDigest(*latest.Ruling)
						wrong := approval
						wrong.Executor = "buyer"
						peer.call(t, "command", tradeSigned(peer, replacement, "accept_ruling", wrong), 409, nil)
						approval.BitcoinSelection = mode == "accepted-revised-expiry"
						opener.call(t, "command", tradeSigned(opener, replacement, "accept_ruling", approval), 200, &receipt)
						latest, _ = market.ReadDetails(receipt.Trade)
						if approval.BitcoinSelection {
							if !market.RulingUsesBitcoin(receipt.Trade, latest) || latest.Released != nil || latest.Bitcoin != nil {
								t.Fatal("trader selection did not bind the unilateral exit to the new ruling")
							}
							return
						}
						payout, err := market.ParsePSBT(latest.Released.SignedArkTx)
						if err != nil || payout.UnsignedTx.TxID() == retiredOperation || !market.RulingConsent(receipt.Trade, latest, openerRole) {
							t.Fatal("fresh consent did not bind the replacement payout")
						}
						for _, raw := range latest.Released.CheckpointTxs {
							checkpoint, err := market.ParsePSBT(raw)
							if err != nil || checkpoint.UnsignedTx.TxIn[0].PreviousOutPoint.Hash.String() != second.leafTxid {
								t.Fatal("replacement payout uses an old escrow input")
							}
						}
					}
					return
				}
				f.reader.mu.Lock()
				f.reader.coins[last].ExpiresAt = time.Now().Add(7 * 24 * time.Hour)
				f.reader.mu.Unlock()
				opener.call(t, "command", signedApproval, 200, &receipt)
				if receipt.Trade.State != "adjudicating" {
					t.Fatalf("state after accept_ruling = %s, want adjudicating", receipt.Trade.State)
				}
			})
		}
	}
}

func TestSweptMakerBondReturnsOnlyToOriginalWallet(t *testing.T) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(t.Context(), `import {withdrawalCryptoFixture} from './web/test/trade-fixture.ts';import {signDisputeRefresh} from './web/src/wallet/trade.ts';const f=await withdrawalCryptoFixture('buyer',process.argv[1]);try{const refresh=await signDisputeRefresh(f.maker,f.member,f.trade);process.stdout.write(JSON.stringify({trade:f.trade,refresh,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, authority.PublicKey)
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("SDK maker proof: %v, %s", err, raw)
	}
	var fixture struct {
		Trade      wire.Trade
		Refresh    market.DisputeRefresh
		Checkpoint string
	}
	if json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("invalid fixture")
	}
	d, err := market.ReadDetails(fixture.Trade)
	if err != nil {
		t.Fatal(err)
	}
	authority.CheckpointScript = fixture.Checkpoint
	lock := d.Locks[0]
	reader := &tradeIndexer{filterPoints: true, coins: []types.Vtxo{{
		Outpoint: types.Outpoint{Txid: lock.Txid, VOut: lock.Vout}, Amount: uint64(lock.Value),
		Script: lock.Script, ExpiresAt: time.Now().Add(7 * 24 * time.Hour),
	}}}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, TradeAuthority: authority,
		Ark: &ark.Observer{Indexer: reader}, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
	server := httptest.NewServer(api.testHandler(nil))
	defer server.Close()
	maker, other := newBrowser(t, server), newBrowser(t, server)
	d.Maker.Actor = maker.actor
	var receipt wire.Receipt
	maker.call(t, "command", tradeSigned(maker, wire.Trade{Id: fixture.Trade.Id, Revision: "0"}, "draft", market.TradePayload{
		Minimum: "100000", Principal: "100000", Fiat: "10000", MakerRole: "buyer", Generation: d.Generation, LatestMatchAt: d.LatestMatchAt, Person: &d.Maker,
	}), 200, &receipt)
	listed := publishFixtureOffer(t, maker, receipt.Trade, lock).Trade
	p := market.TradePayload{Generation: d.Generation, Locks: []market.Lock{lock}, Refresh: &fixture.Refresh}
	maker.call(t, "command", tradeSigned(maker, listed, "withdraw", p), 409, nil)
	listed = checkExpiredReturnRecovery(t, api, listed, reader)
	other.call(t, "command", tradeSigned(other, listed, "withdraw", p), 403, nil)
	accepted := tradeSigned(maker, listed, "withdraw", p)
	maker.call(t, "command", accepted, 200, &receipt)
	if receipt.Trade.State != "withdrawing" {
		t.Fatal(receipt.Trade.State)
	}
	destination, err := market.AddressScript(d.Maker.Address, d.Operator)
	if err != nil {
		t.Fatal(err)
	}
	output := lock
	output.Script = hex.EncodeToString(destination)
	refresher := &mockDisputeRefresher{reader: reader, locks: []market.Lock{output}, registrationLost: true,
		commitmentTxid: strings.Repeat("cd", 32), leafTxid: strings.Repeat("ef", 32)}
	api.Offchain = refresher
	// A trader can close the app just after approval. A lost registration
	// reply must never turn the next monitor pass into another registration.
	ctx := t.Context()
	var after string
	for range 2 {
		after = api.advanceDueEscrows(ctx, after)
		api.WaitDisputeRenewals()
	}
	approved, err := market.ReadDetails(receipt.Trade)
	if err != nil {
		t.Fatal(err)
	}
	attempt, err := db.DisputeRefreshAttempt(ctx, receipt.Trade, approved)
	if err != nil || attempt == nil || attempt.IntentID != "" || refresher.calls != 1 || refresher.resumes != 0 {
		t.Fatalf("uncertain withdrawal was not retained, registrations %d, resumes %d, error %v", refresher.calls, refresher.resumes, err)
	}
	// Only the original late receipt lets the monitor proceed.
	if _, err := db.SaveDisputeRefreshRegistration(ctx, receipt.Trade, approved, *attempt, "opaque-provider-id"); err != nil {
		t.Fatal(err)
	}
	api.advanceDueEscrows(ctx, after)
	api.WaitDisputeRenewals()
	current, err := db.PublicTrade(ctx, listed.Id)
	if err != nil || current.State != "withdrawn" || refresher.calls != 1 || refresher.resumes != 1 {
		t.Fatalf("offline withdrawal state %s, registrations %d, resumes %d, error %v", current.State, refresher.calls, refresher.resumes, err)
	}
	request := map[string]any{"id": listed.Id, "withdrawal_progress": true, "summary": true}
	var closed wire.Trade
	maker.call(t, "trade", request, 200, &closed)
	if closed.State != "withdrawn" || refresher.calls != 1 {
		t.Fatalf("withdrawal state %s, registrations %d", closed.State, refresher.calls)
	}
	if closed.Details != nil || closed.RecipientRecovery == nil || closed.RecipientRecovery.Generation != d.Generation {
		t.Fatal("withdrawal progress did not return the updated summary")
	}
	maker.call(t, "command", accepted, 200, &receipt)
	maker.call(t, "trade", request, 200, &closed)
	if closed.State != "withdrawn" || refresher.calls != 1 {
		t.Fatal("reopened withdrawal registered a second batch")
	}
}
