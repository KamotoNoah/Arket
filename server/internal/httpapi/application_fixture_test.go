package httpapi

import (
	"arket/server/internal/wire"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"

	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"testing"
	"time"

	"arket/server/internal/market"
)

// Financial unit fixtures invoke the current typed service calls in process.
// No application HTTP routes are installed; browser acceptance uses real relays.
type applicationFixture struct {
	api    *API
	static http.Handler
}

func (a *API) testHandler(frontend http.Handler) http.Handler {
	if a.Service == nil {
		a.Service = &ServiceChannel{secret: fixtureServiceKey}
	}
	return &applicationFixture{a, a.Handler(frontend)}
}
func (f *applicationFixture) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.static.ServeHTTP(w, r)
}

var fixtureServiceKey = nostr.Generate()
var fixtureService = fixtureServiceKey.Public()

func (b *browser) standingWindowKey() string {
	return hex.EncodeToString(b.standingKey.Public().(ed25519.PublicKey))
}

func (b *browser) standingPresentation(trade, purpose string, initial *market.StandingPresentation) *market.StandingPresentation {
	key := b.standingWindowKey()
	signature := ed25519.Sign(b.standingKey, market.StandingWindowBytes(key, purpose, trade, b.actor, initial))
	proof, err := json.Marshal(market.StandingWindowProof{Key: key, Purpose: purpose, Signature: hex.EncodeToString(signature), Initial: initial})
	if err != nil {
		panic(err)
	}
	sender := nostr.Generate()
	shared, err := nip44.GenerateConversationKey(b.api.Service.secret.Public(), sender)
	if err != nil {
		panic(err)
	}
	box, err := nip44.Encrypt(string(proof), shared)
	if err != nil {
		panic(err)
	}
	return &market.StandingPresentation{Window: &market.StandingWindowEnvelope{Sender: sender.Public().Hex(), Box: box}}
}

func (b *browser) fixtureTakeOperation(trade string) string {
	id := sha256.Sum256([]byte(trade + ":" + b.actor))
	return hex.EncodeToString(id[:])
}

// fundFixtureTake supplies exact signed return material and synthetic provider
// observations. The normal coordinator call admits standing and saves recovery.
func (b *browser) fundFixtureTake(t *testing.T, trade wire.Trade, reader *tradeIndexer, fiat string, rate *market.RateQuote, batch ...bool) market.TradePayload {
	t.Helper()
	d, err := market.ReadDetails(trade)
	if err != nil {
		t.Fatal(err)
	}
	if rate == nil {
		quote, failure := b.api.exchangeRateCall(t.Context(), trade.FiatCurrency)
		if failure != nil {
			t.Fatal(failure)
		}
		rate = &quote
	}
	operation := b.fixtureTakeOperation(trade.Id)
	encoded, err := json.Marshal(rate)
	if err != nil {
		t.Fatal(err)
	}
	offer, err := json.Marshal(trade)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("node", "--import", "tsx", "--input-type=module", "-e",
		`import {takeReturnFixture} from './web/test/trade-fixture.ts';
		const [offer, actor, operation, fiat, rate, checkpoint,batch]=process.argv.slice(1);
		console.log(JSON.stringify(await takeReturnFixture(JSON.parse(offer),actor,operation,fiat,JSON.parse(rate),checkpoint,batch==="true")));`,
		string(offer), b.actor, operation, fiat, string(encoded), b.api.TradeAuthority.CheckpointScript, fmt.Sprint(len(batch) > 0 && batch[0]))
	cmd.Dir = "../../.."
	raw, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("build take return: %v: %s", err, raw)
	}
	p := market.TradePayload{Policy: trade.PolicyId, Currency: trade.FiatCurrency, Fiat: fiat, Rate: rate,
		PaymentMethod: d.PaymentMethod, PaymentMethods: d.PaymentMethods, PaymentOptions: d.PaymentOptions, LatestMatchAt: d.LatestMatchAt, PublicDuration: d.PublicDuration,
		Window: d.Window, PremiumBps: d.PremiumBps, DirectFunding: d.DirectFunding, Generation: d.Generation,
		Operation: operation, Standing: b.standingPresentation(trade.Id, "open", &market.StandingPresentation{New: true})}
	if err := json.Unmarshal(raw, &p); err != nil {
		t.Fatal(err)
	}
	reader.mu.Lock()
	reader.filterPoints = true
	for _, lock := range p.Locks {
		reader.coins = append(reader.coins, types.Vtxo{Outpoint: types.Outpoint{Txid: lock.Txid, VOut: lock.Vout},
			Script: lock.Script, Amount: uint64(lock.Value), ExpiresAt: time.Now().Add(30 * 24 * time.Hour)})
	}
	reader.mu.Unlock()
	return p
}

func (b *browser) prepareFixtureTake(t *testing.T, trade wire.Trade, payload market.TradePayload) wire.SignedTradeCommand {
	t.Helper()
	signed := signFixtureTrade(b, trade, "match", payload)
	b.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signed}, 200, nil)
	return signed
}

// Some scenarios begin after an already admitted match.
func (b *browser) seedStandingParticipation(t *testing.T, trade wire.Trade, count int) {
	t.Helper()
	d, err := market.ReadDetails(trade)
	if err != nil {
		t.Fatal(err)
	}
	key := b.standingWindowKey()
	tx, err := b.api.Store.Pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(t.Context())
	if _, err = tx.Exec(t.Context(), `INSERT INTO arket_v1.standing_windows(window_key,count) VALUES($1,$2) ON CONFLICT DO NOTHING`, key, count); err != nil {
		t.Fatal(err)
	}
	if _, err = tx.Exec(t.Context(), `INSERT INTO arket_v1.standing_window_trades(trade_id,actor,window_key,operation,writer_key) VALUES($1,$2,$3,$4,$5)`,
		trade.Id, b.actor, key, b.fixtureTakeOperation(trade.Id), market.TradeWriterKey(b.actor, trade.Id, d.Generation)); err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
}

func publishFixtureOffer(t *testing.T, maker *browser, draft wire.Trade, lock market.Lock) wire.Receipt {
	t.Helper()
	var receipt wire.Receipt
	maker.call(t, "command", tradeSigned(maker, draft, "funding", market.TradePayload{Operation: lock.Txid, Locks: []market.Lock{lock}}), 200, &receipt)
	maker.call(t, "command", tradeSigned(maker, receipt.Trade, "publish", market.TradePayload{Locks: []market.Lock{lock}}), 200, &receipt)
	return receipt
}

func fixtureRequest(api *API, author nostr.PubKey, token, operation string, input any) wire.ServiceResponse {
	if input == nil {
		input = struct{}{}
	}
	raw, _ := json.Marshal(input)
	id := randomToken()
	request := wire.ServiceRequest{Protocol: "arket.service.v1", Network: "mutinynet", Service: fixtureService.Hex(), Id: id[:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:32], Operation: wire.ServiceRequestOperation(operation), Payload: string(raw), Digest: serviceDigest(string(raw)), Reply: author.Hex(), Expires: time.Now().Unix() + 60}
	if token != "" {
		request.Session = &token
	}
	return api.serviceCall(context.Background(), request, author, fixtureService)
}
func fixtureResult(w http.ResponseWriter, r wire.ServiceResponse) {
	if r.Recovery != nil {
		w.Header().Set("Arket-Recovery-Receipt", *r.Recovery)
	}
	w.WriteHeader(r.Status)
	_, _ = w.Write([]byte(r.Payload))
}
func fixtureAPI(server *httptest.Server) *API { return server.Config.Handler.(*applicationFixture).api }
