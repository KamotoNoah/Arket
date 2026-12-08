package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"context"
	"encoding/json"
	"errors"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"net/http/httptest"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

func listedOffer(t *testing.T, role string, direct ...*wire.DirectFundingTerms) (*API, *browser, *browser, wire.Trade, market.Submission, *tradeIndexer) {
	t.Helper()
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", `import {withdrawalCryptoFixture} from './web/test/trade-fixture.ts';const f=await withdrawalCryptoFixture(process.argv[1],process.argv[2]);try{console.log(JSON.stringify({trade:f.trade,payout:f.unsigned,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, role, authority.PublicKey)
	command.Dir = "../../.."
	raw, err := command.Output()
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Trade      wire.Trade
		Payout     market.Submission
		Checkpoint string
	}
	if err = json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	d, _ := market.ReadDetails(fixture.Trade)
	authority.CheckpointScript = fixture.Checkpoint
	reader := &tradeIndexer{}
	api := &API{Store: db, Hub: &Hub{}, Origin: "http://arket.test", Fixture: true, TradeAuthority: authority, Ark: &ark.Observer{Indexer: reader}, WalletNetwork: &WalletNetwork{Signer: "02" + d.Operator}}
	server := httptest.NewServer(api.testHandler(nil))
	t.Cleanup(server.Close)
	maker, taker := newBrowser(t, server), newBrowser(t, server)
	d.Maker.Actor = maker.actor
	var receipt wire.Receipt
	payload := market.TradePayload{Minimum: "100000", Principal: "100000", Fiat: "10000", MakerRole: role, Generation: d.Generation, LatestMatchAt: d.LatestMatchAt, Person: &d.Maker}
	if len(direct) != 0 {
		payload.DirectFunding = direct[0]
	}
	maker.call(t, "command", tradeSigned(maker, wire.Trade{Id: fixture.Trade.Id, Revision: "0"}, "draft", payload), 200, &receipt)
	lock := d.Locks[0]
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: lock.Txid, VOut: lock.Vout}, Amount: uint64(lock.Value), Script: lock.Script, ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}}
	receipt = publishFixtureOffer(t, maker, receipt.Trade, lock)
	return api, maker, taker, receipt.Trade, fixture.Payout, reader
}

func TestDirectFundingStandingReservation(t *testing.T) {
	api, maker, taker, listed, _, _ := listedOffer(t, "seller", &wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow})
	ctx := context.Background()
	d, err := market.ReadDetails(listed)
	if err != nil {
		t.Fatal(err)
	}
	rate := d.Rate
	open := taker.standingPresentation(listed.Id, "open", &market.StandingPresentation{New: true})
	prepare := func(trade wire.Trade, operation string) wire.TradeCommand {
		return signFixtureTrade(taker, trade, "match", market.TradePayload{Standing: open, Operation: operation}).Command
	}
	first := prepare(listed, strings.Repeat("21", 32))
	second := prepare(listed, strings.Repeat("31", 32))
	proof, refusal := api.privateStanding(first, open)
	if refusal != "" {
		t.Fatal(refusal)
	}
	proof.WriterKey = market.TradeWriterKey(taker.actor, listed.Id, d.Generation)
	grants := map[string]store.TakeWriterGrant{
		first.CommandId:  {Actor: taker.actor, Funding: strings.Repeat("21", 32), Return: strings.Repeat("22", 32)},
		second.CommandId: {Actor: taker.actor, Funding: strings.Repeat("31", 32), Return: strings.Repeat("32", 32)},
	}
	exact := func(c wire.TradeCommand) wire.StoredCoordinatorRecovery {
		return wire.StoredCoordinatorRecovery{Recovery: wire.CoordinatorRecovery{
			Account: taker.actor, Actor: c.Actor, Authority: d.Arbiter, TradeId: c.TradeId,
			Generation: d.Generation, OperationId: c.CommandId, Phase: "match", RequestDigest: market.TradeDigest(c),
		}}
	}
	dust := prepare(listed, strings.Repeat("11", 32))
	for _, valid := range []bool{false, true} {
		if _, err := api.Store.PrepareTake(ctx, dust, rate, open, exact(dust), proof, valid); !errors.Is(err, store.ErrTakeAdmission) {
			t.Fatalf("sub-dust admission refusal was not retained: %v", err)
		}
	}
	status, err := api.Store.ReadTakeStatus(ctx, dust, exact(dust).Recovery, strings.Repeat("11", 32), d.Arbiter)
	if err != nil || status.State != "refused" {
		t.Fatalf("refused Take status: %+v %v", status, err)
	}
	outcomes := make(chan error, 2)
	for _, c := range []wire.TradeCommand{first, second} {
		go func() {
			_, err := api.Store.PrepareTake(ctx, c, rate, open, exact(c), proof, true, grants[c.CommandId])
			outcomes <- err
		}()
	}
	winners := 0
	for range 2 {
		err := <-outcomes
		if err == nil {
			winners++
		} else if !errors.Is(err, store.ErrTakeAdmission) {
			t.Fatal(err)
		}
	}
	if winners != 1 {
		t.Fatalf("standing reservation produced %d admissions", winners)
	}
	var original store.TakeWriterGrant
	for _, c := range []wire.TradeCommand{first, second} {
		saved, err := api.Store.HasCoordinatorRecovery(ctx, exact(c).Recovery)
		if err != nil {
			t.Fatal(err)
		}
		if saved {
			original = grants[c.CommandId]
			if _, err = api.Store.PrepareTake(ctx, c, rate, open, exact(c), proof, true, original); err != nil {
				t.Fatal("exact admission retry changed:", err)
			}
		}
	}
	var paused wire.Receipt
	maker.call(t, "command", tradeSigned(maker, listed, "pause", offerGeneration(listed)), 200, &paused)
	third := prepare(paused.Trade, strings.Repeat("41", 32))
	if _, err = api.Store.PrepareTake(ctx, third, rate, open, exact(third), proof, true); !errors.Is(err, store.ErrTakeAdmission) {
		t.Fatal("paused listing admitted funding:", err)
	}
	var resumed wire.Receipt
	maker.call(t, "command", tradeSigned(maker, paused.Trade, "resume", offerGeneration(paused.Trade)), 200, &resumed)
	newAttempt := prepare(resumed.Trade, strings.Repeat("41", 32))
	latest := store.TakeWriterGrant{Actor: taker.actor, Funding: strings.Repeat("41", 32), Return: strings.Repeat("42", 32)}
	if _, err = api.Store.PrepareTake(ctx, newAttempt, rate, open, exact(newAttempt), proof, true, latest); !errors.Is(err, store.ErrTakeAdmission) {
		t.Fatal("a newer listing revision must retain the unresolved take:", err)
	}
	writer := wire.WriterCommand{Key: taker.actor, Scope: &struct {
		Actor      string `json:"actor"`
		Generation string `json:"generation"`
		TradeId    string `json:"trade_id"`
	}{taker.actor, d.Generation, listed.Id}}
	for _, expected := range []store.TakeWriterGrant{original, latest} {
		for _, operation := range []string{expected.Funding, expected.Return} {
			writer.OperationId = operation
			grant, err := api.Store.TakeWriterGrant(ctx, writer)
			if err != nil || (expected == original && (grant == nil || *grant != original)) || (expected == latest && grant != nil) {
				t.Fatalf("exact writer grant was lost for %s: %v", operation, err)
			}
		}
	}
}
func offerGeneration(trade wire.Trade) market.TradePayload {
	d, _ := market.ReadDetails(trade)
	return market.TradePayload{Generation: d.Generation}
}

func TestOfferAvailabilityExactReceiptsAndAuthority(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		t.Run(role, func(t *testing.T) {
			api, maker, taker, listed, _, reader := listedOffer(t, role)
			ctx := context.Background()
			initial, _ := market.ReadDetails(listed)
			taker.call(t, "command", tradeSigned(taker, listed, "pause", offerGeneration(listed)), 403, nil)
			maker.call(t, "command", tradeSigned(maker, listed, "pause", market.TradePayload{Generation: "ffffffff-0000-4000-8000-000000000000"}), 409, nil)
			pause := tradeSigned(maker, listed, "pause", offerGeneration(listed))
			taker.call(t, "command", pause, 403, nil)
			reads := reader.reads
			// Pause must not even enter the indexer; independently required observations
			// keep their normal provider owner and deadline.
			api.Ark = nil
			var paused wire.Receipt
			first := maker.call(t, "command", pause, 200, &paused)
			if paused.Trade.State != "paused" || reader.reads != reads || *paused.Trade.Details != *listed.Details {
				t.Fatal("pause changed funds, terms or read the provider")
			}
			if _, err := api.Store.Listing(ctx, listed.Id); err == nil {
				t.Fatal("paused listing is public")
			}
			snapshot, err := api.Store.Snapshot(ctx, []string{maker.actor}, false, "", false, "")
			if err != nil || len(snapshot.Trades) != 1 || snapshot.Trades[0].State != "paused" {
				t.Fatal("paused owner discovery missing", err)
			}
			public, err := api.Store.Snapshot(ctx, nil, true, "", false, "")
			if err != nil {
				t.Fatal(err)
			}
			for _, trade := range public.Trades {
				if trade.Id == listed.Id {
					t.Fatal("paused row entered public page")
				}
			}
			maker.call(t, "command", tradeSigned(maker, paused.Trade, "resume", offerGeneration(paused.Trade)), 409, nil)
			api.Ark = &ark.Observer{Indexer: reader}
			resume := tradeSigned(maker, paused.Trade, "resume", offerGeneration(paused.Trade))
			var resumed wire.Receipt
			maker.call(t, "command", resume, 200, &resumed)
			if resumed.Trade.State != "listed" || reader.reads != reads+1 {
				t.Fatal("resume skipped fresh bond observation")
			}
			d, _ := market.ReadDetails(resumed.Trade)
			if d.Generation != initial.Generation || d.MakerStanding != initial.MakerStanding || d.Locks[0] != initial.Locks[0] {
				t.Fatal("resume changed bond or admission")
			}
			reads = reader.reads
			if again := maker.call(t, "command", pause, 200, nil); string(first) != string(again) || reader.reads != reads {
				t.Fatal("old exact receipt was recomputed")
			}
			var repaused wire.Receipt
			maker.call(t, "command", tradeSigned(maker, resumed.Trade, "pause", offerGeneration(resumed.Trade)), 200, &repaused)
			if replay := maker.call(t, "command", resume, 200, nil); !strings.Contains(string(replay), `"state":"listed"`) {
				t.Fatal("saved resume receipt lost")
			}
			maker.call(t, "command", tradeSigned(maker, paused.Trade, "resume", offerGeneration(paused.Trade)), 409, nil)
			current, _ := api.Store.PublicTrade(ctx, listed.Id)
			if current.State != "paused" || reader.reads != reads {
				t.Fatal("stale resume reopened or reread the offer")
			}
			var spent int
			api.Store.Pool.QueryRow(ctx, `SELECT count(*) FROM arket_v1.standing_spent WHERE trade_id=$1`, listed.Id).Scan(&spent)
			if spent != 0 {
				t.Fatal("availability consumed standing")
			}
		})
	}
}

func TestOfferResumeRefusesUnavailableOriginalBond(t *testing.T) {
	for _, kind := range []string{"missing", "spent", "swept", "expired"} {
		t.Run(kind, func(t *testing.T) {
			api, maker, _, listed, _, reader := listedOffer(t, "seller")
			var receipt wire.Receipt
			maker.call(t, "command", tradeSigned(maker, listed, "pause", offerGeneration(listed)), 200, &receipt)
			switch kind {
			case "missing":
				reader.coins = nil
			case "spent":
				reader.coins[0].Spent = true
			case "swept":
				reader.coins[0].Swept = true
			case "expired":
				reader.coins[0].ExpiresAt = time.Now().Add(-time.Second)
			}
			maker.call(t, "command", tradeSigned(maker, receipt.Trade, "resume", offerGeneration(receipt.Trade)), 409, nil)
			current, _ := api.Store.PublicTrade(context.Background(), listed.Id)
			if current.State != "paused" {
				t.Fatal("failed bond check changed availability")
			}
		})
	}
}

func TestOfferAvailabilityRaces(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, race := range []string{"pause-match", "resume-withdraw"} {
			t.Run(role+"/"+race, func(t *testing.T) {
				api, maker, taker, listed, payout, reader := listedOffer(t, role)
				d, _ := market.ReadDetails(listed)
				var a, b wire.SignedTradeCommand
				other := maker
				if race == "pause-match" {
					a = tradeSigned(maker, listed, "pause", offerGeneration(listed))
					b = taker.prepareFixtureTake(t, listed, taker.fundFixtureTake(t, listed, reader, listed.FiatMinor, nil))
					other = taker
				} else {
					var paused wire.Receipt
					maker.call(t, "command", tradeSigned(maker, listed, "pause", offerGeneration(listed)), 200, &paused)
					listed = paused.Trade
					a = tradeSigned(maker, listed, "resume", offerGeneration(listed))
					b = tradeSigned(maker, listed, "withdraw", market.TradePayload{Payout: &payout})
				}
				start := make(chan struct{})
				codes := make(chan int, 2)
				var work sync.WaitGroup
				for _, entry := range []struct {
					browser *browser
					command wire.SignedTradeCommand
				}{{maker, a}, {other, b}} {
					work.Add(1)
					go func() { defer work.Done(); <-start; codes <- entry.browser.invoke("command", entry.command).Status }()
				}
				close(start)
				work.Wait()
				close(codes)
				var got []int
				for code := range codes {
					got = append(got, code)
				}
				sort.Ints(got)
				if len(got) != 2 || got[0] != 200 || got[1] != 409 {
					t.Fatalf("competing transitions: %v", got)
				}
				current, _ := api.Store.PublicTrade(context.Background(), listed.Id)
				latest, _ := market.ReadDetails(current)
				if latest.Generation != d.Generation || latest.Locks[0] != d.Locks[0] {
					t.Fatal("race changed original bond")
				}
				if current.State == "paused" && current.Taker != nil {
					t.Fatal("losing taker was admitted")
				}
			})
		}
	}
}
