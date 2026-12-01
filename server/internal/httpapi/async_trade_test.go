package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http/httptest"
	"os/exec"
	"slices"
	"strings"
	"testing"

	"github.com/btcsuite/btcd/btcec/v2"
)

// Actual SDK scripts/signatures; only provider effects and user sessions are
// isolated fixtures. Secret fixture keys travel through stdin, never arguments.
func TestPayoutPreparationIsImmutableAndReceiptSurvivesRestart(t *testing.T) {
	for _, maker := range []string{"buyer", "seller"} {
		t.Run(maker, func(t *testing.T) {
			db, _ := setup(t)
			key, err := btcec.NewPrivateKey()
			if err != nil {
				t.Fatal(err)
			}
			authority, err := market.AuthorityFromKey(key.Serialize())
			if err != nil {
				t.Fatal(err)
			}
			input, _ := json.Marshal(map[string]string{"key": hex.EncodeToString(key.Serialize()), "maker": maker})
			cmd := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", `import {readFileSync} from 'node:fs';import {SingleKey} from '@arkade-os/sdk';import {tradeCryptoFixture,preparedPayoutFixture} from './web/test/trade-fixture.ts';const input=JSON.parse(readFileSync(0,'utf8'));const f=await tradeCryptoFixture(input.maker,undefined,undefined,SingleKey.fromPrivateKey(Uint8Array.from(Buffer.from(input.key,'hex'))));try{const result=await preparedPayoutFixture(f,false);process.stdout.write(JSON.stringify({trade:f.trade,preparation:result.preparation,checkpoint:f.checkpointTapscript}));}finally{f.close();}`)
			cmd.Dir = "../../.."
			cmd.Stdin = strings.NewReader(string(input))
			raw, err := cmd.Output()
			if err != nil {
				t.Fatal("SDK preparation fixture failed", err)
			}
			var fixture struct {
				Trade       wire.Trade
				Preparation market.PayoutPreparation
				Checkpoint  string
			}
			if json.Unmarshal(raw, &fixture) != nil {
				t.Fatal("invalid SDK preparation fixture")
			}
			d, _ := market.ReadDetails(fixture.Trade)
			d.Preparation = nil
			authority.CheckpointScript = fixture.Checkpoint
			api := &API{Store: db, Hub: &Hub{}, Fixture: true, TradeAuthority: authority, WalletNetwork: &WalletNetwork{Signer: "02" + d.Operator}}
			transport := &executionTransport{}
			api.Offchain = transport
			server := httptest.NewServer(api.testHandler(nil))
			defer server.Close()
			buyer, seller := newBrowser(t, server), newBrowser(t, server)
			if maker == "buyer" {
				fixture.Trade.Maker = buyer.actor
				fixture.Trade.Taker = &seller.actor
				d.Maker.Actor = buyer.actor
				d.Taker.Actor = seller.actor
			} else {
				fixture.Trade.Maker = seller.actor
				fixture.Trade.Taker = &buyer.actor
				d.Maker.Actor = seller.actor
				d.Taker.Actor = buyer.actor
			}
			market.PutDetails(&fixture.Trade, d)
			_, err = db.Pool.Exec(context.Background(), `INSERT INTO arket_v1.trades(id,revision,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window) VALUES($1,5,'releasing',$2,$3,$4,100000,'USD',10000,$5,true,$6,100000,100000,10000,86400)`, fixture.Trade.Id, maker, fixture.Trade.Maker, *fixture.Trade.Taker, market.PolicyID, *fixture.Trade.Details)
			if err != nil {
				t.Fatal(err)
			}
			var response struct {
				ArkTxid string `json:"arkTxid"`
			}
			_ = json.Unmarshal(fixture.Preparation.Response, &response)
			payload := market.TradePayload{Generation: d.Generation, Operation: response.ArkTxid, Preparation: &fixture.Preparation}
			writer := newWriter(t, seller.key)
			writer.scope = scopedCommand(wire.WriterCommand{Key: seller.actor}, fixture.Trade.Id).Scope
			writer.scope.Generation = d.Generation
			writer.authority = authority.PublicKey
			requireWriter(t, server, writer.sign("claim", "0", "", "", ""), 200)
			submit, _ := json.Marshal(struct {
				SignedArkTx   string   `json:"signedArkTx"`
				CheckpointTxs []string `json:"checkpointTxs"`
			}{d.Released.SignedArkTx, d.Released.CheckpointTxs})
			executeCall(t, server, executionCommand(writer, "1", response.ArkTxid, "submit", string(submit)), 200)
			final, _ := json.Marshal(struct {
				ArkTxid            string   `json:"arkTxid"`
				FinalCheckpointTxs []string `json:"finalCheckpointTxs"`
			}{response.ArkTxid, fixture.Preparation.Checkpoints})
			finalCommand := executionCommand(writer, "1", response.ArkTxid, "finalize", string(final))
			executeCall(t, server, finalCommand, 503)
			if transport.finalizes != 0 {
				t.Fatal("missing preparation allowed finalization")
			}
			var receipt wire.Receipt
			buyer.call(t, "command", tradeSigned(buyer, fixture.Trade, "prepared", payload), 409, nil)
			wrong := payload
			wrong.Generation = randomToken()
			seller.call(t, "command", tradeSigned(seller, fixture.Trade, "prepared", wrong), 409, nil)
			missing := payload
			missing.Preparation = nil
			seller.call(t, "command", tradeSigned(seller, fixture.Trade, "prepared", missing), 409, nil)
			malformed := fixture.Preparation
			var unverified map[string]json.RawMessage
			_ = json.Unmarshal(malformed.Response, &unverified)
			var encoded string
			_ = json.Unmarshal(unverified["finalArkTx"], &encoded)
			packet, _ := market.ParsePSBT(encoded)
			packet.Inputs[0].TaprootLeafScript = nil
			packet.Inputs[0].TaprootScriptSpendSig = nil
			encoded, _ = packet.B64Encode()
			unverified["finalArkTx"], _ = json.Marshal(encoded)
			malformed.Response, _ = json.Marshal(unverified)
			invalid := payload
			invalid.Preparation = &malformed
			seller.call(t, "command", tradeSigned(seller, fixture.Trade, "prepared", invalid), 409, nil)
			command := tradeSigned(seller, fixture.Trade, "prepared", payload)
			// An aborted preparation transaction grants no authority. The same
			// business command remains retryable after SQL becomes available.
			_, err = db.Pool.Exec(context.Background(), `CREATE FUNCTION arket_v1.refuse_preparation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.details::jsonb->'preparation' IS NOT NULL THEN RAISE EXCEPTION 'fixture preparation commit unavailable'; END IF; RETURN NEW; END $$; CREATE TRIGGER refuse_preparation BEFORE UPDATE ON arket_v1.trades FOR EACH ROW EXECUTE FUNCTION arket_v1.refuse_preparation()`)
			if err != nil {
				t.Fatal(err)
			}
			seller.call(t, "command", command, 503, nil)
			executeCall(t, server, finalCommand, 503)
			if transport.finalizes != 0 {
				t.Fatal("failed preparation commit allowed finalization")
			}
			_, err = db.Pool.Exec(context.Background(), `DROP TRIGGER refuse_preparation ON arket_v1.trades; DROP FUNCTION arket_v1.refuse_preparation()`)
			if err != nil {
				t.Fatal(err)
			}
			first := seller.call(t, "command", command, 200, &receipt)
			stored, _ := market.ReadDetails(receipt.Trade)
			if !market.SamePreparation(stored.Preparation, &fixture.Preparation) {
				t.Fatal("accepted preparation changed")
			}
			summary, err := db.Trade(context.Background(), []string{buyer.actor}, fixture.Trade.Id, true)
			if err != nil || summary.Details != nil || summary.RecipientRecovery == nil || summary.RecipientRecovery.Generation != d.Generation || !slices.Equal(summary.RecipientRecovery.Recipients[buyer.actor], []string{response.ArkTxid}) || len(summary.RecipientRecovery.Recipients) != 1 {
				t.Fatal("summary did not retain bounded recipient locators", err)
			}
			encodedSummary, _ := json.Marshal(summary)
			if len(encodedSummary) > 2048 || strings.Contains(string(encodedSummary), fixture.Preparation.Checkpoints[0]) {
				t.Fatal("summary copied full recovery material")
			}
			// A different valid checkpoint order is still a replacement of accepted
			// exact bytes. It cannot overwrite the first preparation or its receipt.
			changed := fixture.Preparation
			changed.Checkpoints = slices.Clone(changed.Checkpoints)
			slices.Reverse(changed.Checkpoints)
			conflict := payload
			conflict.Preparation = &changed
			seller.call(t, "command", tradeSigned(seller, receipt.Trade, "prepared", conflict), 409, nil)
			// Same SQL, a new application instance: the original signed request reads
			// the committed receipt without running another transition or signing.
			seller.api = &API{Store: db, Hub: &Hub{}, Fixture: true, TradeAuthority: authority, WalletNetwork: api.WalletNetwork, Offchain: transport}
			after := seller.call(t, "receipt", command, 200, nil)
			if string(first) != string(after) {
				t.Fatal("lost receipt changed across restart")
			}
			again := seller.call(t, "command", command, 200, nil)
			if string(first) != string(again) {
				t.Fatal("exact retry changed its accepted result")
			}
			current, err := db.PublicTrade(context.Background(), fixture.Trade.Id)
			if err != nil || current.Revision != receipt.Trade.Revision {
				t.Fatal("a rejected preparation replaced committed state")
			}
			executeCall(t, server, finalCommand, 200)
			executeCall(t, server, finalCommand, 200)
			if transport.submits != 1 || transport.finalizes != 1 {
				t.Fatal("exact resume repeated a provider effect")
			}
		})
	}
}
