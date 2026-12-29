package ark

import (
	"arket/server/internal/deployment"
	"arket/server/test/walletfixture"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/arkade-os/arkd/pkg/ark-lib/arkfee"
	"os/exec"
	"strings"
	"testing"
	"time"

	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/tree"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	"github.com/arkade-os/arkd/pkg/client-lib/indexer"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
	"github.com/btcsuite/btcd/wire"
)

type fixtureIndexer struct {
	result *indexer.VtxosResponse
	calls  int
	txs    []string
}

func (f *fixtureIndexer) GetVtxos(context.Context, ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error) {
	f.calls++
	return f.result, nil
}

func (f *fixtureIndexer) GetVirtualTxs(context.Context, []string, ...indexer.PageOption) (*indexer.VirtualTxsResponse, error) {
	return &indexer.VirtualTxsResponse{Txs: f.txs}, nil
}

// Neither read can finish until both have started. The observer's own
// deadline bounds a regression without relying on a latency threshold.
type payoutIndexer struct {
	*fixtureIndexer
	virtual, outputs chan struct{}
}

func (f *payoutIndexer) GetVirtualTxs(ctx context.Context, ids []string, opts ...indexer.PageOption) (*indexer.VirtualTxsResponse, error) {
	close(f.virtual)
	select {
	case <-f.outputs:
		return f.fixtureIndexer.GetVirtualTxs(ctx, ids, opts...)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (f *payoutIndexer) GetVtxos(ctx context.Context, opts ...indexer.GetVtxosOption) (*indexer.VtxosResponse, error) {
	close(f.outputs)
	select {
	case <-f.virtual:
		return f.fixtureIndexer.GetVtxos(ctx, opts...)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestFundingObservationCoversSellerPairingInputs(t *testing.T) {
	const size = 100
	reader := &fixtureIndexer{result: &indexer.VtxosResponse{}}
	observer := &Observer{Indexer: reader}
	var outputs []FundingOutput
	for i := range size {
		point := types.Outpoint{Txid: strings.Repeat("a1", 32), VOut: uint32(i)}
		amount := uint64(i + 5000)
		outputs = append(outputs, FundingOutput{Outpoint: point, Amount: amount, Script: "fixture"})
		reader.result.Vtxos = append(reader.result.Vtxos, types.Vtxo{Outpoint: point, Amount: amount, Script: "fixture"})
	}
	snapshot, err := observer.FundingSnapshot(t.Context(), outputs)
	if err != nil || len(snapshot) != size {
		t.Fatal("expected one complete observation", len(snapshot), err)
	}
	if coins, err := ExactFundingGroup(snapshot, outputs); err != nil || len(coins) != size {
		t.Fatal("expected every exact input", err)
	}
	for _, invalid := range [][]FundingOutput{nil, {outputs[0], outputs[0]}, append(outputs, FundingOutput{})} {
		if _, err := observer.FundingSnapshot(t.Context(), invalid); err == nil || reader.calls != 1 {
			t.Fatal("invalid observation reached the provider")
		}
		if _, err := ExactFundingGroup(snapshot, invalid); err == nil {
			t.Fatal("invalid input group accepted")
		}
	}
	delete(snapshot, outputs[size-1].Outpoint)
	if _, err := ExactFundingGroup(snapshot, outputs); err == nil {
		t.Fatal("accepted missing seller wallet input")
	}
}

func TestCompletionRequiresEveryExactArkOutput(t *testing.T) {
	script, _ := hex.DecodeString("5120" + "0101010101010101010101010101010101010101010101010101010101010101")
	cp := wire.NewMsgTx(3)
	cp.AddTxIn(wire.NewTxIn(&wire.OutPoint{Index: 3}, nil, nil))
	cp.AddTxOut(wire.NewTxOut(36277, script))
	checkpoint, _ := psbt.NewFromUnsignedTx(cp)
	rawCheckpoint, _ := checkpoint.B64Encode()
	tx := wire.NewMsgTx(3)
	tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Hash: cp.TxHash()}, nil, nil))
	tx.AddTxOut(wire.NewTxOut(12000, script))
	tx.AddTxOut(wire.NewTxOut(24000, script))
	tx.AddTxOut(wire.NewTxOut(277, append([]byte{0x6a, 0x20}, script[2:]...))) // SDK-parked change
	tx.AddTxOut(wire.NewTxOut(0, []byte{0x51, 0x02, 0x4e, 0x73}))
	packet, _ := psbt.NewFromUnsignedTx(tx)
	encoded, _ := packet.B64Encode()
	id := tx.TxHash().String()
	coin := func(vout uint32, amount uint64) types.Vtxo {
		return types.Vtxo{Outpoint: types.Outpoint{Txid: id, VOut: vout}, Amount: amount, Script: hex.EncodeToString(script)}
	}
	f := &fixtureIndexer{result: &indexer.VtxosResponse{}, txs: []string{encoded}}
	o := &Observer{Indexer: f}
	check := func(want bool) {
		t.Helper()
		got, err := o.Completed(context.Background(), id)
		if err != nil || got != want {
			t.Fatal(got, err)
		}
		parallel := Observer{Indexer: &payoutIndexer{f, make(chan struct{}), make(chan struct{})}}
		if got, err := parallel.CompletedPayout(t.Context(), id, tx); err != nil || got != want {
			t.Fatal("approved payout", got, err)
		}
	}
	check(false)
	f.result.Vtxos = []types.Vtxo{coin(0, 12000)}
	check(false)
	f.result.Vtxos = append(f.result.Vtxos, coin(1, 24000))
	check(true)
	for _, evidence := range [][]string{nil, {rawCheckpoint}} {
		f.txs = evidence
		if got, err := o.CompletedPayout(t.Context(), id, tx); got || err == nil {
			t.Fatal("outputs alone completed the payout")
		}
	}
	spent := types.Vtxo{Outpoint: types.Outpoint{Txid: cp.TxIn[0].PreviousOutPoint.Hash.String(), VOut: 3}, Spent: true, SpentBy: cp.TxID(), ArkTxid: id}
	f.txs = []string{rawCheckpoint, encoded}
	if ok, err := o.CompletedSpend(t.Context(), spent); !ok || err != nil {
		t.Fatal("missing checkpoint spend", err)
	}
	spent.VOut++
	if ok, _ := o.CompletedSpend(t.Context(), spent); ok {
		t.Fatal("unrelated completed payment accepted as a conflicting spend")
	}
	f.txs = []string{encoded}
	// PSBT metadata grows after provider signing without changing the txid.
	packet.Unknowns = []*psbt.Unknown{{Key: []byte{0xce}, Value: make([]byte, 49_000)}}
	large, err := packet.B64Encode()
	if err != nil || len(large) <= 60_000 || len(large) > MaxFinancialPSBTChars {
		t.Fatalf("large observation fixture is invalid: %d bytes, %v", len(large), err)
	}
	f.txs[0] = large
	check(true)
	f.result.Vtxos[0].Spent = true
	check(true) // Terminal evidence survives a later spend.
	f.result.Vtxos[1].Amount--
	if got, err := o.CompletedPayout(t.Context(), id, tx); got || err == nil {
		t.Fatal("virtual transaction alone completed the payout")
	}
	if _, err := o.Completed(context.Background(), id); err == nil {
		t.Fatal("altered amount accepted")
	}
	f.result.Vtxos[1] = coin(0, 12000)
	if _, err := o.Completed(context.Background(), id); err == nil {
		t.Fatal("duplicate output accepted")
	}
	f.result.Vtxos[1] = coin(1, 24000)
	f.result.Page = &indexer.PageResponse{Current: 1, Total: 2}
	if _, err := o.Completed(context.Background(), id); err == nil {
		t.Fatal("partial page accepted")
	}
	before := f.calls
	if _, err := o.Completed(context.Background(), "00"); err == nil || f.calls != before {
		t.Fatal("wrong transaction identity reached reader")
	}
	if _, err := o.CompletedPayout(t.Context(), id, cp); err == nil || f.calls != before {
		t.Fatal("wrong approved transaction reached reader")
	}
}

func TestCompletionRejectsUnsupportedPositiveOpReturn(t *testing.T) {
	for _, output := range []*wire.TxOut{
		wire.NewTxOut(330, append([]byte{0x6a, 0x20}, make([]byte, 32)...)),
		wire.NewTxOut(277, append([]byte{0x6a, 0x1f}, make([]byte, 31)...)),
		wire.NewTxOut(277, append([]byte{0x6a, 0x20}, make([]byte, 33)...)),
	} {
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
		tx.AddTxOut(wire.NewTxOut(12000, append([]byte{0x51, 0x20}, make([]byte, 32)...)))
		tx.AddTxOut(output)
		packet, _ := psbt.NewFromUnsignedTx(tx)
		encoded, _ := packet.B64Encode()
		f := &fixtureIndexer{txs: []string{encoded}}
		o := &Observer{Indexer: f}
		if got, err := o.Completed(context.Background(), tx.TxHash().String()); got || err == nil || f.calls != 0 {
			t.Fatal("unsupported output reached the indexer", got, err, f.calls)
		}
	}
}

func TestNativeWithdrawalRequiresExactInputRetirement(t *testing.T) {
	script := append([]byte{0x51, 0x20}, make([]byte, 32)...)
	tx := wire.NewMsgTx(2)
	tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
	point := wire.OutPoint{Index: 1}
	point.Hash[0] = 1
	tx.AddTxIn(wire.NewTxIn(&point, nil, nil))
	tx.AddTxOut(wire.NewTxOut(20000, script))
	proof, _ := psbt.NewFromUnsignedTx(tx)
	proof.Inputs[1].WitnessUtxo = wire.NewTxOut(42000, script)
	f := &fixtureIndexer{result: &indexer.VtxosResponse{}}
	o := &Observer{Indexer: f}
	id := strings.Repeat("02", 32)
	check := func(want bool) {
		t.Helper()
		got, err := o.BatchInputsRetired(context.Background(), id, proof)
		if err != nil || got != want {
			t.Fatal(got, err)
		}
	}
	check(false)
	coin := types.Vtxo{Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: 1}, Amount: 42000, Script: hex.EncodeToString(script)}
	f.result.Vtxos = []types.Vtxo{coin}
	check(false)
	f.result.Vtxos[0].SettledBy = "another batch"
	check(false)
	f.result.Vtxos[0].SettledBy = id
	check(true)
	f.result.Vtxos[0].Amount--
	if _, err := o.BatchInputsRetired(context.Background(), id, proof); err == nil {
		t.Fatal("altered amount accepted")
	}
	f.result.Vtxos = []types.Vtxo{coin, coin}
	if _, err := o.BatchInputsRetired(context.Background(), id, proof); err == nil {
		t.Fatal("duplicate accepted")
	}
	f.result.Vtxos = []types.Vtxo{coin}
	f.result.Page = &indexer.PageResponse{Current: 1, Total: 2}
	if _, err := o.BatchInputsRetired(context.Background(), id, proof); err == nil {
		t.Fatal("partial page accepted")
	}
}

func TestEscrowBatchSigningPath(t *testing.T) {
	script := append([]byte{txscript.OP_1, txscript.OP_DATA_32}, make([]byte, 32)...)
	output := wire.NewTxOut(5000, script)
	want := []*wire.TxOut{output}
	node := func() *tree.TxTree {
		tx := wire.NewMsgTx(3)
		tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
		tx.AddTxOut(output)
		tx.AddTxOut(txutils.AnchorOutput())
		packet, err := psbt.NewFromUnsignedTx(tx)
		if err != nil {
			t.Fatal(err)
		}
		return &tree.TxTree{Root: packet}
	}
	for _, scenario := range []string{"shared parent", "extra branch", "delayed leaf", "parent locktime", "parent anchor", "wrong script class"} {
		parent, leaf := node(), node()
		tx := parent.Root.UnsignedTx
		tx.TxOut = []*wire.TxOut{output, output, txutils.AnchorOutput()}
		parent.Children = map[uint32]*tree.TxTree{0: leaf}
		switch scenario {
		case "extra branch":
			parent.Children[1] = node()
		case "delayed leaf":
			leaf.Root.UnsignedTx.TxIn[0].Sequence = 1
		case "parent locktime":
			tx.LockTime = 1
		case "parent anchor":
			tx.TxOut[2].Value = 1
		case "wrong script class":
			tx.TxOut[0] = wire.NewTxOut(output.Value, append([]byte{txscript.OP_0}, script[1:]...))
		}
		id, err := escrowBatchLeaf(parent, want)
		if scenario == "shared parent" {
			if err != nil || id != leaf.Root.UnsignedTx.TxID() {
				t.Fatal("valid path rejected", err)
			}
		} else if err == nil {
			t.Errorf("accepted %s", scenario)
		}
	}
}

type mockBatchClient struct {
	client.Client
	info             *client.Info
	forfeitPub       *btcec.PublicKey
	eventsCapPub     string
	serverKey        *btcec.PrivateKey
	serverSigner     tree.SignerSession
	coordinator      tree.CoordinatorSession
	commitment       *psbt.Packet
	vtxoTree         *tree.TxTree
	connectorTree    *tree.TxTree
	events           chan client.BatchEventChannel
	submittedForf    []string
	swept            []bool
	wrongOutput      bool
	nonceSubmissions int
	confirmations    int
	registrations    int
	dropOnConfirm    bool
	shortLifetime    bool
}

func (m *mockBatchClient) GetInfo(context.Context) (*client.Info, error) {
	return m.info, nil
}
func (m *mockBatchClient) GetEventStream(context.Context, []string) (<-chan client.BatchEventChannel, func(), error) {
	return m.events, func() {}, nil
}
func (m *mockBatchClient) RegisterIntent(_ context.Context, proof, _ string) (string, error) {
	m.registrations++
	ptx, err := psbt.NewFromRawBytes(strings.NewReader(proof), true)
	if err != nil {
		return "", err
	}
	cosignerPub := m.eventsCapPub
	var leafOutputs []tree.LeafOutput
	for _, out := range ptx.UnsignedTx.TxOut {
		leafOutputs = append(leafOutputs, tree.LeafOutput{Amount: uint64(out.Value), Script: hex.EncodeToString(out.PkScript)})
	}
	if m.wrongOutput {
		leafOutputs[len(leafOutputs)-1].Amount++
	}
	m.serverKey, _ = btcec.NewPrivateKey()
	m.serverSigner = tree.NewTreeSignerSession(m.serverKey)
	receivers := []tree.Leaf{{Outputs: leafOutputs, CosignersPublicKeys: []string{cosignerPub, m.serverSigner.GetPublicKey()}}}
	sweepClosure := script.CSVMultisigClosure{
		MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{m.forfeitPub}},
		Locktime:        arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 604672},
	}
	sweepScript, _ := sweepClosure.Script()
	tapHash := txscript.NewBaseTapLeaf(sweepScript).TapHash()
	batchScript, batchAmount, err := tree.BuildBatchOutput(receivers, tapHash[:])
	if err != nil {
		return "", err
	}
	var connLeaves []tree.Leaf
	for _, s := range m.swept {
		if !s {
			connLeaves = append(connLeaves, tree.Leaf{Outputs: []tree.LeafOutput{{Amount: 330, Script: hex.EncodeToString(batchScript)}}, CosignersPublicKeys: []string{m.serverSigner.GetPublicKey()}})
		}
	}
	tx := wire.NewMsgTx(2)
	tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{Index: 1}, nil, nil))
	tx.AddTxOut(wire.NewTxOut(batchAmount, batchScript))
	var connAmount int64
	if len(connLeaves) > 0 {
		connScript, cAmt, e := tree.BuildConnectorOutput(connLeaves)
		if e != nil {
			return "", e
		}
		connAmount = cAmt
		tx.AddTxOut(wire.NewTxOut(connAmount, connScript))
	}
	m.commitment, _ = psbt.NewFromUnsignedTx(tx)
	m.commitment.Inputs[0] = psbt.PInput{WitnessUtxo: wire.NewTxOut(batchAmount+connAmount, batchScript)}
	hash := tx.TxHash()
	m.vtxoTree, err = tree.BuildVtxoTree(wire.NewOutPoint(&hash, 0), receivers, tapHash[:], arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 604672})
	if err != nil {
		return "", err
	}
	if len(connLeaves) > 0 {
		m.connectorTree, err = tree.BuildConnectorTree(wire.NewOutPoint(&hash, 1), connLeaves)
		if err != nil {
			return "", err
		}
		cSigner := tree.NewTreeSignerSession(m.serverKey)
		_ = cSigner.Init(nil, connAmount, m.connectorTree)
		cCoord, _ := tree.NewTreeCoordinatorSession(nil, connAmount, m.connectorTree)
		cNonces, _ := cSigner.GetNonces()
		cCoord.AddNonce(m.serverKey.PubKey(), cNonces)
		cAgg, _ := cCoord.AggregateNonces()
		cSigner.SetAggregatedNonces(cAgg)
		cSigs, _ := cSigner.Sign()
		_, _ = cCoord.AddSignatures(m.serverKey.PubKey(), cSigs)
		m.connectorTree, _ = cCoord.SignTree()
	}
	m.coordinator, err = tree.NewTreeCoordinatorSession(tapHash[:], batchAmount, m.vtxoTree)
	if err != nil {
		return "", err
	}
	_ = m.serverSigner.Init(tapHash[:], batchAmount, m.vtxoTree)
	sNonces, _ := m.serverSigner.GetNonces()
	m.coordinator.AddNonce(m.serverKey.PubKey(), sNonces)
	id := ptx.UnsignedTx.TxHash().String()
	m.announceRegistration(id)
	return id, nil
}
func (m *mockBatchClient) announceRegistration(id string) {
	h := sha256.Sum256([]byte(id))
	event := client.BatchStartedEvent{Id: "batch-1", HashedIntentIds: []string{hex.EncodeToString(h[:])}, BatchExpiry: 604672}
	if m.shortLifetime {
		event.BatchExpiry = 86400 - 384 // whole 512-second units, less than 48 hours
	}
	m.events <- client.BatchEventChannel{Event: event}
}
func (m *mockBatchClient) ConfirmRegistration(_ context.Context, _ string) error {
	m.confirmations++
	if m.dropOnConfirm {
		close(m.events)
		return nil
	}
	nodes, _ := m.vtxoTree.Serialize()
	for _, n := range nodes {
		m.events <- client.BatchEventChannel{Event: client.TreeTxEvent{Id: "batch-1", BatchIndex: 0, Node: n}}
	}
	if m.connectorTree != nil {
		cNodes, _ := m.connectorTree.Serialize()
		for _, n := range cNodes {
			m.events <- client.BatchEventChannel{Event: client.TreeTxEvent{Id: "batch-1", BatchIndex: 1, Node: n}}
		}
	}
	b64, _ := m.commitment.B64Encode()
	m.events <- client.BatchEventChannel{Event: client.TreeSigningStartedEvent{Id: "batch-1", CosignersPubkeys: []string{m.eventsCapPub, m.serverSigner.GetPublicKey()}, UnsignedCommitmentTx: b64}}
	return nil
}
func (m *mockBatchClient) SubmitTreeNonces(_ context.Context, _, pubkey string, nonces tree.TreeNonces) error {
	keyBytes, _ := hex.DecodeString(pubkey)
	pub, _ := btcec.ParsePubKey(keyBytes)
	m.nonceSubmissions++
	m.coordinator.AddNonce(pub, nonces)
	_, _ = m.coordinator.AggregateNonces()
	for txid := range nonces {
		byKey := map[string]*tree.Musig2Nonce{}
		for k, all := range m.coordinator.GetPublicNonces() {
			byKey[k] = all[txid]
		}
		_, _ = m.serverSigner.AggregateNonces(txid, byKey)
		m.events <- client.BatchEventChannel{Event: client.TreeNoncesEvent{Id: "batch-1", Txid: txid, Nonces: byKey}}
	}
	return nil
}
func (m *mockBatchClient) SubmitTreeSignatures(_ context.Context, _, pubkey string, sigs tree.TreePartialSigs) error {
	keyBytes, _ := hex.DecodeString(pubkey)
	pub, _ := btcec.ParsePubKey(keyBytes)
	_, _ = m.coordinator.AddSignatures(pub, sigs)
	sSigs, _ := m.serverSigner.Sign()
	_, _ = m.coordinator.AddSignatures(m.serverKey.PubKey(), sSigs)
	signedTree, err := m.coordinator.SignTree()
	if err != nil {
		return err
	}
	nodes, _ := signedTree.Serialize()
	for _, n := range nodes {
		ptx, _ := psbt.NewFromRawBytes(strings.NewReader(n.Tx), true)
		m.events <- client.BatchEventChannel{Event: client.TreeSignatureEvent{Id: "batch-1", BatchIndex: 0, Txid: n.Txid, Signature: hex.EncodeToString(ptx.Inputs[0].TaprootKeySpendSig)}}
	}
	b64, _ := m.commitment.B64Encode()
	m.events <- client.BatchEventChannel{Event: client.BatchFinalizationEvent{Id: "batch-1", Tx: b64}}
	if m.connectorTree == nil {
		m.events <- client.BatchEventChannel{Event: client.BatchFinalizedEvent{Id: "batch-1", Txid: m.commitment.UnsignedTx.TxHash().String()}}
	}
	return nil
}
func (m *mockBatchClient) SubmitSignedForfeitTxs(_ context.Context, signedForfeitTxs []string, _ string) error {
	m.submittedForf = signedForfeitTxs
	m.events <- client.BatchEventChannel{Event: client.BatchFinalizedEvent{Id: "batch-1", Txid: m.commitment.UnsignedTx.TxHash().String()}}
	return nil
}

func TestRefreshEscrowBatchCeremonyAndConnectorForfeits(t *testing.T) {
	walletfixture.RequireNode(t)
	cosigner, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	if cosigner.PubKey().SerializeCompressed()[0] == 0x03 {
		var neg btcec.ModNScalar
		neg.Set(&cosigner.Key).Negate()
		cosigner = btcec.PrivKeyFromScalar(&neg)
	}
	arbiterXOnly := hex.EncodeToString(cosigner.PubKey().SerializeCompressed()[1:])
	cmd := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", `import {tradeCryptoFixture,withdrawalCryptoFixture} from './web/test/trade-fixture.ts';import {signDisputeRefresh} from './web/src/wallet/trade.ts';const f=await tradeCryptoFixture('buyer',process.argv[1]);try{const refresh=await signDisputeRefresh(f.buyer,f.buyerMember,f.trade);const w=await withdrawalCryptoFixture("seller",process.argv[1]);try{const withdrawal=await signDisputeRefresh(w.maker,w.member,w.trade);process.stdout.write(JSON.stringify({refresh,withdrawal,operator:f.data.operator}));}finally{w.close();}}finally{f.close();}`, arbiterXOnly)
	cmd.Dir = "../../.."
	raw, err := cmd.Output()
	if err != nil {
		t.Fatalf("TS refresh fixture failed: %v", err)
	}
	type batchAuthorization struct {
		Proof    string   `json:"proof"`
		Message  string   `json:"message"`
		Forfeits []string `json:"forfeits"`
	}
	var fixture struct {
		Refresh    batchAuthorization
		Withdrawal batchAuthorization
		Operator   string `json:"operator"`
	}
	if json.Unmarshal(raw, &fixture) != nil {
		t.Fatal("invalid fixture JSON")
	}
	forfeitPriv, _ := btcec.NewPrivateKey()
	checkpoints := RefreshCheckpoints{BeforeSignatures: func(ctx context.Context) error { return ctx.Err() }, Registered: func(context.Context, string) error { return nil }, BeforeRegistration: func(context.Context) error { return nil }, BeforeSigning: func(context.Context, string, string) error { return nil }}
	for index, swept := range [][]bool{{false, false}, {true, true}, {false, true}, {true, true}, {false, false}, {true}, {false, false}, {false, false}, {true, true}, {false, false}} {
		mock := &mockBatchClient{

			info: &client.Info{
				Network: deployment.SDKNetwork, SignerPubKey: deployment.Signer, ForfeitPubKey: hex.EncodeToString(forfeitPriv.PubKey().SerializeCompressed()),
				CheckpointTapscript: deployment.Checkpoint, UnilateralExitDelay: deployment.ExitDelay, BoardingExitDelay: deployment.BoardingDelay,
				ForfeitAddress: deployment.ForfeitAddress, Dust: 330, VtxoMinAmount: 330, VtxoMaxAmount: 50_000_000, MaxTxWeight: 40_000, MaxOpReturnOutputs: 2,
			},
			forfeitPub:   forfeitPriv.PubKey(),
			eventsCapPub: hex.EncodeToString(cosigner.PubKey().SerializeCompressed()),
			events:       make(chan client.BatchEventChannel, 32),
			swept:        swept, wrongOutput: index == 3, shortLifetime: index == 8,
		}
		coins := make([]types.Vtxo, len(swept))
		for i, recoverable := range swept {
			coins[i] = types.Vtxo{Amount: 5000, ExpiresAt: time.Now().Add(time.Hour), Swept: recoverable}
		}
		if index == 4 {
			coins[0].ExpiresAt = time.Now().Add(7 * 24 * time.Hour)
		}
		if index == 9 {
			// The first input has expired but neither has been swept. The
			// operator still assigns two connectors and expects both forfeits.
			coins[0].ExpiresAt = time.Now().Add(-time.Hour)
		}
		mock.info.Fees.IntentFees = arkfee.Config{IntentOffchainInputProgram: "inputType == 'vtxo' && expiry - now() > 518656.0 ? amount * 0.002 : 0.0"}
		transport := &Transport{client: pinnedClient{mock}}
		authorization := fixture.Refresh
		if len(swept) == 1 {
			authorization = fixture.Withdrawal
		}
		proof, err := psbt.NewFromRawBytes(strings.NewReader(authorization.Proof), true)
		if err != nil {
			t.Fatal(err)
		}
		if len(proof.Inputs) != len(coins)+1 || len(proof.UnsignedTx.TxOut) != len(coins) || len(authorization.Forfeits) != len(coins) {
			t.Fatal("each contribution needs one input, output and forfeit")
		}
		for i := range coins {
			point, prevout := proof.UnsignedTx.TxIn[i+1].PreviousOutPoint, proof.Inputs[i+1].WitnessUtxo
			coins[i].Outpoint = types.Outpoint{Txid: point.Hash.String(), VOut: point.Index}
			coins[i].Script, coins[i].Amount = hex.EncodeToString(prevout.PkScript), uint64(prevout.Value)
		}
		if coins[0].Amount != 5000 || len(coins) == 2 && coins[1].Amount != 105000 {
			t.Fatal("unexpected deposit or combined seller contribution")
		}
		if index == 0 {
			if err := transport.Ready(t.Context()); err != nil {
				t.Fatal(err)
			}
			mock.info.SignerPubKey = hex.EncodeToString(mock.forfeitPub.SerializeCompressed())
			_, _, err := transport.RefreshDispute(t.Context(), cosigner, authorization.Proof, authorization.Message, authorization.Forfeits, coins, checkpoints)
			if err == nil || !strings.Contains(err.Error(), "network or signer") || mock.registrations != 0 {
				t.Fatal("cached readiness allowed registration with a changed signer", err)
			}
			mock.info.SignerPubKey = deployment.Signer
		}
		if index == 6 {
			// The provider accepted the registration. A failed durable handoff
			// must stop the original coordinator before it confirms or signs.
			handoff := errors.New("registration receipt was not saved")
			interrupted := checkpoints
			var reply string
			interrupted.Registered = func(_ context.Context, id string) error {
				reply = id
				return handoff
			}
			_, _, err = transport.RefreshDispute(context.Background(), cosigner, authorization.Proof, authorization.Message, authorization.Forfeits, coins, interrupted)
			if !errors.Is(err, handoff) || reply == "" || mock.confirmations != 0 || mock.nonceSubmissions != 0 {
				t.Fatal("interrupted registration reached confirmation or signing")
			}
			// A fresh subscription sees a new announcement for the queued
			// registration. It never consumes the original stream's buffer.
			mock.events = make(chan client.BatchEventChannel, 32)
			unrelated := client.BatchEventChannel{Event: client.BatchFailedEvent{
				Id: "unrelated-batch", Reason: "nonce collection timed out",
			}}
			mock.events <- unrelated
			mock.announceRegistration(reply)
			// Ignore another batch's failure even after selecting our batch.
			mock.events <- unrelated
			resumed := RefreshCheckpoints{BeforeSignatures: func(ctx context.Context) error { return ctx.Err() }, IntentID: reply, BeforeSigning: checkpoints.BeforeSigning}
			mock.info.Fees.IntentFees.IntentOffchainInputProgram = "1.0"
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			commitment, leaf, err := transport.RefreshDispute(ctx, cosigner, authorization.Proof, authorization.Message, authorization.Forfeits, coins, resumed)
			cancel()
			if err != nil || commitment == "" || leaf == "" || mock.registrations != 1 || mock.confirmations != 1 || mock.nonceSubmissions != 1 {
				t.Fatalf("original registration did not settle exactly once after unrelated failures: %v", err)
			}
			continue
		}
		if index == 7 {
			// The provider accepts confirmation, then the first coordinator
			// loses its stream before binding the commitment.
			mock.dropOnConfirm = true
			var receipt string
			binds := 0
			interrupted := checkpoints
			interrupted.Registered = func(_ context.Context, id string) error {
				receipt = id
				return nil
			}
			interrupted.BeforeSigning = func(context.Context, string, string) error {
				binds++
				return nil
			}
			_, _, err = transport.RefreshDispute(context.Background(), cosigner, authorization.Proof, authorization.Message, authorization.Forfeits, coins, interrupted)
			if err == nil || receipt == "" || mock.confirmations != 1 || binds != 0 {
				t.Fatalf("interruption did not happen after confirmation and before the checkpoint: %v", err)
			}

			// A fresh stream can see the live failure when the stock
			// provider times out collecting nonces, but has no BatchStarted
			// history and no new announcement of the confirmed registration.
			mock.events = make(chan client.BatchEventChannel, 1)
			mock.events <- client.BatchEventChannel{Event: client.BatchFailedEvent{Id: "batch-1", Reason: "nonce collection timed out"}}
			close(mock.events)
			resumed := RefreshCheckpoints{BeforeSignatures: func(ctx context.Context) error { return ctx.Err() }, IntentID: receipt, BeforeSigning: interrupted.BeforeSigning}
			commitment, leaf, err := transport.RefreshDispute(context.Background(), cosigner, authorization.Proof, authorization.Message, authorization.Forfeits, coins, resumed)
			if err == nil || err.Error() != "batch event stream closed" || commitment != "" || leaf != "" ||
				mock.registrations != 1 || mock.confirmations != 1 || binds != 0 || mock.nonceSubmissions != 0 {
				t.Fatalf("reconnected worker advanced a confirmed batch without a fresh announcement: %v", err)
			}
			continue
		}
		commitTxid, leafTxid, err := transport.RefreshDispute(context.Background(), cosigner, authorization.Proof, authorization.Message, authorization.Forfeits, coins, checkpoints)
		if mock.shortLifetime {
			if err == nil || !strings.Contains(err.Error(), "lifetime") || mock.confirmations != 0 {
				t.Fatal("short renewal reached confirmation", err)
			}
			continue
		}
		if index == 4 {
			var fee *RefreshFeeRequired
			if !errors.As(err, &fee) || fee.Sats != 10 || mock.registrations != 0 || mock.commitment != nil {
				t.Fatalf("expected a 10-sat estimate without registration, got %v, %d registrations", err, mock.registrations)
			}
			continue
		}
		if mock.wrongOutput {
			if err == nil || mock.nonceSubmissions != 0 {
				t.Fatal("changed output reached signing")
			}
			continue
		}
		if err != nil {
			t.Fatalf("RefreshEscrowBatch(swept=%v) failed: %v", swept, err)
		}
		if commitTxid == "" || leafTxid == "" || commitTxid == leafTxid {
			t.Fatalf("unexpected txids commit=%s leaf=%s", commitTxid, leafTxid)
		}
		if !swept[0] {
			want := 0
			for _, recoverable := range swept {
				if !recoverable {
					want++
				}
			}
			if len(mock.submittedForf) != want {
				t.Fatalf("submitted forfeits = %d, want %d", len(mock.submittedForf), want)
			}
			for _, f := range mock.submittedForf {
				ptx, err := psbt.NewFromRawBytes(strings.NewReader(f), true)
				if err != nil || len(ptx.Inputs) != 2 || len(ptx.UnsignedTx.TxIn) != 2 {
					t.Fatal("completed forfeit missing attached connector input")
				}
				// Verify the original ANYONECANPAY signature on input 0 remains valid after attaching input 1.
				fetcher := txscript.NewMultiPrevOutFetcher(map[wire.OutPoint]*wire.TxOut{
					ptx.UnsignedTx.TxIn[0].PreviousOutPoint: ptx.Inputs[0].WitnessUtxo,
					ptx.UnsignedTx.TxIn[1].PreviousOutPoint: ptx.Inputs[1].WitnessUtxo,
				})
				opBytes, _ := hex.DecodeString("02" + fixture.Operator)
				opPub, _ := btcec.ParsePubKey(opBytes)
				if _, err := script.VerifyTapscriptSigs(ptx, fetcher, script.WithSkipPublicKeys(opPub, cosigner.PubKey())); err != nil {
					t.Fatalf("ANYONECANPAY signature invalid after attaching connector input: %v", err)
				}
			}
		} else if len(mock.submittedForf) != 0 {
			t.Fatalf("swept refresh submitted %d forfeits, want 0", len(mock.submittedForf))
		}
	}
}

func TestEscrowRefreshPreservesBothContributions(t *testing.T) {
	for _, scenario := range []string{"exact", "reduced", "redirected", "merged", "duplicate", "reordered", "spent"} {
		t.Run(scenario, func(t *testing.T) {
			tx := wire.NewMsgTx(2)
			tx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
			var coins []types.Vtxo
			for i, amount := range []int64{5000, 105000} {
				point := wire.OutPoint{Index: uint32(i + 1)}
				script := []byte{txscript.OP_1, byte(i)}
				tx.AddTxIn(wire.NewTxIn(&point, nil, nil))
				tx.AddTxOut(wire.NewTxOut(amount, script))
				coins = append(coins, types.Vtxo{
					Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index},
					Amount:   uint64(amount), Script: hex.EncodeToString(script),
				})
			}
			proof, err := psbt.NewFromUnsignedTx(tx)
			if err != nil {
				t.Fatal(err)
			}
			for i, out := range tx.TxOut {
				proof.Inputs[i+1].WitnessUtxo = wire.NewTxOut(out.Value, out.PkScript)
			}
			switch scenario {
			case "reduced":
				tx.TxOut[1].Value--
			case "redirected":
				tx.TxOut[1].PkScript = tx.TxOut[0].PkScript
			case "merged":
				tx.TxOut[0].Value += tx.TxOut[1].Value
				tx.TxOut = tx.TxOut[:1]
			case "duplicate":
				tx.TxIn[2], proof.Inputs[2], tx.TxOut[1], coins[1] = tx.TxIn[1], proof.Inputs[1], tx.TxOut[0], coins[0]
			case "reordered":
				coins[0], coins[1] = coins[1], coins[0]
			case "spent":
				coins[1].Spent = true
			}
			if err := checkEscrowBatch(proof, coins, 0, nil); (err == nil) != (scenario == "exact") {
				t.Fatalf("unexpected renewal verdict: %v", err)
			}
		})
	}
}

func TestSponsoredEscrowBatch(t *testing.T) {
	cosigner, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	forfeitKey, err := btcec.NewPrivateKey()
	if err != nil {
		t.Fatal(err)
	}
	const fee = 12
	for _, scenario := range []string{"exact", "resume", "fee_unapproved", "fee_changed", "only_change_costs", "change_redirected", "tree_altered"} {
		t.Run(scenario, func(t *testing.T) {
			proofTx := wire.NewMsgTx(2)
			proofTx.AddTxIn(wire.NewTxIn(&wire.OutPoint{}, nil, nil))
			var coins []types.Vtxo
			var prevouts []*wire.TxOut
			var forfeits []string
			for i := range 3 {
				key, err := btcec.NewPrivateKey()
				if err != nil {
					t.Fatal(err)
				}
				pkScript, err := txscript.PayToTaprootScript(key.PubKey())
				if err != nil {
					t.Fatal(err)
				}
				point := wire.OutPoint{Index: uint32(i) + 1}
				const value = 5000
				proofTx.AddTxIn(wire.NewTxIn(&point, nil, nil))
				prevouts = append(prevouts, wire.NewTxOut(value, pkScript))
				amount := int64(value)
				destination := pkScript
				if i == 2 {
					amount -= fee
					if scenario == "change_redirected" {
						destination = prevouts[0].PkScript
					}
				}
				proofTx.AddTxOut(wire.NewTxOut(amount, destination))
				coins = append(coins, types.Vtxo{
					Outpoint: types.Outpoint{Txid: point.Hash.String(), VOut: point.Index},
					Amount:   value, Script: hex.EncodeToString(pkScript), ExpiresAt: time.Now().Add(time.Hour),
				})
				forfeit := wire.NewMsgTx(3)
				forfeit.AddTxIn(wire.NewTxIn(&point, nil, nil))
				forfeit.AddTxOut(wire.NewTxOut(value+330, pkScript))
				forfeits = append(forfeits, batchTestProof(t, forfeit, nil))
			}
			proof := batchTestProof(t, proofTx, append([]*wire.TxOut{prevouts[0]}, prevouts...))
			mock := &mockBatchClient{
				info:       &client.Info{ForfeitPubKey: hex.EncodeToString(forfeitKey.PubKey().SerializeCompressed())},
				forfeitPub: forfeitKey.PubKey(), eventsCapPub: hex.EncodeToString(cosigner.PubKey().SerializeCompressed()),
				events: make(chan client.BatchEventChannel, 32), swept: make([]bool, len(coins)),
				wrongOutput: scenario == "tree_altered",
			}
			mock.info.Fees.IntentFees.IntentOffchainInputProgram = "4.0"
			if scenario == "only_change_costs" {
				mock.info.Fees.IntentFees.IntentOffchainInputProgram = "0.0"
				mock.info.Fees.IntentFees.IntentOffchainOutputProgram = "amount < 5000.0 ? 12.0 : 0.0"
			}
			if scenario == "fee_changed" {
				mock.info.Fees.IntentFees.IntentOffchainInputProgram = "0.0"
			}
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			approved := int64(fee)
			if scenario == "fee_unapproved" {
				approved = 0
			}
			checkpoints := RefreshCheckpoints{BeforeSignatures: func(ctx context.Context) error { return ctx.Err() },
				FeeSats: approved, BeforeRegistration: func(context.Context) error { return nil },
				Registered:    func(context.Context, string) error { return nil },
				BeforeSigning: func(context.Context, string, string) error { return nil },
			}
			if scenario == "resume" {
				stopped := errors.New("interrupted after registration")
				initial := checkpoints
				initial.Registered = func(_ context.Context, id string) error {
					checkpoints.IntentID = id
					return stopped
				}
				_, _, err := RefreshEscrowBatch(ctx, mock, cosigner, proof, "", forfeits, coins, initial)
				if !errors.Is(err, stopped) || checkpoints.IntentID == "" || mock.confirmations != 0 {
					t.Fatalf("expected the original saved registration before confirmation: %v", err)
				}
				mock.events = make(chan client.BatchEventChannel, 32)
				mock.announceRegistration(checkpoints.IntentID)
				mock.info.Fees.IntentFees.IntentOffchainInputProgram = "0.0"
			}
			commitment, leaf, err := RefreshEscrowBatch(ctx, mock, cosigner, proof, "", forfeits, coins, checkpoints)
			switch scenario {
			case "exact", "resume":
				if err != nil || commitment == "" || leaf == "" || mock.registrations != 1 ||
					mock.nonceSubmissions != 1 || len(mock.submittedForf) != 3 {
					t.Fatalf("sponsored batch did not finish exactly once with three forfeits: %v", err)
				}
			case "fee_changed", "only_change_costs":
				var estimate *RefreshFeeRequired
				if !errors.As(err, &estimate) || estimate.Sats != 0 || mock.registrations != 0 {
					t.Fatalf("changed fee reached registration: %v", err)
				}
			case "fee_unapproved", "change_redirected":
				if err == nil || mock.registrations != 0 {
					t.Fatal("invalid sponsorship reached registration")
				}
			case "tree_altered":
				if err == nil || mock.registrations != 1 || mock.nonceSubmissions != 0 {
					t.Fatal("altered batch reached tree signing")
				}
			}
		})
	}
}

func batchTestProof(t *testing.T, tx *wire.MsgTx, prevouts []*wire.TxOut) string {
	t.Helper()
	packet, err := psbt.NewFromUnsignedTx(tx)
	if err != nil {
		t.Fatal(err)
	}
	for i, prevout := range prevouts {
		packet.Inputs[i].WitnessUtxo = prevout
	}
	encoded, err := packet.B64Encode()
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}
