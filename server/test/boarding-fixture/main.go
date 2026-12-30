// Test-only operator-side tree construction/aggregation through public ark-lib
// APIs. Stdio is fixture IPC, never diagnostics; no wallet private key enters it.
package main

import (
	"arket/server/internal/ark"
	"arket/server/internal/bitcoin"
	"arket/server/internal/httpapi"
	"arket/server/internal/market"
	"arket/server/internal/marketconfig"
	"arket/server/internal/store"
	apiwire "arket/server/internal/wire"
	"bufio"
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"strconv"

	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/arkade-os/arkd/pkg/ark-lib/arkfee"
	"github.com/arkade-os/arkd/pkg/ark-lib/tree"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcutil"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg"
	"github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/wire"
)

var fixtureStore *store.Store
var preflightUnavailable atomic.Bool
var fixtureDatabaseURL string
var fixtureCleanup func()
var startEscrowMonitor func()

func databaseURL() string {
	if fixtureDatabaseURL != "" {
		return fixtureDatabaseURL
	}
	return os.Getenv("ARKET_TEST_DATABASE_URL")
}

var serviceStop context.CancelFunc
var serviceRestart func() error

type request struct {
	Command                                  *apiwire.TradeCommand
	ID                                       string
	Trade                                    *apiwire.Trade
	Writer                                   *apiwire.WriterCommand
	Kind, Proof, Pubkey, SweepScript, Script string
	Address                                  string
	Endpoint, Signer, Key, WebRoot           string
	Amount                                   uint64
	Outputs                                  []tree.LeafOutput
	Renewal                                  bool
	Withdrawal                               bool
	ConnectorCount                           int
	NativeScript                             string
	NativeAmount                             int64
	FundingScript                            string
	Values                                   map[string]string
	RecoveryRelays                           []string
	ServiceRelays                            []string
	Executor                                 bool
	BitcoinDisputes                          bool
	Telegram                                 bool
	WebPush                                  bool
}
type response struct {
	Trade      *apiwire.Trade    `json:"trade,omitempty"`
	Result     json.RawMessage   `json:"result,omitempty"`
	URL        string            `json:"url,omitempty"`
	AdminURL   string            `json:"adminURL,omitempty"`
	Error      string            `json:"error,omitempty"`
	Commitment string            `json:"commitment,omitempty"`
	Tree       tree.FlatTxTree   `json:"tree,omitempty"`
	Connectors tree.FlatTxTree   `json:"connectors,omitempty"`
	Signatures map[string]string `json:"signatures,omitempty"`
	Raw        string            `json:"raw,omitempty"`
	Txid       string            `json:"txid,omitempty"`
	Pubkey     string            `json:"pubkey,omitempty"`
	Nonces     map[string]string `json:"nonces,omitempty"`
}

func main() {
	// Policy is private to this fixture process. Quotes still come from
	// the deterministic fixture, with no upstream network requests.
	if len(os.Args) == 2 {
		if _, err := marketconfig.Load(os.Args[1]); err != nil {
			panic(err)
		}
	} else if err := market.ConfigurePaymentTiming(market.EscrowReserve/3600, []apiwire.SWIFTProfile{{Currency: "EUR", Route: "Fixture EUR corridor", Hours: 120}}); err != nil {
		panic(err)
	}
	var coordinator tree.CoordinatorSession
	var serverSigner tree.SignerSession
	var serverKey *btcec.PrivateKey
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 65536), 1<<20)
	encoder := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req request
		out := response{}
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			out.Error = "invalid fixture command"
			_ = encoder.Encode(out)
			continue
		}
		switch req.Kind {
		case "telegram-start":
			// The fixture drives exactly the private update that would arrive
			// over long polling. It never contacts the real bot API.
			ctx := context.Background()
			if err := fixtureStore.TelegramUpdate(ctx, 1, 101, "start", req.Key); err != nil {
				out.Error = "could not link test chat"
				break
			}
			d, err := fixtureStore.TelegramNext(ctx)
			if err != nil || d == nil || d.ChatID != 101 || fixtureStore.TelegramResult(ctx, d.ID, "sent", 0) != nil {
				out.Error = "expected a confirmation message"
				break
			}
			out.Result, _ = json.Marshal(map[string]string{"text": d.Text})
		case "pause-ark", "resume-ark":
			preflightUnavailable.Store(req.Kind == "pause-ark")
		case "expire-sessions":
			db, err := store.Open(context.Background(), databaseURL())
			if err != nil {
				out.Error = "fixture session store unavailable"
				break
			}
			tag, err := db.Pool.Exec(context.Background(), `UPDATE arket_v1.sessions SET expires_at=now()-interval '1 second'`)
			out.Result, _ = json.Marshal(map[string]any{"expired": tag.RowsAffected()})
			db.Pool.Close()
			if err != nil {
				out.Error = "fixture session expiry failed"
			}
		case "trade":
			// Public, signed fixture state only. This memory pipe has no HTTP
			// equivalent and cannot register a production generation.
			db, err := store.Open(context.Background(), databaseURL())
			if err != nil || req.Trade == nil {
				out.Error = "fixture trade unavailable"
				break
			}
			t := req.Trade
			_, err = db.Pool.Exec(context.Background(), `INSERT INTO arket_v1.trades(id,revision,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture,details,minimum_sats,maximum_sats,maximum_fiat_minor,trade_window)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true,$11,$12,$13,$14,$15)`, t.Id, t.Revision, t.State, t.MakerRole, t.Maker, t.Taker, t.PrincipalSats, t.FiatCurrency, t.FiatMinor, t.PolicyId, t.Details, t.MinimumSats, t.MaximumSats, t.MaximumFiatMinor, t.TradeWindow)
			db.Pool.Close()
			if err != nil {
				out.Error = "fixture trade persistence failed"
			}
		case "deposit":
			address, e := btcutil.DecodeAddress(req.Address, &chaincfg.TestNet3Params)
			if e != nil {
				out.Error = "fixture address invalid"
				break
			}
			script, e := txscript.PayToAddrScript(address)
			if e != nil {
				out.Error = "fixture script invalid"
				break
			}
			tx := wire.NewMsgTx(2)
			tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Index: 1}, nil, nil))
			tx.AddTxOut(wire.NewTxOut(int64(req.Amount), script))
			var raw bytes.Buffer
			_ = tx.Serialize(&raw)
			out.Raw = hex.EncodeToString(raw.Bytes())
			out.Txid = tx.TxHash().String()
		case "expire":
			// Test-only lease control, scoped to this fresh database/account.
			if req.Writer != nil && req.Writer.Key == req.Key {
				// An idle trade writer has no operation row yet. Address its
				// exact production scope rather than pretending it expired.
				req.Key = market.WriterKey(*req.Writer)
			}
			db, err := store.Open(context.Background(), databaseURL())
			if err != nil || len(req.Key) != 64 {
				out.Error = "fixture lease control unavailable"
				break
			}
			_, err = db.Pool.Exec(context.Background(), `UPDATE arket_v1.wallet_writers SET expires_at=$2 WHERE key=$1 OR key IN (SELECT key FROM arket_v1.writer_operations WHERE account_key=$1)`, req.Key, time.Unix(0, 0))
			db.Pool.Close()
			if err != nil {
				out.Error = "fixture lease expiry failed"
			}
		case "close":
			if fixtureCleanup != nil {
				fixtureCleanup()
				fixtureCleanup = nil
			}
		case "pause-service":
			if serviceStop != nil {
				serviceStop()
			}
		case "resume-service":
			if serviceRestart == nil || serviceRestart() != nil {
				out.Error = "fixture service restart failed"
			}
		case "verify-ark-script":
			if err := bitcoin.VerifyTransaction(req.Proof, req.Values); err != nil {
				out.Error = err.Error()
			}
		case "inspect-command":
			saved, err := fixtureStore.SavedTradeCommand(context.Background(), *req.Command)
			if err != nil || saved == nil {
				out.Error = "fixture command unavailable"
			} else {
				out.Result = saved.Body
			}
		case "expire-offer":
			// Change only the listing clock. Keep the signed funding deadline,
			// scripts and revision so renewal spends the real publication deposit.
			tag, err := fixtureStore.Pool.Exec(context.Background(), `UPDATE arket_v1.trades
				SET details = regexp_replace(details,'"publicUntil":[0-9]+','"publicUntil":'||$2::bigint)
				WHERE id=$1 AND state IN ('listed','paused') AND taker IS NULL AND details::jsonb ? 'publicUntil'`, req.ID, time.Now().Unix()-1)
			if err != nil || tag.RowsAffected() != 1 {
				out.Error = "fixture listed offer unavailable"
			}
		case "monitor-escrow":
			if req.ID == "" {
				startEscrowMonitor()
				break
			}
			// Only make the test output due. The real monitor must still observe
			// the coin, verify the approval and wait for provider settlement.
			tag, err := fixtureStore.Pool.Exec(context.Background(), `UPDATE arket_v1.trades
				SET details=regexp_replace(details,'"escrowExpiresAt":[0-9]+','"escrowExpiresAt":'||$2::bigint)
				WHERE id=$1 AND state IN ('funded','payment_sent') AND details::jsonb ? 'escrowExpiresAt'`, req.ID, req.Amount)
			if err != nil || tag.RowsAffected() != 1 || startEscrowMonitor == nil {
				out.Error = "fixture payment escrow unavailable"
				break
			}
			startEscrowMonitor()
		case "inspect-trade":
			trade, err := fixtureStore.PublicTrade(context.Background(), req.ID)
			if err != nil {
				out.Error = "fixture trade unavailable"
			} else {
				out.Trade = &trade
			}
		case "recent-trades":
			// Fixture ordering only; preserve these completed journeys' exact
			// financial records while the target's recipient remains closed.
			if len(req.Values) != 10 {
				out.Error = "ten closed fixture trades required"
				break
			}
			for id := range req.Values {
				_, err := fixtureStore.Pool.Exec(context.Background(), `UPDATE arket_v1.events SET seq=nextval('arket_v1.events_seq_seq'),occurred_at=now() WHERE seq=(SELECT max(e.seq) FROM arket_v1.events e JOIN arket_v1.trades t ON e.trade_id=t.id WHERE t.id=$1 AND t.state IN ('completed','withdrawn','refunded','resolved') AND e.kind='trade_changed')`, id)
				if err != nil {
					out.Error = "fixture recent ordering failed"
					break
				}
			}
			if out.Error == "" {
				result, err := fixtureStore.RecentTrades(context.Background(), req.Key, nil)
				if err != nil {
					out.Error = "fixture recent read failed"
				} else {
					out.Result, _ = json.Marshal(result)
				}
			}
		case "serve":
			out = serve(req.Endpoint, req.Signer, req.Script, req.Key, req.WebRoot, req.RecoveryRelays, req.ServiceRelays, req.Executor, req.BitcoinDisputes, req.Telegram, req.WebPush)
		case "build":
			proof, err := psbt.NewFromRawBytes(strings.NewReader(req.Proof), true)
			if err != nil {
				out.Error = "invalid fixture proof"
				break
			}
			sweep, _ := hex.DecodeString(req.SweepScript)
			tapHash := txscript.NewBaseTapLeaf(sweep).TapHash()
			serverKey, _ = btcec.NewPrivateKey()
			serverSigner = tree.NewTreeSignerSession(serverKey)
			out.Pubkey = serverSigner.GetPublicKey()
			receivers := []tree.Leaf{{Outputs: req.Outputs, CosignersPublicKeys: []string{req.Pubkey, out.Pubkey}}}
			hasTree := len(req.Outputs) > 0
			var script []byte
			var amount int64
			if hasTree {
				script, amount, err = tree.BuildBatchOutput(receivers, tapHash[:])
			}
			if err != nil {
				out.Error = "fixture batch output failed"
				break
			}
			var connectorScript []byte
			var connectorAmount int64
			var connectorLeaves []tree.Leaf
			connCount := req.ConnectorCount

			if connCount > 0 {
				for range connCount {
					connectorLeaves = append(connectorLeaves, tree.Leaf{Outputs: []tree.LeafOutput{{Amount: 330, Script: req.FundingScript}}, CosignersPublicKeys: []string{out.Pubkey}})
				}
				connectorScript, connectorAmount, err = tree.BuildConnectorOutput(connectorLeaves)
				if err != nil {
					out.Error = "fixture connector output failed"
					break
				}
			}
			tx := wire.NewMsgTx(2)
			if req.Renewal || req.Withdrawal {
				tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Index: 77}, nil, nil))
			} else {
				for _, input := range proof.UnsignedTx.TxIn[1:] {
					tx.AddTxIn(wire.NewTxIn(&input.PreviousOutPoint, nil, nil))
				}
			}

			if hasTree {
				tx.AddTxOut(wire.NewTxOut(amount, script))
			} else if req.Withdrawal {
				// Public SDK connector graphs spend the fixed batch index 1,
				// including native-only batches with no VTXO tree at index 0.
				tx.AddTxOut(wire.NewTxOut(0, []byte{txscript.OP_RETURN}))
			}
			if len(connectorLeaves) > 0 {
				tx.AddTxOut(wire.NewTxOut(connectorAmount, connectorScript))
			}
			if req.Withdrawal {
				native, _ := hex.DecodeString(req.NativeScript)
				tx.AddTxOut(wire.NewTxOut(req.NativeAmount, native))
			}
			commitment, _ := psbt.NewFromUnsignedTx(tx)
			for i := range commitment.Inputs {
				if req.Renewal || req.Withdrawal {
					fundScript, _ := hex.DecodeString(req.FundingScript)
					internal, _ := hex.DecodeString(req.Signer[2:])
					commitment.Inputs[i] = psbt.PInput{WitnessUtxo: wire.NewTxOut(amount+connectorAmount+req.NativeAmount, fundScript), TaprootInternalKey: internal}
				} else {
					commitment.Inputs[i] = proof.Inputs[i+1]
				}
				commitment.Inputs[i].TaprootScriptSpendSig = nil
				commitment.Inputs[i].TaprootKeySpendSig = nil
				commitment.Inputs[i].FinalScriptWitness = nil
				commitment.Inputs[i].FinalScriptSig = nil
			}
			out.Commitment, _ = commitment.B64Encode()
			if len(connectorLeaves) > 0 {
				hash := tx.TxHash()
				graph, e := tree.BuildConnectorTree(wire.NewOutPoint(&hash, 1), connectorLeaves)
				if e == nil {
					graph, e = signConnectorFixture(serverKey, connectorAmount, graph)
				}
				if e != nil {
					out.Error = "fixture signed connector graph failed"
					break
				}
				out.Connectors, _ = graph.Serialize()
			}
			if !hasTree {
				break
			}
			hash := tx.TxHash()
			graph, e := tree.BuildVtxoTree(wire.NewOutPoint(&hash, 0), receivers, tapHash[:], arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 604672})
			if e != nil {
				out.Error = "fixture tree failed"
				break
			}
			coordinator, e = tree.NewTreeCoordinatorSession(tapHash[:], amount, graph)
			if e != nil {
				out.Error = "fixture aggregation failed"
				break
			}
			out.Tree, _ = graph.Serialize()
			if serverSigner.Init(tapHash[:], amount, graph) != nil {
				out.Error = "fixture server signer failed"
				break
			}
			nonces, e := serverSigner.GetNonces()
			if e != nil {
				out.Error = "fixture server nonces failed"
				break
			}
			coordinator.AddNonce(serverKey.PubKey(), nonces)
			out.Nonces = map[string]string{}
			for id, value := range nonces {
				out.Nonces[id] = hex.EncodeToString(value.PubNonce[:])
			}
		case "nonces":
			keyBytes, _ := hex.DecodeString(req.Pubkey)
			key, err := btcec.ParsePubKey(keyBytes)
			values, e := tree.NewTreeNonces(req.Values)
			if coordinator == nil || err != nil || e != nil {
				out.Error = "fixture nonces invalid"
				break
			}
			coordinator.AddNonce(key, values)
			if _, e = coordinator.AggregateNonces(); e != nil {
				out.Error = "fixture aggregate nonces invalid"
			}
			for id := range values {
				byKey := map[string]*tree.Musig2Nonce{}
				for pubkey, all := range coordinator.GetPublicNonces() {
					byKey[pubkey] = all[id]
				}
				if _, e = serverSigner.AggregateNonces(id, byKey); e != nil {
					out.Error = "fixture server nonce aggregation failed"
				}
			}
		case "signatures":
			keyBytes, _ := hex.DecodeString(req.Pubkey)
			key, err := btcec.ParsePubKey(keyBytes)
			values, e := tree.NewTreePartialSigs(req.Values)
			if coordinator == nil || err != nil || e != nil {
				out.Error = "fixture partials invalid"
				break
			}
			ban, e := coordinator.AddSignatures(key, values)
			if e != nil || ban {
				out.Error = "fixture partial verification failed"
				break
			}
			serverSignatures, e := serverSigner.Sign()
			if e != nil {
				out.Error = "fixture server signing failed"
				break
			}
			if ban, e = coordinator.AddSignatures(serverKey.PubKey(), serverSignatures); e != nil || ban {
				out.Error = "fixture server partial verification failed"
				break
			}
			graph, e := coordinator.SignTree()
			if e != nil {
				out.Error = "fixture aggregate signature failed"
				break
			}
			nodes, _ := graph.Serialize()
			out.Signatures = map[string]string{}
			for _, node := range nodes {
				packet, _ := psbt.NewFromRawBytes(strings.NewReader(node.Tx), true)
				out.Signatures[node.Txid] = hex.EncodeToString(packet.Inputs[0].TaprootKeySpendSig)
			}
		default:
			out.Error = "unknown fixture command"
		}
		_ = encoder.Encode(out)
	}
}

// The simulated operator uses the public SDK for the complete connector graph
// and fresh nonces, too. No wallet key enters this helper or signer session.
func signConnectorFixture(key *btcec.PrivateKey, amount int64, graph *tree.TxTree) (*tree.TxTree, error) {
	signer := tree.NewTreeSignerSession(key)
	if err := signer.Init(nil, amount, graph); err != nil {
		return nil, err
	}
	coordinator, err := tree.NewTreeCoordinatorSession(nil, amount, graph)
	if err != nil {
		return nil, err
	}
	nonces, err := signer.GetNonces()
	if err != nil {
		return nil, err
	}
	coordinator.AddNonce(key.PubKey(), nonces)
	aggregate, err := coordinator.AggregateNonces()
	if err != nil {
		return nil, err
	}
	signer.SetAggregatedNonces(aggregate)
	signatures, err := signer.Sign()
	if err != nil {
		return nil, err
	}
	if ban, e := coordinator.AddSignatures(key.PubKey(), signatures); e != nil {
		return nil, e
	} else if ban {
		return nil, io.ErrUnexpectedEOF
	}
	return coordinator.SignTree()
}

type fixtureTransport struct{ endpoint string }

func (f fixtureTransport) Ready(context.Context) error {
	if preflightUnavailable.Load() {
		return io.ErrUnexpectedEOF
	}
	return nil
}
func (f fixtureTransport) GetVtxos(ctx context.Context, opts ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error) {
	options, err := indexer.ApplyGetVtxosOptions(opts...)
	if err != nil {
		return nil, err
	}
	var result indexer.VtxosResponse
	err = f.call(ctx, "/fixture/vtxos", options, &result)
	return &result, err
}
func (f fixtureTransport) call(ctx context.Context, path string, data any, result any) error {
	encoded, err := json.Marshal(data)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", f.endpoint+path, bytes.NewReader(encoded))
	if err != nil {
		return err
	}
	response, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != 200 {
		return io.ErrUnexpectedEOF
	}
	return json.NewDecoder(response.Body).Decode(result)
}
func (f fixtureTransport) GetVirtualTxs(ctx context.Context, ids []string, _ ...indexer.PageOption) (*indexer.VirtualTxsResponse, error) {
	var result indexer.VirtualTxsResponse
	err := f.call(ctx, "/fixture/virtual", map[string]any{"ids": ids}, &result)
	return &result, err
}

type fixtureArkTx struct {
	ArkTxid             string   `json:"arkTxid"`
	FinalArkTx          string   `json:"finalArkTx"`
	SignedCheckpointTxs []string `json:"signedCheckpointTxs"`
}

func (f fixtureTransport) SubmitTx(ctx context.Context, tx string, cps []string) (string, string, []string, error) {
	var result fixtureArkTx
	err := f.call(ctx, "/v1/tx/submit", map[string]any{"signedArkTx": tx, "checkpointTxs": cps}, &result)
	return result.ArkTxid, result.FinalArkTx, result.SignedCheckpointTxs, err
}
func (f fixtureTransport) FinalizeTx(ctx context.Context, id string, cps []string) error {
	var result struct{}
	return f.call(ctx, "/v1/tx/finalize", map[string]any{"arkTxid": id, "finalCheckpointTxs": cps}, &result)
}
func (f fixtureTransport) pending(ctx context.Context, proof string) ([]fixtureArkTx, error) {
	var result struct {
		Pending []fixtureArkTx `json:"pendingTxs"`
	}
	err := f.call(ctx, "/v1/txs/pending", map[string]any{"proof": proof, "message": `{"type":"get-pending-tx","expire_at":0}`}, &result)
	return result.Pending, err
}
func (f fixtureTransport) PendingOffchainTx(ctx context.Context, id, proof string) (string, []string, error) {
	pending, err := f.pending(ctx, proof)
	if err != nil || len(pending) == 0 {
		return "", nil, err
	}
	if len(pending) != 1 || pending[0].ArkTxid != id {
		return "", nil, ark.ErrPendingInput
	}
	if pending[0].FinalArkTx == "" || len(pending[0].SignedCheckpointTxs) == 0 {
		return "", nil, io.ErrUnexpectedEOF
	}
	return pending[0].FinalArkTx, pending[0].SignedCheckpointTxs, nil
}
func (f fixtureTransport) HasPending(ctx context.Context, proof string) (bool, error) {
	pending, err := f.pending(ctx, proof)
	return len(pending) > 0, err
}
func (f fixtureTransport) GetInfo(ctx context.Context) (*client.Info, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", f.endpoint+"/v1/info", nil)
	if err != nil {
		return nil, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var info struct {
		SignerPubkey   string `json:"signerPubkey"`
		ForfeitPubkey  string `json:"forfeitPubkey"`
		ForfeitAddress string `json:"forfeitAddress"`
		Network        string `json:"network"`
		Fees           struct {
			IntentFee struct {
				OffchainInput  string `json:"offchainInput"`
				OffchainOutput string `json:"offchainOutput"`
				OnchainInput   string `json:"onchainInput"`
				OnchainOutput  string `json:"onchainOutput"`
			} `json:"intentFee"`
		} `json:"fees"`
	}
	if err := json.NewDecoder(res.Body).Decode(&info); err != nil {
		return nil, err
	}
	fees := info.Fees.IntentFee
	return &client.Info{
		SignerPubKey:   info.SignerPubkey,
		ForfeitPubKey:  info.ForfeitPubkey,
		ForfeitAddress: info.ForfeitAddress,
		Network:        info.Network,
		Fees: types.FeeInfo{IntentFees: arkfee.Config{
			IntentOffchainInputProgram:  fees.OffchainInput,
			IntentOffchainOutputProgram: fees.OffchainOutput,
			IntentOnchainInputProgram:   fees.OnchainInput,
			IntentOnchainOutputProgram:  fees.OnchainOutput,
		}},
	}, nil
}
func (f fixtureTransport) RegisterIntent(ctx context.Context, proof, message string) (string, error) {
	var res struct {
		IntentID string `json:"intentId"`
	}
	err := f.call(ctx, "/v1/batch/registerIntent", map[string]any{"intent": map[string]any{"proof": proof, "message": message}}, &res)
	return res.IntentID, err
}
func (f fixtureTransport) ConfirmRegistration(ctx context.Context, intentID string) error {
	var res struct{}
	return f.call(ctx, "/v1/batch/ack", map[string]any{"intentId": intentID}, &res)
}
func (f fixtureTransport) SubmitTreeNonces(ctx context.Context, batchId, cosignerPubkey string, nonces tree.TreeNonces) error {
	var res struct{}
	return f.call(ctx, "/v1/batch/tree/submitNonces", map[string]any{"batchId": batchId, "pubkey": cosignerPubkey, "treeNonces": nonces.ToMap()}, &res)
}
func (f fixtureTransport) SubmitTreeSignatures(ctx context.Context, batchId, cosignerPubkey string, signatures tree.TreePartialSigs) error {
	sigs, err := signatures.ToMap()
	if err != nil {
		return err
	}
	var res struct{}
	return f.call(ctx, "/v1/batch/tree/submitSignatures", map[string]any{"batchId": batchId, "pubkey": cosignerPubkey, "treeSignatures": sigs}, &res)
}
func (f fixtureTransport) SubmitSignedForfeitTxs(ctx context.Context, signedForfeitTxs []string, signedCommitmentTx string) error {
	var res struct{}
	return f.call(ctx, "/v1/batch/submitForfeitTxs", map[string]any{"signedForfeitTxs": signedForfeitTxs, "signedCommitmentTx": signedCommitmentTx}, &res)
}
func (f fixtureTransport) GetEventStream(ctx context.Context, topics []string) (<-chan client.BatchEventChannel, func(), error) {
	q := url.Values{}
	for _, topic := range topics {
		q.Add("topics", topic)
	}
	req, err := http.NewRequestWithContext(ctx, "GET", f.endpoint+"/v1/batch/events?"+q.Encode(), nil)
	if err != nil {
		return nil, nil, err
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, nil, err
	}
	ch := make(chan client.BatchEventChannel, 64)
	started := make(chan struct{})
	var startedOnce bool
	go func() {
		defer close(ch)
		defer res.Body.Close()
		scanner := bufio.NewScanner(res.Body)
		scanner.Buffer(make([]byte, 65536), 1<<20)
		for scanner.Scan() {
			line := scanner.Text()
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var raw struct {
				StreamStarted *struct {
					ID string `json:"id"`
				} `json:"streamStarted"`
				BatchStarted *struct {
					ID             string   `json:"id"`
					IntentIdHashes []string `json:"intentIdHashes"`
					BatchExpiry    string   `json:"batchExpiry"`
				} `json:"batchStarted"`
				TreeTx *struct {
					ID         string            `json:"id"`
					Topic      []string          `json:"topic"`
					BatchIndex int32             `json:"batchIndex"`
					Txid       string            `json:"txid"`
					Tx         string            `json:"tx"`
					Children   map[uint32]string `json:"children"`
				} `json:"treeTx"`
				TreeSigningStarted *struct {
					ID                   string   `json:"id"`
					CosignersPubkeys     []string `json:"cosignersPubkeys"`
					UnsignedCommitmentTx string   `json:"unsignedCommitmentTx"`
				} `json:"treeSigningStarted"`
				TreeNonces *struct {
					ID     string            `json:"id"`
					Topic  []string          `json:"topic"`
					Txid   string            `json:"txid"`
					Nonces map[string]string `json:"nonces"`
				} `json:"treeNonces"`
				TreeSignature *struct {
					ID         string   `json:"id"`
					Topic      []string `json:"topic"`
					BatchIndex int32    `json:"batchIndex"`
					Txid       string   `json:"txid"`
					Signature  string   `json:"signature"`
				} `json:"treeSignature"`
				BatchFinalization *struct {
					ID           string `json:"id"`
					CommitmentTx string `json:"commitmentTx"`
				} `json:"batchFinalization"`
				BatchFinalized *struct {
					ID             string `json:"id"`
					CommitmentTxid string `json:"commitmentTxid"`
				} `json:"batchFinalized"`
			}
			if json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &raw) != nil {
				continue
			}
			if raw.StreamStarted != nil {
				if !startedOnce {
					startedOnce = true
					close(started)
				}
				ch <- client.BatchEventChannel{Event: client.StreamStartedEvent{Id: raw.StreamStarted.ID}}
			}
			if raw.BatchStarted != nil {
				exp, _ := strconv.ParseInt(raw.BatchStarted.BatchExpiry, 10, 64)
				ch <- client.BatchEventChannel{Event: client.BatchStartedEvent{Id: raw.BatchStarted.ID, HashedIntentIds: raw.BatchStarted.IntentIdHashes, BatchExpiry: exp}}
			}
			if raw.TreeTx != nil {
				ch <- client.BatchEventChannel{Event: client.TreeTxEvent{Id: raw.TreeTx.ID, Topic: raw.TreeTx.Topic, BatchIndex: raw.TreeTx.BatchIndex, Node: tree.TxTreeNode{Txid: raw.TreeTx.Txid, Tx: raw.TreeTx.Tx, Children: raw.TreeTx.Children}}}
			}
			if raw.TreeSigningStarted != nil {
				ch <- client.BatchEventChannel{Event: client.TreeSigningStartedEvent{Id: raw.TreeSigningStarted.ID, CosignersPubkeys: raw.TreeSigningStarted.CosignersPubkeys, UnsignedCommitmentTx: raw.TreeSigningStarted.UnsignedCommitmentTx}}
			}
			if raw.TreeNonces != nil {
				parsed, err := tree.NewTreeNonces(raw.TreeNonces.Nonces)
				if err == nil {
					ch <- client.BatchEventChannel{Event: client.TreeNoncesEvent{Id: raw.TreeNonces.ID, Topic: raw.TreeNonces.Topic, Txid: raw.TreeNonces.Txid, Nonces: parsed}}
				}
			}
			if raw.TreeSignature != nil {
				ch <- client.BatchEventChannel{Event: client.TreeSignatureEvent{Id: raw.TreeSignature.ID, Topic: raw.TreeSignature.Topic, BatchIndex: raw.TreeSignature.BatchIndex, Txid: raw.TreeSignature.Txid, Signature: raw.TreeSignature.Signature}}
			}
			if raw.BatchFinalization != nil {
				ch <- client.BatchEventChannel{Event: client.BatchFinalizationEvent{Id: raw.BatchFinalization.ID, Tx: raw.BatchFinalization.CommitmentTx}}
			}
			if raw.BatchFinalized != nil {
				ch <- client.BatchEventChannel{Event: client.BatchFinalizedEvent{Id: raw.BatchFinalized.ID, Txid: raw.BatchFinalized.CommitmentTxid}}
			}
		}
		if !startedOnce {
			close(started)
		}
	}()
	<-started
	return ch, func() { _ = res.Body.Close() }, nil
}
func (f fixtureTransport) RefreshDispute(ctx context.Context, cosigner *btcec.PrivateKey, proof, message string, forfeits []string, coins []types.Vtxo, checkpoints ark.RefreshCheckpoints) (string, string, error) {
	return ark.RefreshEscrowBatch(ctx, f, cosigner, proof, message, forfeits, coins, checkpoints)
}

func (f fixtureTransport) CheckSponsoredRenewalFee(ctx context.Context, proof *psbt.Packet, coins []types.Vtxo, fee int64, rotation *ark.SignerRotation) error {
	return ark.CheckSponsoredRenewalFee(ctx, f, proof, coins, fee, rotation)
}
func serve(endpoint, signer, checkpointScript, key, webRoot string, recoveryRelays, serviceRelays []string, executor, bitcoinDisputes, telegramEnabled, pushEnabled bool) response {
	target, err := url.Parse(endpoint)
	if err != nil || target.Scheme != "http" || target.Hostname() != "127.0.0.1" {
		return response{Error: "fixture requires a loopback operator"}
	}
	ctx, stop := context.WithCancel(context.Background())
	base := os.Getenv("ARKET_TEST_DATABASE_URL")
	admin, err := store.Open(ctx, base)
	if err != nil {
		stop()
		return response{Error: "fixture database unavailable"}
	}
	suffix := make([]byte, 8)
	if _, err = rand.Read(suffix); err != nil {
		admin.Pool.Close()
		stop()
		return response{Error: "fixture database unavailable"}
	}
	name := "arket_fixture_" + hex.EncodeToString(suffix)
	if _, err = admin.Pool.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		admin.Pool.Close()
		stop()
		return response{Error: "fixture database unavailable"}
	}
	parsed, _ := url.Parse(base)
	parsed.Path = "/" + name
	fixtureDatabaseURL = parsed.String()
	db, err := store.Open(ctx, fixtureDatabaseURL)
	fixtureCleanup = func() {
		stop()
		if serviceStop != nil {
			serviceStop()
		}
		if db != nil {
			db.Pool.Close()
		}
		admin.Pool.Exec(context.Background(), "DROP DATABASE "+name+" WITH (FORCE)")
		admin.Pool.Close()
	}

	if err != nil {
		return response{Error: "fixture database unavailable"}
	}
	if descriptor := os.Getenv("ARKET_FIXTURE_TREASURY"); descriptor != "" {
		db.Treasury, err = market.ParseTreasury(descriptor)
		if err != nil {
			return response{Error: "invalid fixture treasury"}
		}
	}
	fixtureStore = db
	if db.InitializeSchema(ctx) != nil {
		return response{Error: "fixture schema unavailable"}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return response{Error: "fixture port unavailable"}
	}
	context.AfterFunc(ctx, func() { _ = listener.Close() })
	adminListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return response{Error: "fixture admin port unavailable"}
	}
	context.AfterFunc(ctx, func() { _ = adminListener.Close() })
	origin := "http://" + listener.Addr().String()
	adminOrigin := "http://" + adminListener.Addr().String()
	transport := fixtureTransport{endpoint}
	// The isolated fixture may shift its business clock so a test can obtain a
	// genuinely signed, already-elapsed payment window.
	var clockOffset int64
	if raw := os.Getenv("ARKET_FIXTURE_CLOCK_OFFSET"); raw != "" {
		clockOffset, _ = strconv.ParseInt(raw, 10, 64)
	}
	api := &httpapi.API{Store: db, Hub: &httpapi.Hub{}, Fixture: true, BitcoinDisputesAcceptance: bitcoinDisputes, FixtureOnlyClockOffset: clockOffset, Offchain: transport, Ark: &ark.Observer{Indexer: transport},
		WalletNetwork: &apiwire.WalletNetwork{Signer: signer, ArkURL: origin + "/ark", BitcoinURL: origin + "/bitcoin/api", BoardingEnabled: true, LightningEnabled: true, Fixture: true}}
	if telegramEnabled {
		api.TelegramUsername = func() string { return "ArketFixtureBot" }
	}
	if pushEnabled {
		// Exercise registration with a disposable application public key.
		// The fixture never starts a sender or contacts any push provider.
		vapid, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			return response{Error: "fixture browser alert key unavailable"}
		}
		api.WebPushPublicKey = base64.RawURLEncoding.EncodeToString(vapid.PublicKey().Bytes())
		if db.InitializeWebPush(ctx, api.WebPushPublicKey) != nil {
			return response{Error: "fixture browser alert storage unavailable"}
		}
	}
	if executor {
		url := origin + "/executor"
		api.WalletNetwork.ExecutorURL = &url
	}
	if len(recoveryRelays) > 0 {
		api.WalletNetwork.RecoveryRelays = &recoveryRelays
	}
	keyBytes, err := hex.DecodeString(key)
	if err != nil {
		return response{Error: "fixture arbiter unavailable"}
	}
	authority, err := market.AuthorityFromKey(keyBytes)
	clear(keyBytes)
	if err != nil {
		return response{Error: "fixture arbiter unavailable"}
	}
	api.TradeAuthority = authority
	// One issuer key stands in for every count: ephemeral test servers pay one
	// keygen instead of ten, and count binding is not under hostile test there.
	api.Standing, err = market.SingleStandingAuthority()
	if err != nil {
		return response{Error: "fixture standing issuer unavailable"}
	}
	if len(serviceRelays) > 0 {
		serviceRestart = func() error {
			if serviceStop != nil {
				serviceStop()
			}
			run, stop := context.WithCancel(ctx)
			serviceStop = stop
			file, err := os.CreateTemp("", "arket-fixture-service-key-")
			if err != nil {
				return err
			}
			path := file.Name()
			defer os.Remove(path)
			raw, err := hex.DecodeString(key)
			if err == nil {
				_, err = file.Write(raw)
			}
			clear(raw)
			file.Close()
			if err != nil {
				return err
			}
			_, err = api.StartServiceChannel(run, path, serviceRelays)
			return err
		}
		if serviceRestart() != nil {
			return response{Error: "fixture service unavailable"}
		}
	}

	api.Bitcoin = &bitcoin.Observer{URL: endpoint + "/api"}
	// The regtest miner confirms on demand. Recheck those real blocks promptly.
	go api.MonitorBitcoinHandoffs(ctx, 250*time.Millisecond, time.Second)
	authority.CheckpointScript = checkpointScript
	startEscrowMonitor = sync.OnceFunc(func() {
		monitor := api
		if clockOffset < 0 {
			// Backdate the signed match, not the watcher. The timeout and
			// its two independent spends must all see the same current time.
			monitor = &httpapi.API{Store: db, Hub: api.Hub, Fixture: true, Offchain: transport,
				Ark: api.Ark, TradeAuthority: authority, WalletNetwork: api.WalletNetwork, Service: api.Service}
		}
		go monitor.MonitorEscrow(ctx)
	})
	go api.Hub.Listen(ctx, fixtureDatabaseURL)
	mux := http.NewServeMux()
	for _, prefix := range []string{"/ark", "/bitcoin"} {
		proxy := httputil.NewSingleHostReverseProxy(target)
		mux.Handle(prefix+"/", http.StripPrefix(prefix, proxy))
	}
	if webRoot == "" {
		webRoot = "web/dist"
	}
	api.Origin = origin
	api.AdminKey = authority.PublicKey
	api.AdminWebDir = webRoot
	frontend := http.FileServer(http.Dir(webRoot))
	mux.Handle("/", api.Handler(frontend))
	go http.Serve(listener, mux)
	go http.Serve(adminListener, api.AdminHandler(adminOrigin, frontend))
	return response{URL: origin, AdminURL: adminOrigin}
}
