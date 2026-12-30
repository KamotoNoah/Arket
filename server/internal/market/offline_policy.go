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

// The private lookup proof stays with the funding reservation. For a buyer
// offer, the taker needs the permit to reconstruct the paired bond in advance.
type OfflinePairing = wire.OfflinePairing
type OfflineGrant = wire.OfflineGrant

type pairingApproval struct {
	Generation string `json:"generation"`
	Locks      []Lock `json:"locks"`
	LimitSats  string `json:"limitSats"`
	Permit     string `json:"permit"`
	SaleTxid   string `json:"saleTxid,omitempty"`
}

// An empty Txid denotes the original publication's second output. A
// pending sale has no approved output. Neither is evidence of spendability.
type SaleSource struct {
	Pending bool
	Txid    string
}

func ApprovedSaleSource(consent wire.SignedTradeCommand) (SaleSource, error) {
	var approved pairingApproval
	if !decodeSignedObject(consent.Command.Payload, &approved) || approved.SaleTxid != "" && !ValidKey(approved.SaleTxid) {
		return SaleSource{}, errors.New("invalid sale approval")
	}
	return SaleSource{Txid: approved.SaleTxid}, nil
}

// Extract only the public permit. ValidateOfflineGrant binds it to the consent,
// generation and exact publication checkpoint before the reservation can commit.
func BuyerPermit(p TradePayload) string {
	var approved pairingApproval
	if p.OfflineGrant == nil || !decodeSignedObject(p.OfflineGrant.Consent.Command.Payload, &approved) || !hexSignature.MatchString(approved.Permit) {
		return ""
	}
	return approved.Permit
}

func offlineScriptHash(program []byte) []byte {
	return chainhash.TaggedHash([]byte("ArkScriptHash"), program)[:]
}

func offlineOperatorKey(operator string, program []byte) (*btcec.PublicKey, error) {
	key, err := Key(operator)
	if err != nil || len(program) == 0 {
		return nil, errors.New("missing pairing operator key or program")
	}
	var base, tweak, point btcec.JacobianPoint
	var scalar btcec.ModNScalar
	scalar.SetByteSlice(offlineScriptHash(program))
	key.AsJacobian(&base)
	btcec.ScalarBaseMultNonConst(&scalar, &tweak)
	btcec.AddNonConst(&base, &tweak, &point)
	if point.Z.IsZero() {
		return nil, errors.New("invalid pairing operator key")
	}
	point.ToAffine()
	return btcec.NewPublicKey(&point.X, &point.Y), nil
}

type pairingPolicy struct {
	scope           [32]byte
	program, change []byte
	limit           int64
	fill            *script.MultisigClosure
	sale            *script.TapscriptsVtxoScript
}

func offlinePolicy(t wire.Trade, d TradeDetails) (pairingPolicy, error) {
	var empty pairingPolicy
	invalid := errors.New("invalid automatic pairing terms")
	if d.OfflinePairing == nil || t.MaximumSats == nil || t.MinimumSats == nil || t.MaximumFiatMinor == nil ||
		!d.ValidFundingTerms() || d.DirectFunding.AutoPairSellerMaxSats != "" ||
		d.Delay < 512 || d.Delay > 65535*512 || d.Delay%512 != 0 || !ValidID(t.Id) || !ValidID(d.Generation) {
		return empty, invalid
	}
	current, err := Decimal(*t.MaximumSats)
	if err != nil || current <= 0 || current > economics(t.Economics).MaxSats {
		return empty, invalid
	}
	var limit, balance int64
	switch t.MakerRole {
	case "seller":
		if d.DirectFunding.AutoPairBuyer || d.BuyerPermit != "" || *t.MinimumSats != *t.MaximumSats ||
			d.MinimumFiat != *t.MaximumFiatMinor || d.MinimumFiat != t.FiatMinor {
			return empty, invalid
		}
		limit = min(current+current/10, economics(t.Economics).MaxSats)
		balance = limit + dust
	case "buyer":
		// A buyer always pairs the original deposit in full, including on
		// a partial fill. No wallet input or change is authorized.
		if !d.DirectFunding.AutoPairBuyer {
			return empty, invalid
		}
	default:
		return empty, invalid
	}
	if strconv.FormatInt(limit, 10) != d.OfflinePairing.LimitSats {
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
	maker, err := contractKey(d.Maker.Key, arb, operator)
	if err != nil {
		return empty, invalid
	}
	owner, err := contractKey(d.Maker.PayoutKey, maker, arb, operator)
	if err != nil {
		return empty, invalid
	}
	change, err := AddressScript(d.Maker.Address, d.Operator)
	if err != nil || !txscript.IsPayToTaproot(change) {
		return empty, invalid
	}
	cutoff := d.LatestMatchAt + d.DirectFunding.FundingWindow
	bond := Bond(t, "maker_bond")
	scope := sha256.Sum256([]byte(strings.Join([]string{"arket.offline-pairing.v1", Network, Coordinator, t.Id, d.Generation, d.MakerConsent.Signature,
		strconv.FormatInt(cutoff, 10), d.OfflinePairing.LimitSats}, "|")))
	data := map[string][]byte{"$scope": scope[:], "$maker": schnorr.SerializePubKey(maker), "$owner": schnorr.SerializePubKey(owner),
		"$arbiter": schnorr.SerializePubKey(arb), "$provider": schnorr.SerializePubKey(operator), "$change.program": change[2:]}
	ints := map[string]int64{"$bond": bond, "$maximum": limit, "$cutoff": cutoff, "$balance": balance, "$change.version": 1, "$delay": 1<<22 | d.Delay/512}
	var program []byte
	for _, token := range offlinePairingTemplate {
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
	if t.MakerRole == "buyer" {
		return pairingPolicy{scope: scope, program: program, change: change, fill: fill}, nil
	}
	delay := arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: uint32(d.Delay)}
	sale := &script.TapscriptsVtxoScript{Closures: []script.Closure{
		&script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner, operator}},
		&script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{owner}}, Locktime: delay},
		fill,
	}}
	return pairingPolicy{scope, program, change, limit, fill, sale}, nil
}

func (p pairingPolicy) coin(deposit, saleTxid string) (Lock, error) {
	if p.sale == nil {
		return Lock{}, errors.New("buyer pairing has no sale input")
	}
	point := Lock{Role: "wallet:0", Txid: deposit, Vout: 1, Value: p.limit + dust}
	if saleTxid != "" {
		if !ValidKey(saleTxid) || saleTxid == deposit {
			return Lock{}, errors.New("invalid separate sale transaction")
		}
		point.Txid, point.Vout = saleTxid, 0
	}
	tap, _, err := p.sale.TapTree()
	if err != nil {
		return Lock{}, err
	}
	pk, err := script.P2TRScript(tap)
	point.Script = hex.EncodeToString(pk)
	return point, err
}

// The operator enforces the program, while Bitcoin enforces the two
// signatures. Both signers acting together could bypass these conditions.
// The only spend we sign is rebuilt from the original grant and winning take.
func (a *Authority) offlineBundle(t wire.Trade, d TradeDetails, g OfflineGrant) (Submission, string, error) {
	var empty Submission
	invalid := errors.New("automatic pairing approval differs from the offer")
	policy, err := offlinePolicy(t, d)
	if err != nil || d.Arbiter != a.PublicKey || d.MakerBondPaired || len(d.Locks) < 1 || d.Locks[0].Vout != 0 || d.Locks[0].Role != "maker_bond" || d.Locks[0].Value != Bond(t, "maker_bond") ||
		!ValidKey(d.Locks[0].Txid) || len(g.Publication) > 10000 || len(g.SalePublication) > 10000 || len(g.PendingProof) > 128000 {
		return empty, "", invalid
	}
	c := g.Consent.Command
	var approved pairingApproval
	if !ValidateTradeCommand(c) || g.Consent.Recovery != nil || g.Consent.TakeObservation != nil || c.Action != "pair_bond" ||
		c.Actor != t.Maker || c.TradeId != t.Id || len(c.Payload) > 1024 || !Verify(c.Actor, g.Consent.Signature, TradeCommandBytes(c)) ||
		!decodeSignedObject(c.Payload, &approved) || !slices.Equal(approved.Locks, d.Locks[:1]) || approved.Generation != d.Generation ||
		approved.LimitSats != d.OfflinePairing.LimitSats || !hexSignature.MatchString(approved.Permit) ||
		(approved.SaleTxid != "") != (len(g.SalePublication) > 0) ||
		t.MakerRole == "buyer" && (d.BuyerPermit != approved.Permit || approved.SaleTxid != "") {
		return empty, "", invalid
	}
	if approved.SaleTxid != "" {
		// Activation signs the current listing revision separately. Its
		// pairing receipt still names the original draft, even after pauses.
		previous, err := Decimal(d.MakerConsent.Command.ExpectedRevision)
		if err != nil || !authorizedMakerBond(t, d) || c.ExpectedRevision != strconv.FormatInt(previous+1, 10) ||
			t.State != "listed" && t.State != "paused" && t.State != "matched" {
			return empty, "", invalid
		}
	} else if t.State != "matched" && (t.State != "draft" || c.ExpectedRevision != t.Revision) {
		return empty, "", invalid
	}
	bond, err := Contract(t, d, "maker_bond")
	if err != nil {
		return empty, "", err
	}
	points := []Lock{d.Locks[0]}
	var price int64
	if t.MakerRole == "seller" {
		price, err = Decimal(t.PrincipalSats)
		if err != nil || price < 990 || price > policy.limit {
			return empty, "", invalid
		}
		coin, err := policy.coin(d.Locks[0].Txid, approved.SaleTxid)
		if err != nil {
			return empty, "", err
		}
		points = append(points, coin)
	}
	permit := mustKeyBytes(approved.Permit)
	// At reservation only the checkpoint IDs are known. No signature is
	// made on the temporary template. A match always fills in the real key.
	destination := policy.change
	witness := [][]byte{permit}
	if t.State == "matched" {
		if d.Taker == nil || t.Taker == nil || d.Taker.Actor != *t.Taker || len(d.Locks) != 2 || d.Taker.Key == d.Maker.PayoutKey ||
			d.Locks[1].Role != "taker_bond" || d.Locks[1].Value != LockValue(t, d, "taker_bond") || VerifyMatch(t.Id, d, a.PublicKey) != nil ||
			d.FundingDeadline != d.MatchedAt+d.DirectFunding.FundingWindow || d.TakerConsent == nil {
			return empty, "", invalid
		}
		// The match stamp authenticates timing. The independent take signature
		// binds the taker, exact contribution, chosen method and exchange rate.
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
	}
	outs := []*btcwire.TxOut{btcwire.NewTxOut(points[0].Value+price, destination)}
	if t.MakerRole == "seller" {
		outs = append(outs, btcwire.NewTxOut(points[1].Value-price, policy.change))
	}
	bundle, err := buildOfflinePairing(a.CheckpointScript, bond, policy.sale, points, outs, policy.program, witness, g)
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
	if p.OfflinePairing == nil || len(p.Locks) != 1 || p.Locks[0].Vout != 0 || d.OfflinePairing == nil || d.OfflinePairing.Operation != "" {
		return errors.New("missing automatic funding permission")
	}
	if p.OfflineGrant == nil {
		// ProposeContribution already checked the exact deposit script. A
		// seller can opt into that contract without authorizing a spend yet.
		if t.MakerRole != "seller" || t.State != "draft" || d.Arbiter != a.PublicKey {
			return errors.New("missing automatic funding permission")
		}
		_, err := offlinePolicy(t, d)
		return err
	}
	d.Locks = p.Locks
	_, _, err := a.offlineBundle(t, d, *p.OfflineGrant)
	return err
}

// CanActivateSale is shared by the maker's private status read and admission.
// A pending reservation alone never extends the listing's lifetime.
func CanActivateSale(t wire.Trade, d TradeDetails, now int64) bool {
	return t.MakerRole == "seller" && (t.State == "listed" || t.State == "paused") && t.Taker == nil && d.Taker == nil &&
		d.OfflinePairing != nil && !d.OfflinePaired() && !d.MakerBondPaired && d.Outcome == "" && len(d.Funding) == 0 &&
		d.PublicUntil > now && d.LatestMatchAt > now && len(d.Locks) == 1 && d.Locks[0].Role == "maker_bond" && d.Locks[0].Vout == 0
}

// SaleActivation binds the private command to the live generation and its
// unchanged deposit. Recheck expiry under the same row lock as matching.
func SaleActivation(t wire.Trade, d TradeDetails, c wire.TradeCommand, now int64) (*OfflineGrant, bool) {
	var p struct {
		Generation string        `json:"generation"`
		Locks      []Lock        `json:"locks"`
		Grant      *OfflineGrant `json:"offlineGrant"`
	}
	if c.Action != "activate_sale" || c.TradeId != t.Id || c.Actor != t.Maker || c.ExpectedRevision != t.Revision ||
		!CanActivateSale(t, d, now) || !decodeSignedObject(c.Payload, &p) || p.Generation != d.Generation || !slices.Equal(p.Locks, d.Locks) ||
		p.Grant == nil || len(p.Grant.SalePublication) == 0 {
		return nil, false
	}
	return p.Grant, true
}

// Registration precedes wallet dispatch. Only a successful observation of
// both outputs at match can authorize the actual spend.
func (a *Authority) ValidateSaleActivation(t wire.Trade, d TradeDetails, c wire.TradeCommand, now int64) error {
	g, ok := SaleActivation(t, d, c, now)
	if !ok {
		return errors.New("invalid sale activation")
	}
	_, _, err := a.offlineBundle(t, d, *g)
	return err
}

func (a *Authority) ApprovedSaleCoin(t wire.Trade, d TradeDetails, saleTxid string) (Lock, error) {
	p, err := offlinePolicy(t, d)
	if err != nil || d.Arbiter != a.PublicKey || len(d.Locks) != 1 {
		return Lock{}, errors.New("missing sale deposit")
	}
	return p.coin(d.Locks[0].Txid, saleTxid)
}

// Reserve the exact inputs before calling the signer. A nil signer without
// an error leaves the matched offer unchanged for ordinary wallet pairing.
func (a *Authority) PrepareOfflinePairing(t wire.Trade, d TradeDetails, g OfflineGrant) (wire.Trade, func(context.Context) (wire.Trade, error), error) {
	if t.State != "matched" || d.Outcome != "" || d.PairingConsent != nil || d.Released != nil || d.OfflinePairing == nil || d.OfflinePairing.Operation != "" {
		return t, nil, errors.New("offer is not waiting for funding")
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
	d.OfflinePairing = &OfflinePairing{LimitSats: d.OfflinePairing.LimitSats, Operation: ark.UnsignedTx.TxID()}
	if t.MakerRole == "buyer" {
		lock, err := PairingLock(t, d)
		if err != nil {
			return t, nil, err
		}
		if err := a.ValidatePairedTimeout(t, d, lock); err != nil {
			// The seller has already funded the take. Their optional
			// approval for the replacement bond gates only delegation.
			if errors.Is(err, errPairedApproval) {
				return t, nil, nil
			}
			return t, nil, err
		}
	}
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
	return d.OfflinePairing != nil && d.OfflinePairing.Operation != ""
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
	invalid := errors.New("invalid retained automatic pairing")
	count := 1
	if t.MakerRole == "seller" {
		count++
	}
	tx, err := ParsePSBT(d.Released.SignedArkTx)
	if err != nil || len(tx.Inputs) != count || d.OfflinePairing.Operation != lock.Txid {
		return invalid
	}
	grant := OfflineGrant{Consent: *d.PairingConsent}
	for i, in := range tx.Inputs {
		for _, field := range in.Unknowns {
			if bytes.Equal(field.Key, []byte("\xdeprevarktx")) {
				if i == 0 {
					grant.Publication = field.Value
				} else if !bytes.Equal(field.Value, grant.Publication) {
					grant.SalePublication = field.Value
				}
			}
		}
	}
	proof, err := ParsePSBT(d.Released.PendingProof)
	if err != nil || len(proof.Inputs) != count+1 {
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
	if err := verifyOfflinePairing(bundle, *d.Released, key); err != nil {
		return err
	}
	if t.MakerRole == "buyer" {
		return a.ValidatePairedTimeout(t, d, lock)
	}
	return nil
}
