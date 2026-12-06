package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os/exec"
	"testing"
	"time"

	"github.com/arkade-os/arkd/pkg/client-lib/types"
)

func TestPremiumSignedAdmissionAndExactRetry(t *testing.T) {
	for _, role := range []string{"buyer", "seller"} {
		for _, premium := range []int64{-500, 500} {
			t.Run(fmt.Sprintf("%s/%d", role, premium), func(t *testing.T) {
				db, _ := setup(t)
				authority, err := market.NewAuthority("")
				if err != nil {
					t.Fatal(err)
				}
				cmd := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", `import {tradeCryptoFixture} from './web/test/trade-fixture.ts';const f=await tradeCryptoFixture(process.argv[1],process.argv[2],undefined,undefined,false,undefined,true);try{process.stdout.write(JSON.stringify({trade:f.trade,checkpoint:f.checkpointTapscript}));}finally{f.close();}`, role, authority.PublicKey)
				cmd.Dir = "../../.."
				raw, err := cmd.Output()
				if err != nil {
					t.Fatal("SDK fixture", err)
				}
				var fixture struct {
					Trade      wire.Trade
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
				defer server.Close()
				maker, taker := newBrowser(t, server), newBrowser(t, server)
				d.Maker.Actor = maker.actor
				d.Taker.Actor = taker.actor
				quote, failure := api.exchangeRateCall(context.Background(), "USD")
				if failure != nil {
					t.Fatal(failure)
				}
				fiat := fmt.Sprint(10000 + premium)
				payload := map[string]any{"person": d.Maker, "makerRole": role, "principal": "100000", "minimum": "100000", "fiat": fiat, "minimumFiat": fiat, "currency": "USD", "paymentMethods": []string{"ach"}, "publicDuration": int64(86400), "paymentMethod": "ach", "rate": quote, "premiumBps": premium, "policy": market.PolicyID, "generation": d.Generation, "window": 86400, "latestMatchAt": d.LatestMatchAt, "paymentOptions": d.PaymentOptions}
				initial := wire.Trade{Id: fixture.Trade.Id, Revision: "0"}
				for _, invalid := range []any{-10000, 99901, 0.5} {
					payload["premiumBps"] = invalid
					maker.call(t, "command", tradeSigned(maker, initial, "draft", payload), 400, nil)
				}
				payload["premiumBps"] = premium
				payload["directFunding"] = wire.DirectFundingTerms{FundingWindow: market.DefaultFundingWindow}
				var receipt wire.Receipt
				maker.call(t, "command", tradeSigned(maker, initial, "draft", payload), 200, &receipt)
				lock := d.Locks[0]
				reader.coins = []types.Vtxo{{Outpoint: types.Outpoint{Txid: lock.Txid, VOut: lock.Vout}, Script: lock.Script, Amount: uint64(lock.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)}}
				receipt = publishFixtureOffer(t, maker, receipt.Trade, lock)
				maker.call(t, "command", tradeSigned(maker, receipt.Trade, "pause", market.TradePayload{Generation: d.Generation}), 200, &receipt)
				maker.call(t, "command", tradeSigned(maker, receipt.Trade, "resume", market.TradePayload{Generation: d.Generation}), 200, &receipt)
				listed := receipt.Trade
				fresh := quote
				fresh.Rate = "125000"
				fresh, err = authority.SignRate(context.Background(), fresh)
				if err != nil {
					t.Fatal(err)
				}
				match := taker.fundFixtureTake(t, listed, reader, fiat, &fresh)
				wrong := match
				wrong.PremiumBps = 0
				taker.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signFixtureTrade(taker, listed, "match", wrong)}, 409, nil)
				command := taker.prepareFixtureTake(t, listed, match)
				taker.call(t, "command", command, 200, &receipt)
				accepted := receipt.Trade
				taker.call(t, "command", command, 200, &receipt)
				if receipt.Trade.Revision != accepted.Revision || accepted.PrincipalSats != "80000" || accepted.MakerBondSats != "5000" || accepted.TakerBondSats != "4000" {
					t.Fatal("replay or accepted amounts changed", receipt.Trade)
				}
				saved, err := market.ReadDetails(receipt.Trade)
				if err != nil || saved.PremiumBps != premium || saved.AcceptedRate == nil || saved.AcceptedRate.Rate != "125000" || saved.Rate.Rate != "100000" {
					t.Fatal("pricing terms lost", saved, err)
				}
			})
		}
	}
}
