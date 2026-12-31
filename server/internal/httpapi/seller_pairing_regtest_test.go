package httpapi

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	"arket/server/internal/ark"
	"arket/server/internal/deployment"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"github.com/arkade-os/arkd/pkg/client-lib/client"
	grpcclient "github.com/arkade-os/arkd/pkg/client-lib/client/grpc"
	grpcindex "github.com/arkade-os/arkd/pkg/client-lib/indexer/grpc"
	"github.com/arkade-os/arkd/pkg/client-lib/types"
)

// Drop only the first successful response. The second call must recover the
// original operation through the signed pending proof without resubmitting.
type localPairingTransport struct {
	client.Client
	lost    bool
	submits int
}

var errDroppedPairing = errors.New("dropped pairing submit reply")

func (p *localPairingTransport) Ready(context.Context) error { return nil }

func (p *localPairingTransport) SubmitTx(ctx context.Context, tx string, cps []string) (string, string, []string, error) {
	p.submits++
	id, final, signed, err := p.Client.SubmitTx(ctx, tx, cps)
	if err == nil && !p.lost {
		p.lost = true
		return "", "", nil, errDroppedPairing
	}
	return id, final, signed, err
}

func (p *localPairingTransport) PendingOffchainTx(ctx context.Context, id, proof string) (string, []string, error) {
	for i := 0; i < 40; i++ {
		pending, err := p.GetPendingTx(ctx, proof, `{"type":"get-pending-tx","expire_at":0}`)
		if err != nil {
			return "", nil, err
		}
		for _, tx := range pending {
			if tx.Txid == id {
				return tx.FinalArkTx, tx.SignedCheckpointTxs, nil
			}
		}
		if p.submits != 1 {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	return "", nil, nil
}

func TestSellerPairingRegtest(t *testing.T) {
	if os.Getenv("ARKET_TEST_LOCAL_PAIRING") != "1" {
		t.Skip("requires the local Ark regtest and its funded synthetic wallet")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Minute)
	defer cancel()
	url := os.Getenv("ARKET_REGTEST_ARK_URL")
	if url == "" {
		t.Fatal("run scripts/test-escrow-regtest.mjs with a local regtest target")
	}
	client, err := grpcclient.NewClient(url, "arket/0.1.0")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	info, err := client.GetInfo(ctx)
	if err != nil || info.Network != "regtest" {
		t.Fatal("regtest required", err)
	}
	indexer, err := grpcindex.NewClient(url)
	if err != nil {
		t.Fatal(err)
	}
	defer indexer.Close()
	authority, err := market.NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	authority.CheckpointScript = info.CheckpointTapscript
	// Both cases use the local receiver profile. Only the second renews.
	root := os.Getenv("ARKET_TEST_RENEWAL_ROOT")
	reserved := os.Getenv("ARKET_TEST_FORFEIT_SCRIPT") != ""
	if root == "" || deployment.ExitDelay != info.UnilateralExitDelay || reserved && deployment.ForfeitScript != os.Getenv("ARKET_TEST_FORFEIT_SCRIPT") {
		t.Fatal("wrong renewal profile")
	}
	cmd := walletfixture.Command(ctx, `
	import {localSellerPairing} from "./web/test/seller-pairing-regtest.ts";
	process.stdout.write(JSON.stringify(await localSellerPairing(process.argv[1],!!process.env.ARKET_TEST_FORFEIT_SCRIPT))+"\n");`, authority.PublicKey)
	cmd.Dir = root
	cmd.Stderr = os.Stderr
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			_ = cmd.Wait()
		}
	}()
	encoder, decoder := json.NewEncoder(in), json.NewDecoder(out)
	read := func(reply any) {
		t.Helper()
		if err := decoder.Decode(reply); err != nil {
			t.Fatal("wallet reply", err)
		}
	}
	var f struct {
		Trade, Funded wire.Trade
		Payload       market.TradePayload
		Operation     string
		Release       market.Submission
	}
	read(&f)
	exchange := func(reply any) {
		t.Helper()
		if err := encoder.Encode(f.Funded); err != nil {
			t.Fatal(err)
		}
		read(reply)
	}
	d, err := market.ReadDetails(f.Trade)
	if err != nil || len(d.Locks) != 2 || d.Operator != info.SignerPubKey[2:] {
		t.Fatal("bad trade", err)
	}
	source := d
	source.Locks = d.Locks[:1]
	source.Outcome = "pairing"
	verified, err := authority.SellerPairing(f.Trade, source, f.Payload)
	if err != nil {
		t.Fatal("pairing verification", err)
	}
	observer := ark.Observer{Indexer: indexer}
	check := func(locks []market.Lock) []types.Vtxo {
		t.Helper()
		var points []ark.FundingOutput
		for _, l := range locks {
			points = append(points, ark.FundingOutput{Outpoint: types.Outpoint{Txid: l.Txid, VOut: l.Vout}, Script: l.Script, Amount: uint64(l.Value)})
		}
		var err error
		var coins []types.Vtxo
		for i := 0; i < 40 && ctx.Err() == nil; i++ {
			if coins, err = observer.ExactUnspent(ctx, points); err == nil {
				return coins
			}
			time.Sleep(250 * time.Millisecond)
		}
		t.Fatal("inputs failed independent observation", err)
		return nil
	}
	observe := func(id string) {
		t.Helper()
		for i := 0; i < 40; i++ {
			if done, err := observer.Completed(ctx, id); err == nil && done {
				return
			}
			time.Sleep(250 * time.Millisecond)
		}
		t.Fatal("transaction failed independent observation", id)
	}
	inputs := verified.Inputs()
	if reserved && (len(inputs) != 2 || inputs[0].Vout != 0 || inputs[1].Vout != 1 ||
		inputs[0].Txid != inputs[1].Txid || inputs[1].Value != 22000) {
		t.Fatal("pairing did not use the exact publication reserve")
	}
	check(append(inputs, d.Locks[1]))
	signed, err := authority.SignSellerPairing(ctx, verified)
	if err != nil {
		t.Fatal("sign seller pairing", err)
	}
	transport := &localPairingTransport{Client: client}
	api := API{Offchain: transport, Ark: &observer}
	submit := func(id string, bundle market.Submission) {
		t.Helper()
		transport.submits, transport.lost = 0, false
		retain := func(proof []byte) error {
			if len(proof) != len(bundle.CheckpointTxs)*128 {
				t.Fatal("missing operator signatures")
			}
			return nil
		}
		policy := submitPolicy{allowed: true}
		if err := api.recoverPairing(ctx, id, bundle, policy, retain); !errors.Is(err, errDroppedPairing) {
			t.Fatal("submit", err)
		}
		if err := api.recoverPairing(ctx, id, bundle, policy, retain); err != nil || transport.submits != 1 {
			t.Fatal("pending recovery", err, transport.submits)
		}
		observe(id)
	}
	submit(f.Operation, signed)
	funded, err := market.ReadDetails(f.Funded)
	if err != nil || len(funded.Locks) != 2 || funded.Locks[0].Txid != f.Operation || funded.Locks[1] != d.Locks[1] {
		t.Fatal("paired output changed", err)
	}
	coins := check(funded.Locks)
	t.Log("recovered mixed pairing and verified both unspent outputs")
	peer := d.Taker.Key
	var payout struct{ Release, Returned market.Submission }
	if reserved {
		// Execute two provider batches back to back. Browser tests cover the
		// real scheduling gate and missed events without waiting two months.
		for round := 1; round <= 2; round++ {
			if round == 2 {
				var next wire.SignedTradeCommand
				exchange(&next)
				if next.Command.Actor != d.Maker.Actor || next.Command.ExpectedRevision != f.Funded.Revision ||
					next.Command.Action != "renew_escrow" || !market.Verify(d.Maker.Actor, next.Signature, market.TradeCommandBytes(next.Command)) {
					t.Fatal("second renewal needs the seller's signature")
				}
				funded.Renewal = &next
				f.Funded.Revision = "7"
				market.PutDetails(&f.Funded, funded)
			}
			proof := renewLocalEscrow(t, ctx, client, &observer, authority, f.Funded, funded, coins)
			if round == 1 {
				funded.ReadinessProof = proof
				f.Funded.Revision = "6"
			} else {
				funded.RenewalHistory = []market.EscrowRenewalRecord{{Consent: *funded.Renewal, Proof: *proof}}
				funded.Renewal = nil
				f.Funded.Revision = "8"
			}
			funded.Locks, funded.Payout = proof.Locks, nil
			market.PutDetails(&f.Funded, funded)
			coins = check(funded.Locks)
			for _, coin := range coins {
				if !slices.Contains(coin.CommitmentTxids, proof.CommitmentTxid) || time.Until(coin.ExpiresAt) <= ark.DisputeRefreshWindow {
					t.Fatal("replacement lacks a fresh lifetime or commitment")
				}
			}
			t.Log("verified both replacement outputs", round, proof.CommitmentTxid)
		}
		var proposal wire.SignedTradeCommand
		exchange(&proposal)
		approved, err := authority.ReleaseRenewed(ctx, f.Funded, funded, proposal)
		if err != nil {
			t.Fatal(err)
		}
		funded.RenewedRelease, funded.Released, funded.ReleaseConsent = true, &approved, &proposal
		f.Funded.State, f.Funded.Revision = "releasing", "9"
		market.PutDetails(&f.Funded, funded)
		exchange(&payout)
		f.Release, peer = payout.Release, d.Arbiter
	}
	if err = cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	if err = market.ValidatePayout(f.Funded, funded, f.Release, info.CheckpointTapscript, d.Maker.Key, peer); err != nil {
		t.Fatal("release validation", err)
	}
	approval, err := market.ReleaseApproval(f.Release)
	if err != nil {
		t.Fatal(err)
	}
	submit(approval.Operation, f.Release)
	checkLocalRecipients(t, check, f.Funded, funded, approval.Operation, 22880, 990, 330)
	if reserved {
		sweep, err := market.ParsePSBT(payout.Returned.SignedArkTx)
		if err != nil {
			t.Fatal(err)
		}
		submit(sweep.UnsignedTx.TxID(), payout.Returned)
	}
	t.Log("independently observed the two-input settlement")
	if reserved {
		// The dispute opening signs a refresh using the local operator's pin.
		checkLocalRuling(t, ctx, info.CheckpointTapscript, check, submit)
	} else {
		checkLocalTakeReturns(t, ctx, authority, check, submit)
		checkLocalBuyerRefund(t, ctx, authority, check, submit)
	}
}

func checkLocalRecipients(t *testing.T, check func([]market.Lock) []types.Vtxo, trade wire.Trade, d market.TradeDetails, id string, amounts ...int64) {
	t.Helper()
	addresses := []string{market.Person(trade, d, "buyer").Address, market.Person(trade, d, "seller").Address, d.FeeAddress}
	locks := make([]market.Lock, len(amounts))
	for i, value := range amounts {
		script, err := market.AddressScript(addresses[i], d.Operator)
		if err != nil {
			t.Fatal(err)
		}
		locks[i] = market.Lock{Txid: id, Vout: uint32(i), Value: value, Script: hex.EncodeToString(script)}
	}
	check(locks)
}

func localReturnFixture(t *testing.T, ctx context.Context, result any, method string, args ...any) {
	t.Helper()
	params, err := json.Marshal(append([]any{method}, args...))
	if err != nil {
		t.Fatal(err)
	}
	cmd := walletfixture.Command(ctx, `
	import * as fixture from "./web/test/seller-pairing-regtest.ts";
	const [method,...args]=JSON.parse(process.argv[1]);
	console.log(JSON.stringify(await fixture[method](...args)));`, string(params))
	cmd.Stderr = os.Stderr
	if root := os.Getenv("ARKET_TEST_RENEWAL_ROOT"); root != "" {
		cmd.Dir = root
	}
	reply, err := cmd.Output()
	if err != nil {
		t.Fatal(method, err)
	}
	if err = json.Unmarshal(reply, result); err != nil {
		t.Fatal(err)
	}
}

func checkLocalBuyerRefund(t *testing.T, ctx context.Context, authority *market.Authority, check func([]market.Lock) []types.Vtxo, submit func(string, market.Submission)) {
	t.Helper()
	var f struct {
		Matched, Trade  wire.Trade
		Pairing, Refund market.Submission
	}
	localReturnFixture(t, ctx, &f, "localBuyerRefund", authority.PublicKey)
	source, err := market.ReadDetails(f.Matched)
	if err != nil || f.Matched.MakerRole != "buyer" || len(source.Locks) != 2 {
		t.Fatal("invalid buyer match", err)
	}
	check(source.Locks)
	seller := source.Locks[1]
	source.Locks, source.Outcome = source.Locks[:1], "pairing"
	pairing, err := authority.PairBond(ctx, f.Matched, source, f.Pairing)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := market.ParsePSBT(pairing.SignedArkTx)
	if err != nil {
		t.Fatal(err)
	}
	id := tx.UnsignedTx.TxID()
	d, err := market.ReadDetails(f.Trade)
	if err != nil || !d.MakerBondPaired || len(d.Locks) != 2 || d.Locks[0].Txid != id || d.Locks[1] != seller || d.Payout == nil {
		t.Fatal("unexpected paired contributions", err)
	}
	submit(id, pairing)
	check(d.Locks)
	if _, err = authority.Release(ctx, f.Trade, d, *d.Payout); err != nil {
		t.Fatal("refund approval", err)
	}
	if err = market.ValidatePayout(f.Trade, d, f.Refund, authority.CheckpointScript, d.Maker.Key, d.Taker.Key); err != nil {
		t.Fatal("signed refund", err)
	}
	approval, err := market.ReleaseApproval(f.Refund)
	if err != nil {
		t.Fatal(err)
	}
	submit(approval.Operation, f.Refund)
	checkLocalRecipients(t, check, f.Trade, d, approval.Operation, 1100, 23100)
	t.Log("verified buyer pairing and both exact cooperative returns after lost replies")
}

func checkLocalRuling(t *testing.T, ctx context.Context, checkpoint string, check func([]market.Lock) []types.Vtxo, submit func(string, market.Submission)) {
	t.Helper()
	var f struct {
		Trade  wire.Trade
		Payout market.Submission
	}
	localReturnFixture(t, ctx, &f, "localRuling")
	d, err := market.ReadDetails(f.Trade)
	if err != nil || d.Executor != "buyer" || len(d.RulingConsents) != 1 || !market.RulingConsent(f.Trade, d, "buyer") {
		t.Fatal("unexpected ruling executor", err)
	}
	check(d.Locks)
	if err = market.ValidateRuling(f.Trade, d, checkpoint); err != nil {
		t.Fatal(err)
	}
	if err = market.RulingApproved(f.Trade, d, f.Payout); err != nil {
		t.Fatal(err)
	}
	if err = market.ValidatePayout(f.Trade, d, f.Payout, checkpoint, d.Arbiter, market.Person(f.Trade, d, "buyer").Key); err != nil {
		t.Fatal(err)
	}
	approval, err := market.ReleaseApproval(f.Payout)
	if err != nil {
		t.Fatal(err)
	}
	submit(approval.Operation, f.Payout)
	checkLocalRecipients(t, check, f.Trade, d, approval.Operation, 14357, 9403, 440)
	t.Log("verified the buyer-executed ruling, rounded awards and arbitration fee after a lost reply")
}

// A pause after funding prevents either payer's take from winning the listing.
func checkLocalTakeReturns(t *testing.T, ctx context.Context, authority *market.Authority, check func([]market.Lock) []types.Vtxo, submit func(string, market.Submission)) {
	t.Helper()
	rate, err := authority.SignRate(ctx, wire.ExchangeRate{Currency: "USD", Rate: "100000", AsOf: time.Now().UTC().Format(time.RFC3339), Source: wire.MarketRateSource})
	if err != nil {
		t.Fatal(err)
	}
	for _, role := range []string{"buyer", "seller"} {
		var lost struct {
			Offer  wire.Trade
			Signed wire.SignedTradeCommand
		}
		localReturnFixture(t, ctx, &lost, "localLosingTake", authority.PublicKey, role, rate)
		_, terms, _, err := authority.ValidateTakeReturn(lost.Offer, lost.Signed)
		if err != nil || len(terms.Locks) != 1 || terms.Taker == nil {
			t.Fatal("invalid losing contribution", role, err)
		}
		want := int64(1100)
		if role == "seller" {
			want += 22000
		}
		destination, err := market.AddressScript(terms.Taker.Address, terms.Operator)
		if err != nil || terms.Locks[0].Value != want {
			t.Fatal("incorrect return terms", role, err)
		}
		coins := check(terms.Locks)
		refund, err := authority.SignLosingTakeReturn(ctx, lost.Offer, lost.Signed, terms.Operator, coins[0].ExpiresAt, time.Now())
		if err != nil {
			t.Fatal("return authorization", role, err)
		}
		tx, err := market.ParsePSBT(refund.SignedArkTx)
		if err != nil {
			t.Fatal(err)
		}
		id := tx.UnsignedTx.TxID()
		submit(id, refund)
		check([]market.Lock{{Txid: id, Value: want, Script: hex.EncodeToString(destination)}})
		t.Logf("verified full %s return of %d sats after a lost reply", role, want)
	}
}

func renewLocalEscrow(t *testing.T, ctx context.Context, provider client.Client, observer *ark.Observer, authority *market.Authority, trade wire.Trade, d market.TradeDetails, coins []types.Vtxo) *market.DisputeRefreshProof {
	t.Helper()
	a, ok := market.CurrentEscrowRenewal(d)
	if !ok {
		t.Fatal("missing current approval")
	}
	refresh, key, err := authority.SignDisputeRefresh(ctx, trade, d, d.Locks, a.Consent.Command.Actor, *a.Refresh)
	if err != nil {
		t.Fatal(err)
	}
	defer key.Zero()
	if d.ReadinessProof == nil {
		// Lose the first registration reply before confirming participation.
		// Only the signed lookup can identify the queued intent on recovery.
		proofs, err := authority.SignRenewalQueue(ctx, trade, d, a.Consent.Command.Actor, refresh, nil)
		if err != nil {
			t.Fatal(err)
		}
		queued := func() (bool, error) {
			return ark.LookupQueuedRenewal(ctx, os.Getenv("ARKET_REGTEST_ARK_URL"), proofs.Inspect.Proof, proofs.Inspect.Message, refresh.Proof, refresh.Message)
		}
		if found, err := queued(); err != nil || found {
			t.Errorf("expected empty queue before registration, found=%v err=%v", found, err)
		} else {
			if _, err := provider.RegisterIntent(ctx, refresh.Proof, refresh.Message); err != nil {
				t.Fatal("could not queue the local test renewal", err)
			}
			// These outpoints are exclusive to this disposable trade. Even
			// if a check fails, cancel its request and finish returning funds.
			if found, err := queued(); err != nil || !found {
				t.Errorf("could not identify the queued renewal, found=%v err=%v", found, err)
			}
			if err := provider.DeleteIntent(ctx, proofs.Cancel.Proof, proofs.Cancel.Message); err != nil {
				t.Errorf("signed queue cancellation failed: %v", err)
			}
			if found, err := queued(); err != nil || found {
				t.Errorf("expected empty queue after cancellation, found=%v err=%v", found, err)
			}
		}
	}
	var registered bool
	var candidate, expectedLeaf string
	commitment, leaf, err := ark.RefreshEscrowBatch(ctx, provider, key, refresh.Proof, refresh.Message, refresh.Forfeits, coins, ark.RefreshCheckpoints{BeforeSignatures: func(ctx context.Context) error { return ctx.Err() },
		BeforeRegistration: func(context.Context) error { return ctx.Err() },
		Registered:         func(_ context.Context, id string) error { registered = id != ""; return ctx.Err() },
		BeforeSigning:      func(_ context.Context, id, txid string) error { candidate, expectedLeaf = id, txid; return ctx.Err() },
	})
	if err != nil || !registered || candidate != commitment || expectedLeaf != leaf {
		t.Fatal("unconfirmed or changed renewal batch", err)
	}
	packet, err := market.ParsePSBT(refresh.Proof)
	if err != nil {
		t.Fatal(err)
	}
	var retired bool
	for i := 0; i < 40 && ctx.Err() == nil; i++ {
		if retired, err = observer.BatchInputsRetired(ctx, commitment, packet); retired && err == nil {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if !retired || err != nil {
		t.Fatal("original escrow still active", err)
	}
	locks := slices.Clone(d.Locks)
	for i := range locks {
		locks[i].Txid, locks[i].Vout = leaf, uint32(i)
	}
	proof, err := authority.SignDisputeRefreshProof(ctx, trade, d, commitment, locks, time.Now().Unix())
	if err != nil {
		t.Fatal(err)
	}
	return proof
}
