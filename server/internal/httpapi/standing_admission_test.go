package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"encoding/json"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"net/http/httptest"
	"testing"
	"time"
)

// Every marketplace participant signs the same mandatory admission
// declaration: a rolling pass or the explicit New state. A missing or mixed
// declaration is refused admission plainly — there is no silent omission and
// no error-based bypass — and both roles pass the identical gate.

func TestStandingAdmissionIsMandatoryForBothRoles(t *testing.T) {
	db, _ := setup(t)
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(t.Context(), `import {tradeCryptoFixture} from './web/test/trade-fixture.ts';const f=await tradeCryptoFixture('buyer',process.argv[1],undefined,undefined,false);try{process.stdout.write(JSON.stringify({trade:f.trade,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, authority.PublicKey)
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal("public SDK fixture failed")
	}
	var fixture struct {
		Trade      wire.Trade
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
	d.Taker.Actor = taker.actor
	var receipt wire.Receipt
	maker.call(t, "command", tradeSigned(maker, wire.Trade{Id: fixture.Trade.Id, Revision: "0"}, "draft", market.TradePayload{
		Minimum: "100000", Principal: "100000", Fiat: "10000", MakerRole: "buyer", Generation: d.Generation, Person: &d.Maker, LatestMatchAt: d.LatestMatchAt,
	}), 200, &receipt)
	listed0 := receipt.Trade
	locked := d.Locks[0]
	reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: locked.Txid, VOut: locked.Vout}, Script: locked.Script, Amount: uint64(locked.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}}

	// Missing, mixed and forged declarations must fail before reserving funding.
	funding := market.TradePayload{Operation: locked.Txid, Locks: []market.Lock{locked}}
	maker.call(t, "command", signFixtureTrade(maker, listed0, "funding", funding), 409, nil)
	funding.Standing = maker.standingPresentation(listed0.Id, "close", nil)
	maker.call(t, "command", signFixtureTrade(maker, listed0, "funding", funding), 409, nil)
	funding.Standing = maker.standingPresentation(listed0.Id, "open", &market.StandingPresentation{New: true, Count: 3, Serial: "abcd", Signature: "ef"})
	maker.call(t, "command", signFixtureTrade(maker, listed0, "funding", funding), 409, nil)
	funding.Standing = maker.standingPresentation(listed0.Id, "open", &market.StandingPresentation{Count: 1, Serial: "abcd", Signature: "ef"})
	maker.call(t, "command", signFixtureTrade(maker, listed0, "funding", funding), 409, nil)
	receipt = publishFixtureOffer(t, maker, listed0, locked)
	listed := receipt.Trade
	if l, err := market.ReadDetails(listed); err != nil || l.MakerStanding != market.StandingTier(0) {
		t.Fatalf("maker admission recorded %#v, want the New tier from the same protocol", l.MakerStanding)
	}

	match := taker.fundFixtureTake(t, listed, reader, listed.FiatMinor, nil)
	exact := match
	for _, standing := range []*market.StandingWindowEnvelope{nil,
		taker.standingPresentation(listed.Id, "open", &market.StandingPresentation{Count: 1, Serial: "abcd", Signature: "ef"}),
		taker.standingPresentation(listed.Id, "join", nil)} {
		match.Standing = standing
		taker.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signFixtureTrade(taker, listed, "match", match)}, 409, nil)
	}
	command := taker.prepareFixtureTake(t, listed, exact)
	taker.call(t, "command", command, 200, &receipt)
	m, err := market.ReadDetails(receipt.Trade)
	if err != nil || m.TakerStanding != market.StandingTier(0) {
		t.Fatalf("taker admission recorded %#v, want the New tier from the same protocol", m.TakerStanding)
	}
}
