package market

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"testing"

	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
)

func pairingLookup(t *testing.T, pub, sale *btcwire.MsgTx, program []byte, trees ...*script.TapscriptsVtxoScript) ([]Lock, *psbt.Packet) {
	t.Helper()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	points := []Lock{{Role: "maker_bond"}, {Role: "wallet:0"}}[:len(trees)]
	var inputs []intent.Input
	for i := range trees {
		parent, vout := pub, uint32(i)
		if i == 1 && sale != nil {
			parent, vout = sale, 0
		}
		source := parent.TxOut[vout]
		p := &points[i]
		p.Txid, p.Vout, p.Value, p.Script = parent.TxID(), vout, source.Value, hex.EncodeToString(source.PkScript)
		inputs = append(inputs, intent.Input{OutPoint: &btcwire.OutPoint{Hash: parent.TxHash(), Index: p.Vout},
			Sequence: btcwire.MaxTxInSequenceNum, WitnessUtxo: source})
	}
	lookup, err := intent.New(offlineLookupMessage, inputs, nil)
	check(err)
	for i, contract := range trees {
		_, tree, err := contract.TapTree()
		check(err)
		leaf, err := contract.Closures[0].Script()
		check(err)
		proof, err := tree.GetTaprootMerkleProof(txscript.NewBaseTapLeaf(leaf).TapHash())
		check(err)
		lookup.Inputs[i+1].TaprootLeafScript = []*psbt.TaprootTapLeafScript{{
			LeafVersion: txscript.BaseLeafVersion, Script: leaf, ControlBlock: proof.ControlBlock,
		}}
		scripts, err := contract.Encode()
		check(err)
		check(txutils.SetArkPsbtField(&lookup.Packet, i+1, txutils.VtxoTaprootTreeField, txutils.TapTree(scripts)))
		lookup.Inputs[i+1].Unknowns = append(lookup.Inputs[i+1].Unknowns, &psbt.Unknown{Key: offlineTweakKey, Value: offlineScriptHash(program)})
	}
	lookup.Inputs[0].TaprootLeafScript = lookup.Inputs[1].TaprootLeafScript
	return points, &lookup.Packet
}

func TestOfflinePairing(t *testing.T) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	secret := func(n byte) []byte { return bytes.Repeat([]byte{n}, 32) }
	key := func(n byte) *btcec.PublicKey {
		_, k := btcec.PrivKeyFromBytes(secret(n))
		k, err := schnorr.ParsePubKey(schnorr.SerializePubKey(k))
		check(err)
		return k
	}
	keyHex := func(k *btcec.PublicKey) string { return hex.EncodeToString(schnorr.SerializePubKey(k)) }
	authority := func(n byte) *Authority {
		a, err := AuthorityFromKey(secret(n))
		check(err)
		return a
	}
	maker, arbiter, operator, owner, buyer := key(1), key(2), key(3), key(4), key(5)
	delay := arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 86016}
	unroll, err := (&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{operator}}, Locktime: delay}).Script()
	check(err)
	program := bytes.Repeat([]byte{txscript.OP_TRUE}, 710)
	witness := [][]byte{{0x11, 0x22}, {0x33}}
	tweaked, err := offlineOperatorKey(keyHex(operator), program)
	check(err)
	fill := &script.MultisigClosure{PubKeys: []*btcec.PublicKey{arbiter, tweaked}}
	bond := offerTree(maker, arbiter, operator, delay, 2100000000)
	bond.Closures = append(bond.Closures, fill)
	change := &script.TapscriptsVtxoScript{Closures: []script.Closure{
		&script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner, operator}},
		&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner}}, Locktime: delay},
	}}
	sale := &script.TapscriptsVtxoScript{Closures: append(change.Closures, fill)}
	out := func(tree *script.TapscriptsVtxoScript, value int64) *btcwire.TxOut {
		k, _, err := tree.TapTree()
		check(err)
		pk, err := script.P2TRScript(k)
		check(err)
		return btcwire.NewTxOut(value, pk)
	}
	pub := btcwire.NewMsgTx(3)
	prev := chainhash.Hash(secret(0x11))
	pub.AddTxIn(btcwire.NewTxIn(btcwire.NewOutPoint(&prev, 1), nil, nil))
	pub.AddTxOut(out(bond, 5000))
	pub.AddTxOut(out(sale, 110330))
	var publication bytes.Buffer
	check(pub.SerializeNoWitness(&publication))
	points, lookup := pairingLookup(t, pub, nil, program, bond, sale)
	raw, err := lookup.B64Encode()
	check(err)
	partial, err := authority(1).Identity.SignTransaction(t.Context(), raw, nil)
	check(err)
	proof, err := authority(4).Identity.SignTransaction(t.Context(), partial, nil)
	check(err)
	outs := []*btcwire.TxOut{out(escrowTree(buyer, maker, arbiter, operator, delay), 105000), out(change, 10330)}
	build := func(query string) (Submission, error) {
		return buildOfflinePairing(hex.EncodeToString(unroll), bond, sale, points, outs, []fillInput{{program, witness}, {program, witness}}, OfflineGrant{Publication: publication.Bytes(), PendingProof: query}, nil)
	}
	approved, err := build(proof)
	check(err)
	tx, err := ParsePSBT(approved.SignedArkTx)
	check(err)
	// Independently constructed by the pinned TypeScript SDK's Proof.create,
	// EmulatorPacket.create and buildOffchainTx with the same synthetic coins.
	if lookup.UnsignedTx.TxID() != "c9b52fbf129c5eb12f063b422c02ec1be8baebe22add950a1d401ee552518456" ||
		tx.UnsignedTx.TxID() != "9fb68aeabad3ced5943346e26734a8ac1e60d2a6cd61adb9e064759c1b914c7b" {
		t.Fatalf("SDK transaction differs: lookup %s, pairing %s", lookup.UnsignedTx.TxID(), tx.UnsignedTx.TxID())
	}
	for encoded, want := range map[string]string{
		approved.SignedArkTx:      "e4a4da850d9905e2ec1c599e85907f212994fd10c63e4d3924abb881d1a0c4ee",
		approved.CheckpointTxs[0]: "a8b9c7159869dd98a3cd487a90509090188a9caffac828a9ce49ea9802b3b083",
		approved.CheckpointTxs[1]: "863ec048b7088bfb46133c70e961c63efc206516ce8f60cbf7fc343604717cdc",
	} {
		// SDK serializes unknown keys in lexical order and marks every
		// construction-order leaf depth 1. ark-lib uses placeholder depths.
		p, err := ParsePSBT(encoded)
		check(err)
		for i, in := range p.Inputs {
			trees, err := txutils.GetArkPsbtFields(p, i, txutils.VtxoTaprootTreeField)
			check(err)
			var tree bytes.Buffer
			for _, script := range trees[0] {
				leaf, err := hex.DecodeString(script)
				check(err)
				tree.Write([]byte{1, byte(txscript.BaseLeafVersion)})
				check(btcwire.WriteVarBytes(&tree, 0, leaf))
			}
			in.Unknowns[0].Value = tree.Bytes()
			slices.SortFunc(in.Unknowns, func(a, b *psbt.Unknown) int { return bytes.Compare(a.Key, b.Key) })
		}
		var b bytes.Buffer
		check(p.Serialize(&b))
		sum := sha256.Sum256(b.Bytes())
		if hex.EncodeToString(sum[:]) != want {
			t.Errorf("SDK PSBT differs: got %x, want %s", sum, want)
		}
	}
	signed, err := authority(2).signPayout(t.Context(), approved)
	check(err)
	verify := func(s Submission) error { return verifyOfflinePairing(approved, s, keyHex(tweaked)) }
	check(verify(signed))
	if verify(approved) == nil || verifyOfflinePairing(approved, signed, keyHex(operator)) == nil {
		t.Fatal("accepted a missing arbiter signature or untweaked operator")
	}
	for _, query := range []string{raw, partial, signed.PendingProof} {
		if _, err := build(query); err == nil {
			t.Fatal("accepted an incomplete or already co-signed lookup")
		}
	}
	tampered := signed
	p, err := ParsePSBT(signed.SignedArkTx)
	check(err)
	p.Inputs[1].Unknowns[1].Value[0] ^= 1
	tampered.SignedArkTx, err = p.B64Encode()
	check(err)
	if verify(tampered) == nil {
		t.Fatal("accepted substituted previous transaction metadata")
	}
	tampered = signed
	tampered.PendingProof = approved.PendingProof
	if verify(tampered) == nil {
		t.Fatal("accepted a missing lookup co-signature")
	}
	for _, mutate := range []func(){
		func() { points[1].Vout ^= 1 }, func() { points[1].Value ^= 1 },
		func() { program[0] ^= 1 }, func() { publication.Bytes()[0] ^= 1 },
		func() { outs[1].Value ^= 1 },
	} {
		mutate()
		if _, err := build(proof); err == nil {
			t.Fatal("accepted a modified sale")
		}
		mutate()
	}
}

func TestOfflineBuyerPairing(t *testing.T) { testPublicationPairing(t, false, false) }

func testPublicationPairing(t *testing.T, joint, sellerOffer bool) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx := t.Context()
	key := func(n byte) *btcec.PrivateKey {
		k, _ := btcec.PrivKeyFromBytes(bytes.Repeat([]byte{n}, 32))
		return k
	}
	public := func(n byte) string { return hex.EncodeToString(schnorr.SerializePubKey(key(n).PubKey())) }
	arb, err := AuthorityFromKey(key(2).Serialize())
	check(err)
	op, err := Key(public(3))
	check(err)
	unroll, err := (&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{op}}, Locktime: arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 512}}).Script()
	check(err)
	arb.CheckpointScript = hex.EncodeToString(unroll)
	actor := func(k ed25519.PrivateKey) string { return hex.EncodeToString(k.Public().(ed25519.PublicKey)) }
	makerKey, takerKey := ed25519.NewKeyFromSeed(key(7).Serialize()), ed25519.NewKeyFromSeed(key(8).Serialize())
	minimum, maximum, fiat := "50000", "200000", "20000"
	trade := wire.Trade{Id: "821f691a-3964-42f0-862e-f424d3f0b9ec", Revision: "1", PolicyId: PolicyID, State: "draft", Maker: actor(makerKey), MakerRole: "buyer",
		MinimumSats: &minimum, MaximumSats: &maximum, MaximumFiatMinor: &fiat, PrincipalSats: maximum, FiatMinor: fiat, FiatCurrency: "USD"}
	sign := func(k ed25519.PrivateKey, action wire.TradeCommandAction, value any) wire.SignedTradeCommand {
		payload, err := json.Marshal(value)
		check(err)
		command := wire.TradeCommand{Actor: actor(k), TradeId: trade.Id, Action: action, CommandId: "bfe28a96-bfe7-49b9-9ccb-b25501f61158", Coordinator: Coordinator, Network: Network, ExpectedRevision: trade.Revision, Payload: string(payload)}
		return wire.SignedTradeCommand{Command: command, Signature: hex.EncodeToString(ed25519.Sign(k, TradeCommandBytes(command)))}
	}
	d := TradeDetails{Generation: "421f691a-3964-42f0-862e-f424d3f0b9ec", MinimumFiat: "5000", Delay: 512, Operator: public(3),
		Arbiter: arb.PublicKey, Reserve: EscrowReserve, LatestMatchAt: 1800003600,
		PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}},
		DirectFunding: wire.DirectFundingTerms{AutoPairBuyer: true, FundingWindow: DefaultFundingWindow}}
	d.Maker = Participant{Actor: trade.Maker, Key: public(1), PayoutKey: public(4)}
	d.Maker.Address, err = ReceivingAddress(d.Maker.PayoutKey, d.Operator)
	check(err)
	d.OfflinePairing = &OfflinePairing{LimitSats: "0", Joint: joint}
	if sellerOffer {
		trade.MakerRole = "seller"
		minimum, maximum, fiat, d.MinimumFiat = "100000", "100000", "10000", "10000"
		trade.PrincipalSats, trade.FiatMinor = maximum, fiat
		d.DirectFunding.AutoPairBuyer, d.DirectFunding.ReadyOnJoint = false, true
		d.OfflinePairing.LimitSats = "110000"
	}
	d.MakerConsent = sign(makerKey, "draft", TradePayload{Person: &d.Maker, MakerRole: string(trade.MakerRole), Generation: d.Generation,
		Principal: maximum, Fiat: fiat, MinimumFiat: d.MinimumFiat, Currency: trade.FiatCurrency, Policy: trade.PolicyId,
		LatestMatchAt: d.LatestMatchAt, DirectFunding: &d.DirectFunding})
	trade.Revision = "2"
	policy, err := offlinePolicy(trade, d)
	check(err)
	if _, err := policy.coin("", SaleSource{}); err == nil && !sellerOffer {
		t.Fatal("buyer policy created an additional sale input")
	}
	bond, err := Contract(trade, d, "maker_bond")
	check(err)
	pk, err := ContractScript(trade, d, "maker_bond")
	check(err)
	pub := btcwire.NewMsgTx(3)
	pub.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{Hash: chainhash.Hash{1}}, nil, nil))
	pub.AddTxOut(btcwire.NewTxOut(Bond(trade, "maker_bond"), pk))
	trees := []*script.TapscriptsVtxoScript{bond}
	fills := []fillInput{{policy.program, [][]byte{{1}}}}
	outs := []*btcwire.TxOut{btcwire.NewTxOut(pub.TxOut[0].Value, pk)}
	if sellerOffer {
		sale, err := policy.coin("", SaleSource{})
		check(err)
		pub.AddTxOut(btcwire.NewTxOut(sale.Value, mustKeyBytes(sale.Script)))
		trees = append(trees, policy.sale)
		fills = append(fills, fills[0])
		outs[0].Value += 100000
		outs = append(outs, btcwire.NewTxOut(sale.Value-100000, policy.change))
	} else {
		pub.AddTxOut(btcwire.NewTxOut(80000, policy.change)) // ordinary change is outside this grant
	}
	var source bytes.Buffer
	check(pub.SerializeNoWitness(&source))
	points, proof := pairingLookup(t, pub, nil, policy.program, trees...)
	lookup, err := proof.B64Encode()
	check(err)
	for _, n := range []byte{1, 4}[:len(trees)] {
		maker, err := AuthorityFromKey(key(n).Serialize())
		check(err)
		lookup, err = maker.Identity.SignTransaction(ctx, lookup, nil)
		check(err)
	}
	g := OfflineGrant{Publication: source.Bytes(), PendingProof: lookup}
	build := func(inputs []Lock, outputs []*btcwire.TxOut) (Submission, error) {
		return buildOfflinePairing(arb.CheckpointScript, bond, policy.sale, inputs, outputs, fills, g, nil)
	}
	unsigned, err := build(points, outs)
	check(err)
	if !sellerOffer {
		if _, err := build(points, append(outs, pub.TxOut[1])); err == nil {
			t.Fatal("accepted buyer change")
		}
		if _, err := build(append(points, Lock{Vout: 1}), outs); err == nil {
			t.Fatal("accepted extra buyer input")
		}
		if _, err := build(points, []*btcwire.TxOut{btcwire.NewTxOut(points[0].Value-1, pk)}); err == nil {
			t.Fatal("accepted reduced buyer deposit")
		}
	}
	digest := sha256.New()
	digest.Write(policy.scope[:])
	for _, cpRaw := range unsigned.CheckpointTxs {
		cp, err := ParsePSBT(cpRaw)
		check(err)
		hash := cp.UnsignedTx.TxHash()
		digest.Write(hash[:])
	}
	if sellerOffer {
		digest.Write(policy.change[2:])
	}
	digest.Write(mustKeyBytes(d.Maker.Key))
	digest.Write(scriptNumber(d.LatestMatchAt + d.DirectFunding.FundingWindow))
	digest.Write(scriptNumber(policy.limit))
	permit, err := schnorr.Sign(key(4), digest.Sum(nil))
	check(err)
	consent := sign(makerKey, "pair_bond", pairingApproval{Generation: d.Generation, Locks: points[:1], LimitSats: d.OfflinePairing.LimitSats, Permit: hex.EncodeToString(permit.Serialize())})
	g.Consent = consent
	p := TradePayload{OfflineGrant: &g, OfflinePairing: d.OfflinePairing, Locks: points[:1], Operation: pub.TxID()}
	before := d
	before.OfflinePairing = nil
	_, reserved, err := ProposeContribution(trade, before, sign(makerKey, "funding", p).Command, p, 1800000000)
	check(err)
	d.BuyerPermit, d.SalePermit = reserved.BuyerPermit, reserved.SalePermit
	check(arb.ValidateOfflineGrant(trade, d, p))
	missing := p
	missing.OfflineGrant = nil
	if !sellerOffer && arb.ValidateOfflineGrant(trade, d, missing) == nil {
		t.Fatal("accepted a buyer deposit without its permit")
	}
	bad := d
	bad.BuyerPermit, bad.SalePermit = "", ""
	if arb.ValidateOfflineGrant(trade, bad, p) == nil {
		t.Fatal("accepted a missing permit")
	}
	bad = d
	bad.OfflinePairing = &OfflinePairing{LimitSats: "1"}
	if _, err := offlinePolicy(trade, bad); err == nil {
		t.Fatal("accepted a different limit")
	}
	bad = d
	bad.DirectFunding.AutoPairBuyer = sellerOffer
	if _, err := offlinePolicy(trade, bad); err == nil {
		t.Fatal("accepted a different maker role")
	}

	// A smaller match keeps the full maker deposit, and the seller contributes
	// principal plus their own deposit. The payout must still wait for the buyer.
	network, _ := deployment.BitcoinNetwork(Network)
	address, err := btcutil.NewAddressTaproot(mustKeyBytes(public(6)), network)
	check(err)
	d.Taker = &Participant{Actor: actor(takerKey), Key: public(5), PayoutKey: public(6), Chat: public(9), BitcoinAddress: address.EncodeAddress()}
	d.Taker.Address, err = ReceivingAddress(d.Taker.PayoutKey, d.Operator)
	check(err)
	d.FeeAddress, err = ReceivingAddress(public(11), d.Operator)
	check(err)
	trade.Taker, trade.State = &d.Taker.Actor, "matched"
	d.MatchedAt = 1800000000
	d.FundingDeadline = d.MatchedAt + d.DirectFunding.FundingWindow
	match, err := arb.SignMatch(ctx, trade.Id, d)
	check(err)
	d.MatchProof = &match
	rate, err := arb.SignRate(ctx, wire.ExchangeRate{Currency: "USD", Rate: "100000", Source: wire.MarketRateSource, AsOf: "2026-01-01T00:00:00Z"})
	check(err)
	d.AcceptedRate = &rate
	PutDetails(&trade, d)
	trade, err = SelectAmount(trade, "10000")
	check(err)
	target, err := takeContributionTarget(trade, d)
	check(err)
	target.Txid = public(10)
	d.Locks = []Lock{points[0], target}
	payload := TradePayload{Person: d.Taker, Generation: d.Generation, Principal: trade.PrincipalSats, Fiat: trade.FiatMinor, Currency: trade.FiatCurrency,
		Policy: trade.PolicyId, DirectFunding: &d.DirectFunding, Rate: d.AcceptedRate, PaymentOptions: d.PaymentOptions, PaymentMethod: d.PaymentMethod,
		LatestMatchAt: d.LatestMatchAt, Reserve: d.Reserve, Locks: d.Locks[1:], Payout: &Submission{},
		TimeoutReturn: &TimeoutReturnApproval{ID: "e9c7b5be-33a2-4b01-b286-30b11573491b"}}
	if joint {
		testJointTake(t, arb, trade, d, g, payload, makerKey, takerKey)
		return
	}
	take := sign(takerKey, "match", payload)
	d.TakerConsent = &take
	PutDetails(&trade, d)
	pair, operator, err := arb.offlineBundle(trade, d, g)
	check(err)
	tx, err := ParsePSBT(pair.SignedArkTx)
	check(err)
	if len(pair.CheckpointTxs) != 1 || len(tx.Inputs) != 1 || len(tx.Outputs) != 3 || tx.UnsignedTx.TxOut[0].Value != points[0].Value || hex.EncodeToString(tx.UnsignedTx.TxOut[0].PkScript) != target.Script {
		t.Fatal("buyer pairing differs from the exact original deposit and seller escrow")
	}
	signed, err := arb.signPayout(ctx, pair)
	check(err)
	check(verifyOfflinePairing(pair, signed, operator...))
	pending := d
	pending.OfflinePairing = &OfflinePairing{LimitSats: "0", Operation: tx.UnsignedTx.TxID()}
	pending.PairingConsent, pending.Released, pending.Outcome = &consent, &signed, "pairing"
	replacement, err := PairingLock(trade, pending)
	check(err)
	if err := arb.VerifySavedPairing(trade, pending, replacement); err != errPairedApproval {
		t.Fatalf("expected missing seller timeout on recovery, got %v", err)
	}

	// The ordinary and conflict returns are authorized. A third approval
	// covers the new bond only. Its absence must never undo the match.
	ordinary, conflict := timeoutConsents(trade, d, d.Locks)
	RecordPairing(&pending, replacement)
	paired, _ := timeoutConsents(trade, pending, pending.Locks)
	approve := func(c wire.SignedTradeCommand) string {
		return hex.EncodeToString(ed25519.Sign(takerKey, TradeCommandBytes(c.Command)))
	}
	payload.TimeoutReturn.Signature = approve(ordinary)
	payload.TimeoutReturn.ConflictSignature = approve(conflict)
	for _, tc := range []struct {
		name, signature string
		penalty         *Submission
	}{
		{"missing consent", "", nil},
		{"replayed consent", approve(conflict), nil},
		{"missing penalty", approve(paired), nil},
		{"wrong penalty", approve(paired), &signed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			payload.TimeoutReturn.PairedSignature, payload.PairedPenalty = tc.signature, tc.penalty
			take = sign(takerKey, "match", payload)
			PutDetails(&trade, d)
			if !CanRecoverOfflinePairing(trade, d) {
				t.Fatal("missing unpaired timeout approvals")
			}
			got, signer, err := arb.PrepareOfflinePairing(trade, d, g)
			if err != nil || signer != nil || got.Details != trade.Details || got.State != "matched" {
				t.Fatalf("did not preserve the original funded match: %v", err)
			}
			got.Revision = ordinary.Command.ExpectedRevision
			if _, ok := AutomaticTimeout(got, d, d.FundingDeadline); !ok {
				t.Fatal("lost the ordinary seller timeout")
			}
		})
	}
	broken := g
	broken.PendingProof = ""
	if _, signer, err := arb.PrepareOfflinePairing(trade, d, broken); err == nil || signer != nil {
		t.Fatal("suppressed invalid grant")
	}
}

func TestOfflineSaleActivation(t *testing.T) {
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	key := func(n byte) *btcec.PrivateKey {
		k, _ := btcec.PrivKeyFromBytes(bytes.Repeat([]byte{n}, 32))
		return k
	}
	public := func(n byte) string { return hex.EncodeToString(schnorr.SerializePubKey(key(n).PubKey())) }
	arb, err := AuthorityFromKey(key(2).Serialize())
	check(err)
	op, err := Key(public(3))
	check(err)
	unroll, err := (&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{op}}, Locktime: arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: 512}}).Script()
	check(err)
	arb.CheckpointScript = hex.EncodeToString(unroll)
	actor := func(k ed25519.PrivateKey) string { return hex.EncodeToString(k.Public().(ed25519.PublicKey)) }
	seller, buyer := ed25519.NewKeyFromSeed(key(7).Serialize()), ed25519.NewKeyFromSeed(key(8).Serialize())
	amount, fiat := "100000", "10000"
	trade := wire.Trade{Id: "821f691a-3964-42f0-862e-f424d3f0b9ec", Revision: "1", PolicyId: PolicyID, State: "draft", Maker: actor(seller), MakerRole: "seller",
		MinimumSats: &amount, MaximumSats: &amount, MaximumFiatMinor: &fiat, PrincipalSats: amount, FiatMinor: fiat, FiatCurrency: "USD"}
	sign := func(k ed25519.PrivateKey, action wire.TradeCommandAction, revision string, value any) wire.SignedTradeCommand {
		payload, err := json.Marshal(value)
		check(err)
		c := wire.TradeCommand{Actor: actor(k), TradeId: trade.Id, Action: action, CommandId: "bfe28a96-bfe7-49b9-9ccb-b25501f61158", Coordinator: Coordinator, Network: Network, ExpectedRevision: revision, Payload: string(payload)}
		return wire.SignedTradeCommand{Command: c, Signature: hex.EncodeToString(ed25519.Sign(k, TradeCommandBytes(c)))}
	}
	const now = 1800000000
	d := TradeDetails{Generation: "421f691a-3964-42f0-862e-f424d3f0b9ec", MinimumFiat: fiat, Delay: 512, Operator: public(3),
		Arbiter: arb.PublicKey, Reserve: EscrowReserve, LatestMatchAt: now + 3600,
		PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}},
		DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow}}
	d.Maker = Participant{Actor: trade.Maker, Key: public(1), PayoutKey: public(4)}
	d.Maker.Address, err = ReceivingAddress(d.Maker.PayoutKey, d.Operator)
	check(err)
	d.MakerConsent = sign(seller, "draft", "0", TradePayload{Person: &d.Maker, MakerRole: "seller", Generation: d.Generation,
		Principal: amount, Fiat: fiat, MinimumFiat: fiat, Currency: trade.FiatCurrency, Policy: trade.PolicyId,
		LatestMatchAt: d.LatestMatchAt, DirectFunding: &d.DirectFunding})
	d.OfflinePairing = &OfflinePairing{LimitSats: "110000"}
	policy, err := offlinePolicy(trade, d)
	check(err)
	bond, err := Contract(trade, d, "maker_bond")
	check(err)
	pk, err := ContractScript(trade, d, "maker_bond")
	check(err)
	parent := func(seed byte, value int64, script []byte) (*btcwire.MsgTx, []byte) {
		tx := btcwire.NewMsgTx(3)
		tx.AddTxIn(btcwire.NewTxIn(&btcwire.OutPoint{Hash: chainhash.Hash{seed}}, nil, nil))
		tx.AddTxOut(btcwire.NewTxOut(value, script))
		tx.AddTxOut(btcwire.NewTxOut(1500, policy.change))
		var raw bytes.Buffer
		check(tx.SerializeNoWitness(&raw))
		return tx, raw.Bytes()
	}
	pub, publication := parent(1, Bond(trade, "maker_bond"), pk)
	coin, err := policy.coin(pub.TxID(), SaleSource{})
	check(err)
	sale, salePublication := parent(2, coin.Value, mustKeyBytes(coin.Script))
	points, proof := pairingLookup(t, pub, sale, policy.program, bond, policy.sale)
	before := d
	before.OfflinePairing = nil
	funding := TradePayload{Generation: d.Generation, Locks: points[:1], Operation: pub.TxID(), OfflinePairing: d.OfflinePairing}
	_, reserved, err := ProposeContribution(trade, before, sign(seller, "funding", "1", funding).Command, funding, now)
	check(err)
	check(arb.ValidateOfflineGrant(trade, reserved, funding))
	trade.Revision = "2"
	trade, d, err = ProposeContribution(trade, reserved, sign(seller, "publish", "2", funding).Command, funding, now)
	check(err)
	trade.Revision, d.PublicUntil = "3", now+1800
	actual, err := arb.ApprovedSaleCoin(trade, d, SaleSource{Txid: sale.TxID()})
	check(err)
	if actual != points[1] || actual.Vout != 0 || actual.Txid == pub.TxID() {
		t.Fatal("observed the publication change instead of the approved sale")
	}
	raw, err := proof.B64Encode()
	check(err)
	for _, n := range []byte{1, 4} {
		signer, err := AuthorityFromKey(key(n).Serialize())
		check(err)
		raw, err = signer.Identity.SignTransaction(ctx, raw, nil)
		check(err)
	}
	grant := OfflineGrant{Publication: publication, SalePublication: salePublication, PendingProof: raw}
	outputs := []*btcwire.TxOut{btcwire.NewTxOut(105000, policy.change), btcwire.NewTxOut(10330, policy.change)}
	template, err := buildOfflinePairing(arb.CheckpointScript, bond, policy.sale, points, outputs, []fillInput{{policy.program, [][]byte{{1}}}, {policy.program, [][]byte{{1}}}}, grant, nil)
	check(err)
	digest := sha256.New()
	digest.Write(policy.scope[:])
	for i, encoded := range template.CheckpointTxs {
		cp, err := ParsePSBT(encoded)
		check(err)
		point := cp.UnsignedTx.TxIn[0].PreviousOutPoint
		if point.Hash.String() != points[i].Txid || point.Index != 0 {
			t.Fatal("wrong parent spent")
		}
		hash := cp.UnsignedTx.TxHash()
		digest.Write(hash[:])
	}
	digest.Write(policy.change[2:])
	digest.Write(mustKeyBytes(d.Maker.Key))
	digest.Write(scriptNumber(d.LatestMatchAt + d.DirectFunding.FundingWindow))
	digest.Write(scriptNumber(policy.limit))
	permit, err := schnorr.Sign(key(4), digest.Sum(nil))
	check(err)
	approval := pairingApproval{Generation: d.Generation, Locks: d.Locks, LimitSats: d.OfflinePairing.LimitSats,
		Permit: hex.EncodeToString(permit.Serialize()), SaleTxid: sale.TxID()}
	grant.Consent = sign(seller, "pair_bond", "1", approval)
	activate := func(g OfflineGrant) wire.TradeCommand {
		return sign(seller, "activate_sale", trade.Revision, map[string]any{"generation": d.Generation, "locks": d.Locks, "offlineGrant": g}).Command
	}
	command := activate(grant)
	check(arb.ValidateSaleActivation(trade, d, command, now))
	paused := trade
	paused.State, paused.Revision = "paused", "4"
	if arb.ValidateSaleActivation(paused, d, command, now) == nil || arb.ValidateSaleActivation(trade, d, command, d.PublicUntil) == nil {
		t.Fatal("accepted a stale or expired registration")
	}
	trade.Revision = "4"
	check(arb.ValidateSaleActivation(paused, d, activate(grant), now))
	for name, change := range map[string]func(*OfflineGrant){
		"missing source": func(g *OfflineGrant) { g.SalePublication = nil },
		"swapped source": func(g *OfflineGrant) { g.SalePublication = g.Publication },
		"bad lookup":     func(g *OfflineGrant) { g.PendingProof = "" },
		"wrong draft":    func(g *OfflineGrant) { g.Consent = sign(seller, "pair_bond", "3", approval) },
		"other owner":    func(g *OfflineGrant) { g.Consent = sign(buyer, "pair_bond", "1", approval) },
		"other permit": func(g *OfflineGrant) {
			p := approval
			p.Permit = public(8) + public(9)
			g.Consent = sign(seller, "pair_bond", "1", p)
		},
		"other sale": func(g *OfflineGrant) {
			p := approval
			p.SaleTxid = public(6)
			g.Consent = sign(seller, "pair_bond", "1", p)
		},
	} {
		invalid := grant
		change(&invalid)
		if arb.ValidateSaleActivation(paused, d, activate(invalid), now) == nil {
			t.Fatalf("accepted %s", name)
		}
	}

	// After the match even a restart must reconstruct the exact same
	// delegated spend with a separate previous transaction on each input.
	trade.Revision = "5"
	network, _ := deployment.BitcoinNetwork(Network)
	address, err := btcutil.NewAddressTaproot(mustKeyBytes(public(6)), network)
	check(err)
	d.Taker = &Participant{Actor: actor(buyer), Key: public(5), PayoutKey: public(6), Chat: public(9), BitcoinAddress: address.EncodeAddress()}
	d.Taker.Address, err = ReceivingAddress(d.Taker.PayoutKey, d.Operator)
	check(err)
	d.FeeAddress, err = ReceivingAddress(public(11), d.Operator)
	check(err)
	trade.Taker, trade.State = &d.Taker.Actor, "matched"
	d.MatchedAt, d.FundingDeadline = now, now+d.DirectFunding.FundingWindow
	match, err := arb.SignMatch(ctx, trade.Id, d)
	check(err)
	d.MatchProof = &match
	rate, err := arb.SignRate(ctx, wire.ExchangeRate{Currency: "USD", Rate: "100000", Source: wire.MarketRateSource, AsOf: "2026-01-01T00:00:00Z"})
	check(err)
	d.AcceptedRate = &rate
	target, err := takeContributionTarget(trade, d)
	check(err)
	target.Txid = public(10)
	d.Locks = []Lock{points[0], target}
	take := sign(buyer, "match", trade.Revision, TradePayload{Person: d.Taker, Generation: d.Generation, Principal: amount, Fiat: fiat, Currency: trade.FiatCurrency,
		Policy: trade.PolicyId, DirectFunding: &d.DirectFunding, Rate: d.AcceptedRate, PaymentOptions: d.PaymentOptions, PaymentMethod: d.PaymentMethod,
		LatestMatchAt: d.LatestMatchAt, Reserve: d.Reserve, Locks: d.Locks[1:]})
	d.TakerConsent = &take
	PutDetails(&trade, d)
	_, commit, err := arb.PrepareOfflinePairing(trade, d, grant)
	check(err)
	if commit == nil {
		t.Fatal("missing signer for approved sale")
	}
	paired, err := commit(ctx)
	check(err)
	saved, err := ReadDetails(paired)
	check(err)
	lock, err := PairingLock(paired, saved)
	check(err)
	check(arb.VerifySavedPairing(paired, saved, lock))
	tx, err := ParsePSBT(saved.Released.SignedArkTx)
	check(err)
	if lock.Value != 105000 || tx.UnsignedTx.TxOut[1].Value != 10330 {
		t.Fatal("sale changed escrow or seller change")
	}
	for _, field := range tx.Inputs[1].Unknowns {
		if bytes.Equal(field.Key, []byte("\xdeprevarktx")) {
			field.Value = publication
		}
	}
	saved.Released.SignedArkTx, err = tx.B64Encode()
	check(err)
	if arb.VerifySavedPairing(paired, saved, lock) == nil {
		t.Fatal("accepted substituted previous sale transaction on restart")
	}
}
