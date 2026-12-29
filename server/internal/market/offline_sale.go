package market

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"slices"
	"strconv"
	"strings"

	"arket/server/internal/wire"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/chaincfg/chainhash"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
)

// Only the cap is public at listing. The private proof is delivered with
// the funding reservation, before a deposit can be broadcast.
type OfflineSale = wire.OfflineSale
type OfflineGrant = wire.OfflineGrant

func offlineScriptHash(program []byte) []byte {
	return chainhash.TaggedHash([]byte("ArkScriptHash"), program)[:]
}

func offlineOperatorKey(operator string, program []byte) (*btcec.PublicKey, error) {
	key, err := Key(operator)
	if err != nil || len(program) == 0 {
		return nil, errors.New("missing sale operator key or program")
	}
	var base, tweak, point btcec.JacobianPoint
	var scalar btcec.ModNScalar
	scalar.SetByteSlice(offlineScriptHash(program))
	key.AsJacobian(&base)
	btcec.ScalarBaseMultNonConst(&scalar, &tweak)
	btcec.AddNonConst(&base, &tweak, &point)
	if point.Z.IsZero() {
		return nil, errors.New("invalid sale operator key")
	}
	point.ToAffine()
	return btcec.NewPublicKey(&point.X, &point.Y), nil
}

type salePolicy struct {
	scope           [32]byte
	program, change []byte
	limit           int64
	fill            *script.MultisigClosure
	sale            *script.TapscriptsVtxoScript
}

func offlinePolicy(t wire.Trade, d TradeDetails) (salePolicy, error) {
	var empty salePolicy
	invalid := errors.New("invalid automatic sale terms")
	if d.OfflineSale == nil || t.MakerRole != "seller" || t.MaximumSats == nil || t.MinimumSats == nil || *t.MinimumSats != *t.MaximumSats ||
		t.MaximumFiatMinor == nil || d.MinimumFiat != *t.MaximumFiatMinor || d.MinimumFiat != t.FiatMinor ||
		!d.ValidFundingTerms() || d.DirectFunding.AutoPairBuyer || d.DirectFunding.AutoPairSellerMaxSats != "" ||
		d.Delay < 512 || d.Delay > 65535*512 || d.Delay%512 != 0 || !ValidID(t.Id) || !ValidID(d.Generation) {
		return empty, invalid
	}
	current, err := Decimal(*t.MaximumSats)
	if err != nil || current <= 0 || current > economics(t.Economics).MaxSats {
		return empty, invalid
	}
	limit := min(current+current/10, economics(t.Economics).MaxSats)
	if strconv.FormatInt(limit, 10) != d.OfflineSale.LimitSats {
		return empty, invalid
	}
	operator, err := Key(d.Operator)
	if err != nil {
		return empty, invalid
	}
	arb, err := contractKey(d.Arbiter, operator)
	if err != nil {
		return empty, invalid
	}
	seller, err := contractKey(d.Maker.Key, arb, operator)
	if err != nil {
		return empty, invalid
	}
	owner, err := contractKey(d.Maker.PayoutKey, seller, arb, operator)
	if err != nil {
		return empty, invalid
	}
	change, err := AddressScript(d.Maker.Address, d.Operator)
	if err != nil || !txscript.IsPayToTaproot(change) {
		return empty, invalid
	}
	cutoff := d.LatestMatchAt + d.DirectFunding.FundingWindow
	bond := Bond(t, "maker_bond")
	scope := sha256.Sum256([]byte(strings.Join([]string{"arket.offline-sale.v1", Network, Coordinator, t.Id, d.Generation, d.MakerConsent.Signature,
		strconv.FormatInt(cutoff, 10), d.OfflineSale.LimitSats}, "|")))
	data := map[string][]byte{"$scope": scope[:], "$seller": schnorr.SerializePubKey(seller), "$owner": schnorr.SerializePubKey(owner),
		"$arbiter": schnorr.SerializePubKey(arb), "$provider": schnorr.SerializePubKey(operator), "$change.program": change[2:]}
	ints := map[string]int64{"$bond": bond, "$maximum": limit, "$cutoff": cutoff, "$balance": limit + dust, "$change.version": 1, "$delay": 1<<22 | d.Delay/512}
	var program []byte
	for _, token := range offlineSaleTemplate {
		if token[0] != '$' {
			run, err := hex.DecodeString(token)
			if err != nil {
				return empty, invalid
			}
			program = append(program, run...)
			continue
		}
		builder := txscript.NewScriptBuilder()
		if b, ok := data[token]; ok {
			builder.AddData(b)
		} else if n, ok := ints[token]; ok {
			builder.AddInt64(n)
		} else {
			return empty, invalid
		}
		run, err := builder.Script()
		if err != nil {
			return empty, invalid
		}
		program = append(program, run...)
	}
	key, err := offlineOperatorKey(d.Operator, program)
	if err != nil {
		return empty, err
	}
	fill := &script.MultisigClosure{PubKeys: []*btcec.PublicKey{arb, key}}
	delay := arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: uint32(d.Delay)}
	sale := &script.TapscriptsVtxoScript{Closures: []script.Closure{
		&script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner, operator}},
		&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner}}, Locktime: delay},
		fill,
	}}
	return salePolicy{scope, program, change, limit, fill, sale}, nil
}

func (p salePolicy) coin(id string) (Lock, error) {
	tap, _, err := p.sale.TapTree()
	if err != nil {
		return Lock{}, err
	}
	pk, err := script.P2TRScript(tap)
	return Lock{Role: "wallet:0", Txid: id, Vout: 1, Value: p.limit + dust, Script: hex.EncodeToString(pk)}, err
}

// The operator enforces the program, while Bitcoin enforces the two
// signatures. Both signers acting together could bypass these conditions.
// The only spend we sign is rebuilt from the original grant and winning take.
func (a *Authority) offlineBundle(t wire.Trade, d TradeDetails, g OfflineGrant) (Submission, string, error) {
	var empty Submission
	invalid := errors.New("automatic funding approval differs from the sale")
	policy, err := offlinePolicy(t, d)
	if err != nil || d.Arbiter != a.PublicKey || d.MakerBondPaired || len(d.Locks) < 1 || d.Locks[0].Vout != 0 || d.Locks[0].Role != "maker_bond" || d.Locks[0].Value != Bond(t, "maker_bond") ||
		!ValidKey(d.Locks[0].Txid) || len(g.Publication) > 10000 || len(g.PendingProof) > 128000 {
		return empty, "", invalid
	}
	c := g.Consent.Command
	var approved struct {
		Generation string `json:"generation"`
		Locks      []Lock `json:"locks"`
		LimitSats  string `json:"limitSats"`
		Permit     string `json:"permit"`
	}
	if !ValidateTradeCommand(c) || g.Consent.Recovery != nil || g.Consent.TakeObservation != nil || c.Action != "pair_bond" ||
		c.Actor != t.Maker || c.TradeId != t.Id || len(c.Payload) > 1024 || !Verify(c.Actor, g.Consent.Signature, TradeCommandBytes(c)) ||
		!decodeSignedObject(c.Payload, &approved) || !slices.Equal(approved.Locks, d.Locks[:1]) || approved.Generation != d.Generation ||
		approved.LimitSats != d.OfflineSale.LimitSats || !hexSignature.MatchString(approved.Permit) {
		return empty, "", invalid
	}
	coin, err := policy.coin(d.Locks[0].Txid)
	if err != nil {
		return empty, "", err
	}
	bond, err := Contract(t, d, "maker_bond")
	if err != nil {
		return empty, "", err
	}
	price, err := Decimal(t.PrincipalSats)
	if err != nil || price < 990 || price > policy.limit {
		return empty, "", invalid
	}
	permit := mustKeyBytes(approved.Permit)
	// At reservation only the checkpoint IDs are known. No signature is
	// made on the temporary template. A match always fills in the real key.
	destination := policy.change
	witness := [][]byte{permit}
	if t.State == "matched" {
		if d.Taker == nil || t.Taker == nil || d.Taker.Actor != *t.Taker || len(d.Locks) != 2 || d.Taker.Key == d.Maker.PayoutKey ||
			d.Locks[1].Role != "taker_bond" || d.Locks[1].Value != Bond(t, "taker_bond") || VerifyMatch(t.Id, d, a.PublicKey) != nil ||
			d.FundingDeadline != d.MatchedAt+d.DirectFunding.FundingWindow || d.TakerConsent == nil {
			return empty, "", invalid
		}
		// The match stamp authenticates timing. The independent take signature
		// binds this buyer, exact deposit, chosen method and exchange rate.
		selected, _, take, err := takeCandidate(t, *d.TakerConsent)
		if err != nil || *take.Person != *d.Taker || !slices.Equal(take.Locks, d.Locks[1:]) ||
			selected.PrincipalSats != t.PrincipalSats || selected.FiatMinor != t.FiatMinor ||
			take.PaymentMethod != d.PaymentMethod || d.AcceptedRate == nil || *take.Rate != *d.AcceptedRate {
			return empty, "", invalid
		}
		escrow, err := Contract(t, d, "taker_bond")
		if err != nil {
			return empty, "", err
		}
		pub, _, err := escrow.TapTree()
		if err != nil {
			return empty, "", err
		}
		destination, err = script.P2TRScript(pub)
		if err != nil || hex.EncodeToString(destination) != d.Locks[1].Script {
			return empty, "", invalid
		}
		// The compiler places the first witness argument on top of the stack.
		amount, _ := txscript.NewScriptBuilder().AddInt64(price).Script()
		witness = [][]byte{pub.SerializeCompressed(), permit, amount[1:], mustKeyBytes(d.Taker.Key)}
	} else if t.State != "draft" || c.ExpectedRevision != t.Revision {
		return empty, "", invalid
	}
	outs := []*btcwire.TxOut{btcwire.NewTxOut(d.Locks[0].Value+price, destination), btcwire.NewTxOut(coin.Value-price, policy.change)}
	bundle, err := buildOfflinePairing(a.CheckpointScript, bond, policy.sale, []Lock{d.Locks[0], coin}, outs, policy.program, witness, g.Publication, g.PendingProof)
	if err != nil {
		return empty, "", err
	}
	digest := sha256.New()
	digest.Write(policy.scope[:])
	for _, encoded := range bundle.CheckpointTxs {
		cp, err := ParsePSBT(encoded)
		if err != nil {
			return empty, "", err
		}
		hash := cp.UnsignedTx.TxHash()
		digest.Write(hash[:])
	}
	sig, err := schnorr.ParseSignature(permit)
	owner, _ := Key(d.Maker.PayoutKey)
	if err != nil || !sig.Verify(digest.Sum(nil), owner) {
		return empty, "", invalid
	}
	return bundle, hex.EncodeToString(schnorr.SerializePubKey(policy.fill.PubKeys[1])), nil
}

func (a *Authority) ValidateOfflineGrant(t wire.Trade, d TradeDetails, p TradePayload) error {
	if p.OfflineGrant == nil || p.OfflineSale == nil || len(p.Locks) != 1 || d.OfflineSale == nil || d.OfflineSale.Operation != "" {
		return errors.New("missing automatic funding permission")
	}
	d.Locks = p.Locks
	_, _, err := a.offlineBundle(t, d, *p.OfflineGrant)
	return err
}

func (a *Authority) OfflineSaleCoin(t wire.Trade, d TradeDetails) (Lock, error) {
	p, err := offlinePolicy(t, d)
	if err != nil || d.Arbiter != a.PublicKey || len(d.Locks) != 1 {
		return Lock{}, errors.New("missing sale deposit")
	}
	return p.coin(d.Locks[0].Txid)
}

// Reserve the two exact inputs before issuing any signature. Matching can
// still proceed with ordinary manual funding if either input is unavailable.
func (a *Authority) PrepareOfflinePairing(t wire.Trade, d TradeDetails, g OfflineGrant) (wire.Trade, func(context.Context) (wire.Trade, error), error) {
	if t.State != "matched" || d.Outcome != "" || d.PairingConsent != nil || d.Released != nil || d.OfflineSale == nil || d.OfflineSale.Operation != "" {
		return t, nil, errors.New("sale is not waiting for funding")
	}
	bundle, key, err := a.offlineBundle(t, d, g)
	if err != nil {
		return t, nil, err
	}
	ark, err := ParsePSBT(bundle.SignedArkTx)
	if err != nil {
		return t, nil, err
	}
	d.Outcome, d.PairingConsent, d.Released = "pairing", &g.Consent, &bundle
	d.OfflineSale = &OfflineSale{LimitSats: d.OfflineSale.LimitSats, Operation: ark.UnsignedTx.TxID()}
	PutDetails(&t, d)
	return t, func(ctx context.Context) (wire.Trade, error) {
		signed, err := a.signPayout(ctx, bundle)
		if err != nil {
			return wire.Trade{}, err
		}
		if err := verifyOfflinePairing(bundle, signed, key); err != nil {
			return wire.Trade{}, err
		}
		d.Released = &signed
		PutDetails(&t, d)
		return t, nil
	}, nil
}

func (d TradeDetails) OfflinePaired() bool {
	return d.OfflineSale != nil && d.OfflineSale.Operation != ""
}

func PairingOperator(t wire.Trade, d TradeDetails) (string, error) {
	if !d.OfflinePaired() {
		return d.Operator, nil
	}
	policy, err := offlinePolicy(t, d)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(schnorr.SerializePubKey(policy.fill.PubKeys[1])), nil
}

// After a restart the original grant is reconstructible from the retained
// transaction. Strip only the arbiter's signature from the owner's lookup.
func (a *Authority) verifySavedOfflinePairing(t wire.Trade, d TradeDetails, lock Lock) error {
	invalid := errors.New("invalid retained automatic sale")
	tx, err := ParsePSBT(d.Released.SignedArkTx)
	if err != nil || len(tx.Inputs) != 2 || d.OfflineSale.Operation != lock.Txid {
		return invalid
	}
	grant := OfflineGrant{Consent: *d.PairingConsent}
	for _, field := range tx.Inputs[0].Unknowns {
		if bytes.Equal(field.Key, []byte("\xdeprevarktx")) {
			grant.Publication = field.Value
		}
	}
	proof, err := ParsePSBT(d.Released.PendingProof)
	if err != nil || len(proof.Inputs) != 3 {
		return invalid
	}
	for i := 0; i < 2; i++ {
		in := &proof.Inputs[i]
		in.TaprootScriptSpendSig = slices.DeleteFunc(in.TaprootScriptSpendSig, func(sig *psbt.TaprootScriptSpendSig) bool {
			return hex.EncodeToString(sig.XOnlyPubKey) == a.PublicKey
		})
	}
	grant.PendingProof, err = proof.B64Encode()
	if err != nil {
		return err
	}
	bundle, key, err := a.offlineBundle(t, d, grant)
	if err != nil {
		return err
	}
	return verifyOfflinePairing(bundle, *d.Released, key)
}
