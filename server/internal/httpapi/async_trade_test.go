package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

// Actual SDK scripts/signatures; only provider effects and user sessions are
// isolated fixtures. Secret fixture keys travel through stdin, never arguments.
func TestPayoutPreparationIsImmutableAndReceiptSurvivesRestart(t *testing.T) {
	for _, maker := range []string{"buyer", "seller"} {
		t.Run(maker, func(t *testing.T) {
			t.Parallel()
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
			cmd := walletfixture.Command(t.Context(), `import {readFileSync} from 'node:fs';import {SingleKey} from '@arkade-os/sdk';import {paidTradeFixture,preparedPayoutFixture} from './web/test/trade-fixture.ts';const input=JSON.parse(readFileSync(0,'utf8'));const f=await paidTradeFixture(input.maker,undefined,undefined,SingleKey.fromPrivateKey(Uint8Array.from(Buffer.from(input.key,'hex'))));try{const result=await preparedPayoutFixture(f,false);process.stdout.write(JSON.stringify({trade:f.trade,preparation:result.preparation,checkpoint:f.checkpointTapscript}));}finally{f.close();}`)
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
			api := &API{Store: db, Hub: &Hub{}, Fixture: true, TradeAuthority: authority, WalletNetwork: &wire.WalletNetwork{Signer: "02" + d.Operator}}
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
			submission := executionCommand(writer, "1", response.ArkTxid, "submit", string(submit))
			executeCall(t, server, submission, 200)
			reader := observeWriter(t, server, submission)
			// Return only indexed outputs, withholding one until the second observation.
			outputs := slices.DeleteFunc(reader.coins, func(coin types.Vtxo) bool {
				return !strings.HasPrefix(coin.Script, "5120")
			})
			if len(outputs) < 2 {
				t.Fatal("expected multiple payout outputs")
			}
			reader.coins = outputs[1:]
			finalize := func(fence string, checkpoints []string) wire.WriterExecution {
				final, _ := json.Marshal(struct {
					ArkTxid            string   `json:"arkTxid"`
					FinalCheckpointTxs []string `json:"finalCheckpointTxs"`
				}{response.ArkTxid, checkpoints})
				return executionCommand(writer, fence, response.ArkTxid, "finalize", string(final))
			}
			finalCommand := finalize("1", fixture.Preparation.Checkpoints)
			executeCall(t, server, finalCommand, 503)
			if transport.finalizes != 0 {
				t.Fatal("missing preparation allowed finalization")
			}
			command := tradeSigned(seller, fixture.Trade, "prepared", payload)
			seller.call(t, "command", command, 409, nil)
			afterPreparation := fixture.Trade
			afterPreparation.Revision = "6"
			completion := completionSigned(t, seller, afterPreparation, response.ArkTxid)
			finalCommand.Preparation, finalCommand.Completion = &command, &completion
			reject := func(preparation, completion wire.SignedTradeCommand, status int) {
				t.Helper()
				request := finalCommand
				request.Preparation, request.Completion = &preparation, &completion
				executeCall(t, server, request, status)
			}
			reject(tradeSigned(buyer, fixture.Trade, "prepared", payload), completion, 400)
			reject(command, completionSigned(t, seller, fixture.Trade, response.ArkTxid), 400)
			unsigned := command
			unsigned.Signature = ""
			reject(unsigned, completion, 403)
			otherAccount := command
			recovery := *command.Recovery
			recovery.Account = buyer.actor
			recovery.Signature = hex.EncodeToString(ed25519.Sign(buyer.key, market.RecoveryBytes(recovery)))
			recovery.ActorSignature = hex.EncodeToString(ed25519.Sign(seller.key, market.RecoveryBytes(recovery)))
			otherAccount.Recovery = &recovery
			reject(otherAccount, completion, 400)
			wrong := payload
			wrong.Generation = randomToken()
			reject(tradeSigned(seller, fixture.Trade, "prepared", wrong), completion, 400)
			wrong = payload
			wrong.Operation = strings.Repeat("01", 32)
			reject(tradeSigned(seller, fixture.Trade, "prepared", wrong), completion, 400)
			missing := payload
			missing.Preparation = nil
			reject(tradeSigned(seller, fixture.Trade, "prepared", missing), completion, 400)
			changed := fixture.Preparation
			changed.Checkpoints = slices.Clone(changed.Checkpoints)
			slices.Reverse(changed.Checkpoints)
			conflict := payload
			conflict.Preparation = &changed
			reject(tradeSigned(seller, fixture.Trade, "prepared", conflict), completion, 400)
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
			reject(tradeSigned(seller, fixture.Trade, "prepared", invalid), completion, 409)
			stale := finalize("2", fixture.Preparation.Checkpoints)
			stale.Preparation, stale.Completion = &command, &completion
			if got := executeCall(t, server, stale, 409); !bytes.Contains(got, []byte("writer_stale")) {
				t.Fatalf("unexpected stale writer result: %s", got)
			}
			// An aborted preparation transaction grants no authority. The same
			// business command remains retryable after SQL becomes available.
			_, err = db.Pool.Exec(context.Background(), `CREATE FUNCTION arket_v1.refuse_preparation() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.details::jsonb->'preparation' IS NOT NULL THEN RAISE EXCEPTION 'fixture preparation commit unavailable'; END IF; RETURN NEW; END $$; CREATE TRIGGER refuse_preparation BEFORE UPDATE ON arket_v1.trades FOR EACH ROW EXECUTE FUNCTION arket_v1.refuse_preparation()`)
			if err != nil {
				t.Fatal(err)
			}
			executeCall(t, server, finalCommand, 503)
			seller.call(t, "receipt", command, 404, nil)
			current, err := db.PublicTrade(t.Context(), fixture.Trade.Id)
			if err != nil || current.Revision != fixture.Trade.Revision || transport.finalizes != 0 || reader.txReads != 0 {
				t.Fatal("failed preparation advanced the trade or reached Ark", err)
			}
			_, err = db.Pool.Exec(context.Background(), `DROP TRIGGER refuse_preparation ON arket_v1.trades; DROP FUNCTION arket_v1.refuse_preparation()`)
			if err != nil {
				t.Fatal(err)
			}
			// Preparation can commit before Ark is ready. Its receipt must be
			// recoverable even though no provider effect was started.
			transport.preflightFail = true
			if got := executeCall(t, server, finalCommand, 503); !bytes.Contains(got, []byte("financial_not_started")) || transport.finalizes != 0 {
				t.Fatalf("unexpected preflight result: %s", got)
			}
			first := seller.call(t, "receipt", command, 200, nil)
			transport.preflightFail = false
			// Failure to retain the observation must roll back effect_started.
			if _, err = db.Pool.Exec(t.Context(), `ALTER TABLE arket_v1.pending_observations ADD CONSTRAINT fail_observation CHECK(false)`); err != nil {
				t.Fatal(err)
			}
			executeCall(t, server, finalCommand, 503)
			var started bool
			if err = db.Pool.QueryRow(t.Context(), `SELECT effect_started FROM arket_v1.writer_operations WHERE operation_id=$1 AND phase='finalize'`, response.ArkTxid).Scan(&started); err != nil || started || transport.finalizes != 0 {
				t.Fatal("failed observation storage armed finalization", err)
			}
			if _, err = db.Pool.Exec(t.Context(), `ALTER TABLE arket_v1.pending_observations DROP CONSTRAINT fail_observation`); err != nil {
				t.Fatal(err)
			}
			api.Service.watches = make(chan scriptWatch, 1)
			var receipts wire.WriterReceipts
			if err := json.Unmarshal(executeCall(t, server, finalCommand, 200), &receipts); err != nil {
				t.Fatal(err)
			}
			requireScriptWatch(t, api, response.ArkTxid, d.Locks[0].Script)
			receipt := receipts.Preparation
			if receipt == nil || receipt.CommandId != command.Command.CommandId || receipt.Trade.Revision != afterPreparation.Revision ||
				receipts.Recovery == nil || receipts.Completion != nil || transport.finalizes != 1 || reader.reads != 1 {
				t.Fatal("finalization must retain preparation and await all exact outputs")
			}
			digest := sha256.Sum256(market.RecoveryBytes(*command.Recovery))
			rawSignature, _ := hex.DecodeString(*receipts.Recovery)
			signature, err := schnorr.ParseSignature(rawSignature)
			if err != nil || !signature.Verify(digest[:], key.PubKey()) {
				t.Fatal("preparation receipt did not bind its exact encrypted command")
			}
			seller.call(t, "receipt", completion, 404, nil)
			var pending wire.SignedTradeCommand
			if err = db.Pool.QueryRow(t.Context(), `SELECT signed FROM arket_v1.pending_observations
 WHERE account=$1 AND recovery_id=$2 AND operation=$3 AND expires_at>due AND due<=now()+interval '250 milliseconds'`,
				finalCommand.Recovery.Account, market.RecoveryID(finalCommand.Recovery), response.ArkTxid).Scan(&pending); err != nil || pending != completion {
				t.Fatal("finalization did not promptly schedule the exact signed command and archive locator", err)
			}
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
			// Even a newly signed, internally consistent reorder cannot replace
			// an accepted preparation at the next revision.
			reordered := finalize("1", changed.Checkpoints)
			replacement := tradeSigned(seller, receipt.Trade, "prepared", conflict)
			afterReplacement := receipt.Trade
			afterReplacement.Revision = "7"
			approval := completionSigned(t, seller, afterReplacement, response.ArkTxid)
			reordered.Preparation, reordered.Completion = &replacement, &approval
			executeCall(t, server, reordered, 409)
			// Same SQL, a new application instance: the original signed request reads
			// the committed receipt without issuing a second provider effect.
			restarted := &API{Store: db, Hub: &Hub{}, Fixture: true, TradeAuthority: authority, WalletNetwork: api.WalletNetwork, Offchain: transport, Ark: api.Ark}
			next := httptest.NewServer(restarted.testHandler(nil))
			defer next.Close()
			seller.api = restarted
			prepared, _ := json.Marshal(receipt)
			after := seller.invoke("receipt", command)
			if !bytes.Equal(prepared, first) || after.Status != 200 || string(first) != after.Payload || after.Recovery == nil || *after.Recovery != *receipts.Recovery {
				t.Fatal("lost receipt changed across restart")
			}
			current, err = db.PublicTrade(t.Context(), fixture.Trade.Id)
			if err != nil || current.Revision != receipt.Trade.Revision {
				t.Fatal("unobserved payout or rejected replacement changed the trade", err)
			}
			if maker == "buyer" {
				// A restarted coordinator can finish without another wallet call.
				// The first retry still sees an incomplete provider response.
				for i := 0; i < 2; i++ {
					if _, err = db.Pool.Exec(t.Context(), `UPDATE arket_v1.pending_observations SET due=now()`); err != nil {
						t.Fatal(err)
					}
					if worked, err := restarted.checkPendingObservation(t.Context()); err != nil || !worked {
						t.Fatal("offline completion did not run", err)
					}
					if i == 0 {
						if worked, err := restarted.checkPendingObservation(t.Context()); err != nil || worked {
							t.Fatal("incomplete observation retried before it was due", err)
						}
						// Neither a late first acknowledgement nor a replay may
						// override an observation the worker has already claimed.
						const schedule = `SELECT due::text FROM arket_v1.pending_observations WHERE operation=$1`
						var before, after string
						if err := db.Pool.QueryRow(t.Context(), schedule, response.ArkTxid).Scan(&before); err != nil {
							t.Fatal(err)
						}
						if err := db.AdvanceWriterObservation(t.Context(), completion.Command, response.ArkTxid); err != nil {
							t.Fatal(err)
						}
						executeCall(t, next, finalCommand, 200)
						if err := db.Pool.QueryRow(t.Context(), schedule, response.ArkTxid).Scan(&after); err != nil || before != after || transport.finalizes != 1 {
							t.Fatal("replay changed observation backoff or repeated finalization", err)
						}
						seller.call(t, "receipt", completion, 404, nil)
						reader.coins = outputs
					}
				}
				seller.call(t, "receipt", completion, 200, nil)
			} else {
				reader.coins = outputs
				seller.call(t, "command", completion, 200, nil)
			}
			var queued bool
			if err = db.Pool.QueryRow(t.Context(), `SELECT EXISTS(SELECT 1 FROM arket_v1.pending_observations)`).Scan(&queued); err != nil || queued {
				t.Fatal("completion receipt left queued work", err)
			}
			accepted := executeCall(t, next, finalCommand, 200)
			var completed wire.WriterReceipts
			if err := json.Unmarshal(accepted, &completed); err != nil {
				t.Fatal(err)
			}
			again, _ := json.Marshal(completed.Preparation)
			if !bytes.Equal(first, again) || completed.Recovery == nil || *completed.Recovery != *receipts.Recovery ||
				completed.Completion == nil || completed.Completion.CommandId != completion.Command.CommandId ||
				completed.Completion.Trade.State != "completed" || completed.Completion.Trade.Revision != "7" {
				t.Fatal("exact observed retry must preserve preparation and return the signed completion receipt")
			}
			done, _ := json.Marshal(completed.Completion)
			if !bytes.Equal(done, seller.call(t, "receipt", completion, 200, nil)) {
				t.Fatal("completion was not independently recoverable")
			}
			reads, txReads := reader.reads, reader.txReads
			reader.coins = nil
			// Completion is final for either participant, even after reconnect.
			// A new command cannot reuse the completed payout at either revision.
			for _, actor := range []*browser{buyer, seller} {
				for _, view := range []wire.Trade{afterPreparation, completed.Completion.Trade} {
					actor.call(t, "command", completionSigned(t, actor, view, response.ArkTxid), 409, nil)
				}
			}
			current, err = db.PublicTrade(t.Context(), fixture.Trade.Id)
			if err != nil || current.State != "completed" || current.Revision != completed.Completion.Trade.Revision {
				t.Fatal("late completion advanced the settled trade", err)
			}
			if !bytes.Equal(accepted, executeCall(t, next, finalCommand, 200)) || reader.reads != reads || reader.txReads != txReads ||
				transport.submits != 1 || transport.finalizes != 1 {
				t.Fatal("receipt replay changed the result, rescanned Ark or repeated a provider effect")
			}
		})
	}
}
