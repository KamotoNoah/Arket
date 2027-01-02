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

// The private lookup proof stays with the funding reservation. A joint
// taker needs the permit to reconstruct the paired escrow in advance.
type OfflinePairing = wire.OfflinePairing
type OfflineGrant = wire.OfflineGrant

type sharedInput struct {
	Owner  string `json:"owner"`
	Vout   uint32 `json:"vout"`
	Value  int64  `json:"value"`
	Permit string `json:"permit"`
	Joint  bool   `json:"joint,omitempty"`
}

type pairingApproval struct {
	Shared     *sharedInput `json:"shared,omitempty"`
	Generation string       `json:"generation"`
	Locks      []Lock       `json:"locks"`
	LimitSats  string       `json:"limitSats"`
	Permit     string       `json:"permit"`
	SaleTxid   string       `json:"saleTxid,omitempty"`
}

// An empty Txid denotes the original publication's second output. A
// pending sale has no approved output. Neither is evidence of spendability.
type SaleSource struct {
	Pending bool
	Joint   bool
	Txid    string
	Vout    uint32
	Owner   string
	Value   int64
}

func ApprovedSaleSource(consent wire.SignedTradeCommand) (SaleSource, error) {
	var approved pairingApproval
	if !decodeSignedObject(consent.Command.Payload, &approved) || approved.SaleTxid != "" && !ValidKey(approved.SaleTxid) {
		return SaleSource{}, errors.New("invalid sale approval")
	}
	return approved.source()
}

func (p pairingApproval) source() (SaleSource, error) {
	source := SaleSource{Txid: p.SaleTxid}
	if a := p.Shared; a != nil {
		if p.SaleTxid == "" || a.Vout > 1 || a.Value <= dust || a.Value > 21e14 || !ValidKey(a.Owner) || !hexSignature.MatchString(a.Permit) {
			return SaleSource{}, errors.New("invalid shared sale approval")
		}
		source.Owner, source.Value, source.Vout, source.Joint = a.Owner, a.Value, a.Vout, a.Joint
	}
	return source, nil
}

// Extract only the public permit. ValidateOfflineGrant binds it to the consent,
// generation and exact publication checkpoint before the reservation can commit.
func pairingPermit(p TradePayload) string {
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
	var limit int64
	switch t.MakerRole {
	case "seller":
		if d.OfflinePairing.Joint && !d.DirectFunding.ReadyOnJoint || d.DirectFunding.AutoPairBuyer || d.BuyerPermit != "" ||
			d.SalePermit != "" && (!d.OfflinePairing.Joint || !hexSignature.MatchString(d.SalePermit)) || *t.MinimumSats != *t.MaximumSats ||
			d.MinimumFiat != *t.MaximumFiatMinor || d.MinimumFiat != t.FiatMinor {
			return empty, invalid
		}
		limit = min(current+current/10, economics(t.Economics).MaxSats)

	case "buyer":
		// A buyer always pairs the original deposit in full, including on
		// a partial fill. No wallet input or change is authorized.
		if !d.DirectFunding.AutoPairBuyer || d.SalePermit != "" {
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
	return newPairingPolicy(d, owner, arb, operator, change, limit, d.OfflinePairing.Joint)
}

func newPairingPolicy(d TradeDetails, owner, arb, operator *btcec.PublicKey, change []byte, limit int64, joint bool) (pairingPolicy, error) {
	var empty pairingPolicy
	invalid := errors.New("invalid automatic pairing program")
	scope := sha256.Sum256([]byte(strings.Join([]string{"arket.offline-pairing.v2", Network, Coordinator}, "|")))
	data := map[string][]byte{"$scope": scope[:], "$owner": schnorr.SerializePubKey(owner),
		"$arbiter": schnorr.SerializePubKey(arb), "$provider": schnorr.SerializePubKey(operator)}
	delayValue := int64(1<<22 | d.Delay/512)
	var program []byte
	template := offlinePairingTemplate
	if joint && limit > 0 {
		template = sellerJointPairingTemplate
	} else if joint {
		template = jointPairingTemplate
	}
	for _, token := range template {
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
		} else if token == "$delay" {
			builder.AddInt64(delayValue)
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
	if limit == 0 {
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

// A shared output uses its original wallet key, which is private until
// match. Never take a script or a change destination from the coordinator.
func (p pairingPolicy) salePolicy(d TradeDetails, source SaleSource) (pairingPolicy, error) {
	if source.Owner == "" {
		return p, nil
	}
	if p.sale == nil || source.Owner == d.Maker.Key || source.Owner == d.Maker.PayoutKey || source.Value < p.limit+dust ||
		source.Value > 21e14 || source.Txid == "" || source.Vout > 1 {
		return pairingPolicy{}, errors.New("invalid shared sale")
	}
	keys := p.sale.Closures[0].(*script.MultisigClosure).PubKeys
	arb, op := p.fill.PubKeys[0], keys[1]
	owner, err := contractKey(source.Owner, arb, op)
	if err != nil {
		return pairingPolicy{}, err
	}
	return newPairingPolicy(d, owner, arb, op, p.change, p.limit, source.Joint)
}

func (p pairingPolicy) coin(deposit string, source SaleSource) (Lock, error) {
	if p.sale == nil {
		return Lock{}, errors.New("buyer pairing has no sale input")
	}
	point := Lock{Role: "wallet:0", Txid: deposit, Vout: 1, Value: p.limit + dust}
	if saleTxid := source.Txid; saleTxid != "" {
		if !ValidKey(saleTxid) || saleTxid == deposit {
			return Lock{}, errors.New("invalid separate sale transaction")
		}
		point.Txid, point.Vout = saleTxid, source.Vout
		if source.Owner != "" {
			point.Value = source.Value
		}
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
func (a *Authority) offlineBundle(t wire.Trade, d TradeDetails, g OfflineGrant) (Submission, []string, error) {
	return a.pairingBundle(t, d, g, nil)
}

func readPairingApproval(t wire.Trade, d TradeDetails, signed wire.SignedTradeCommand) (pairingApproval, bool) {
	c := signed.Command
	var approved pairingApproval
	valid := d.OfflinePairing != nil && ValidateTradeCommand(c) && signed.Recovery == nil && signed.TakeObservation == nil &&
		c.Action == "pair_bond" && c.Actor == t.Maker && c.TradeId == t.Id && len(c.Payload) <= 1536 &&
		Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) && decodeSignedObject(c.Payload, &approved) &&
		len(approved.Locks) == 1 && approved.Generation == d.Generation &&
		approved.LimitSats == d.OfflinePairing.LimitSats && hexSignature.MatchString(approved.Permit)
	return approved, valid
}

// Recheck the exact public permit against the original maker deposit under
// the match lock. A later activation can only fund a separate pairing.
func validJointConsent(t wire.Trade, d TradeDetails, signed wire.SignedTradeCommand) bool {
	p, ok := readPairingApproval(t, d, signed)
	if !ok || p.SaleTxid != "" || p.Shared != nil || !d.MakerBondPaired && p.Locks[0] != d.Locks[0] {
		return false
	}
	if t.MakerRole == "buyer" {
		return d.BuyerPermit == p.Permit && d.OfflinePairing.LimitSats == "0"
	}
	return t.MakerRole == "seller" && d.DirectFunding.ReadyOnJoint && d.SalePermit == p.Permit
}

func (a *Authority) pairingBundle(t wire.Trade, d TradeDetails, g OfflineGrant, joint []*psbt.Packet) (Submission, []string, error) {
	var empty Submission
	invalid := errors.New("automatic pairing approval differs from the offer")
	policy, err := offlinePolicy(t, d)
	if err != nil || d.Arbiter != a.PublicKey || d.MakerBondPaired || len(d.Locks) < 1 || d.Locks[0].Vout != 0 || d.Locks[0].Role != "maker_bond" || d.Locks[0].Value != Bond(t, "maker_bond") ||
		!ValidKey(d.Locks[0].Txid) || len(g.Publication) > 10000 || len(g.SalePublication) > 10000 || len(g.PendingProof) > 128000 {
		return empty, nil, invalid
	}
	c := g.Consent.Command
	approved, valid := readPairingApproval(t, d, g.Consent)
	if !valid || approved.Locks[0] != d.Locks[0] ||
		(approved.SaleTxid != "") != (len(g.SalePublication) > 0) ||
		t.MakerRole == "buyer" && (d.BuyerPermit != approved.Permit || approved.SaleTxid != "") ||
		t.MakerRole == "seller" && d.OfflinePairing.Joint && approved.SaleTxid == "" && d.SalePermit != approved.Permit ||
		joint != nil && approved.SaleTxid != "" {
		return empty, nil, invalid
	}
	source, err := approved.source()
	if err != nil {
		return empty, nil, invalid
	}
	principal, err := policy.salePolicy(d, source)
	if err != nil {
		return empty, nil, err
	}
	if joint != nil || approved.SaleTxid != "" && t.State != "draft" {
		// Activation signs the current listing revision separately. Its
		// pairing receipt still names the original draft, even after pauses.
		previous, err := Decimal(d.MakerConsent.Command.ExpectedRevision)
		if err != nil || !authorizedMakerBond(t, d) || c.ExpectedRevision != strconv.FormatInt(previous+1, 10) ||
			t.State != "listed" && t.State != "paused" && t.State != "matched" {
			return empty, nil, invalid
		}
	} else if t.State != "matched" && (t.State != "draft" || c.ExpectedRevision != t.Revision) {
		return empty, nil, invalid
	}
	bond, err := Contract(t, d, "maker_bond")
	if err != nil {
		return empty, nil, err
	}
	points := []Lock{d.Locks[0]}
	var price int64
	if t.MakerRole == "seller" {
		price, err = Decimal(t.PrincipalSats)
		if err != nil || price < 990 || price > policy.limit {
			return empty, nil, invalid
		}
		coin, err := principal.coin(d.Locks[0].Txid, source)
		if err != nil {
			return empty, nil, err
		}
		points = append(points, coin)
	}
	permit := mustKeyBytes(approved.Permit)
	// At reservation only the checkpoint IDs are known. No signature is
	// made on the temporary template. A match always fills in the real key.
	destination := policy.change
	witness := [][]byte{permit}
	var contribution *jointContribution
	if t.State == "matched" || joint != nil {
		if d.Taker == nil || t.Taker == nil || d.Taker.Actor != *t.Taker || len(d.Locks) != 2 || d.Taker.Key == d.Maker.PayoutKey || d.Taker.Key == source.Owner ||
			d.Locks[1].Role != "taker_bond" || d.Locks[1].Value != LockValue(t, d, "taker_bond") || d.TakerConsent == nil ||
			joint == nil && (VerifyMatch(t.Id, d, a.PublicKey) != nil || d.FundingDeadline != d.MatchedAt+d.DirectFunding.FundingWindow) {
			return empty, nil, invalid
		}
		// Independent pairing follows a stamped match. A joint take binds
		// both contributions before the match can be observed and stamped.
		var selected wire.Trade
		var take TradePayload
		if joint != nil {
			selected, _, take, err = a.ValidateTakeReturn(t, *d.TakerConsent)
		} else {
			selected, _, take, err = takeCandidate(t, *d.TakerConsent)
		}
		if err != nil || (joint != nil) != (take.Take != nil && take.Take.Joint != nil) || *take.Person != *d.Taker || !slices.Equal(take.Locks, d.Locks[1:]) ||
			selected.PrincipalSats != t.PrincipalSats || selected.FiatMinor != t.FiatMinor ||
			take.PaymentMethod != d.PaymentMethod || d.AcceptedRate == nil || *take.Rate != *d.AcceptedRate {
			return empty, nil, invalid
		}
		escrow, err := Contract(t, d, "taker_bond")
		if err != nil {
			return empty, nil, err
		}
		pub, _, err := escrow.TapTree()
		if err != nil {
			return empty, nil, err
		}
		destination, err = script.P2TRScript(pub)
		if err != nil || hex.EncodeToString(destination) != d.Locks[1].Script {
			return empty, nil, invalid
		}
		if joint != nil {
			if len(joint) <= len(points) {
				return empty, nil, invalid
			}
			contribution, err = jointTaker(t, d, take, joint[len(points):], policy.operatorKey())
			if err != nil {
				return empty, nil, err
			}
		}
		// The compiler places the first witness argument on top of the stack.
		witness = [][]byte{scriptNumber(policy.limit), scriptNumber(d.LatestMatchAt + d.DirectFunding.FundingWindow),
			mustKeyBytes(d.Maker.Key), pub.SerializeCompressed(), permit, scriptNumber(price), mustKeyBytes(d.Taker.Key)}
	}
	outs := []*btcwire.TxOut{btcwire.NewTxOut(points[0].Value+price, destination)}
	if t.MakerRole == "seller" {
		outs = append(outs, btcwire.NewTxOut(points[1].Value-price, policy.change))
	}
	fills := []fillInput{{policy.program, witness}}
	operators := []string{policy.operatorKey()}
	if principal.sale != nil {
		second := witness
		if approved.Shared != nil {
			second = slices.Clone(witness)
			if t.State == "matched" {
				second[4] = mustKeyBytes(approved.Shared.Permit)
			}
			operators = append(operators, principal.operatorKey())
		}
		fills = append(fills, fillInput{principal.program, second})
	}
	bundle, err := buildOfflinePairing(a.CheckpointScript, bond, principal.sale, points, outs, fills, g, contribution)
	if err != nil {
		return empty, nil, err
	}
	digest := sha256.New()
	digest.Write(policy.scope[:])
	// The permit binds only the maker inputs. The taker signs the complete transaction.
	for _, encoded := range bundle.CheckpointTxs[:len(points)] {
		cp, err := ParsePSBT(encoded)
		if err != nil {
			return empty, nil, err
		}
		hash := cp.UnsignedTx.TxHash()
		digest.Write(hash[:])
	}
	if policy.limit > 0 {
		digest.Write(policy.change[2:])
	}
	digest.Write(mustKeyBytes(d.Maker.Key))
	digest.Write(scriptNumber(d.LatestMatchAt + d.DirectFunding.FundingWindow))
	digest.Write(scriptNumber(policy.limit))
	message := digest.Sum(nil)
	verify := func(key string, signature []byte) bool {
		sig, err := schnorr.ParseSignature(signature)
		owner, keyErr := Key(key)
		return err == nil && keyErr == nil && sig.Verify(message, owner)
	}
	if !verify(d.Maker.PayoutKey, permit) || approved.Shared != nil && !verify(source.Owner, mustKeyBytes(approved.Shared.Permit)) {
		return empty, nil, invalid
	}
	return bundle, operators, nil
}

func (p pairingPolicy) operatorKey() string {
	return hex.EncodeToString(schnorr.SerializePubKey(p.fill.PubKeys[1]))
}

// Minimal positive script-number encoding for the raw witness stack.
func scriptNumber(n int64) []byte {
	var buf []byte
	for ; n > 0; n >>= 8 {
		buf = append(buf, byte(n))
	}
	if len(buf) > 0 && buf[len(buf)-1]&0x80 != 0 {
		buf = append(buf, 0)
	}
	return buf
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

type saleActivation struct {
	SpentBy    string        `json:"spentBy,omitempty"`
	Generation string        `json:"generation"`
	Locks      []Lock        `json:"locks"`
	Grant      *OfflineGrant `json:"offlineGrant"`
}

// SaleActivation binds the private command to the live generation and its
// unchanged deposit. Recheck expiry under the same row lock as matching.
func SaleActivation(t wire.Trade, d TradeDetails, c wire.TradeCommand, now int64) (*OfflineGrant, string, bool) {
	var p saleActivation
	if c.Action != "activate_sale" || c.TradeId != t.Id || c.Actor != t.Maker || c.ExpectedRevision != t.Revision ||
		!CanActivateSale(t, d, now) || !decodeSignedObject(c.Payload, &p) || p.Generation != d.Generation || !slices.Equal(p.Locks, d.Locks) ||
		p.SpentBy != "" && !ValidKey(p.SpentBy) || p.Grant == nil || len(p.Grant.SalePublication) == 0 {
		return nil, "", false
	}
	return p.Grant, p.SpentBy, true
}

// Registration precedes wallet dispatch. Only a successful observation of
// both outputs at match can authorize the actual spend.
func (a *Authority) ValidateSaleActivation(t wire.Trade, d TradeDetails, c wire.TradeCommand, now int64) error {
	g, _, ok := SaleActivation(t, d, c, now)
	if !ok {
		return errors.New("invalid sale activation")
	}
	_, _, err := a.offlineBundle(t, d, *g)
	return err
}

func (a *Authority) ApprovedSaleCoin(t wire.Trade, d TradeDetails, source SaleSource) (Lock, error) {
	p, err := offlinePolicy(t, d)
	if err != nil || d.Arbiter != a.PublicKey || len(d.Locks) != 1 {
		return Lock{}, errors.New("missing sale deposit")
	}
	p, err = p.salePolicy(d, source)
	if err != nil {
		return Lock{}, err
	}
	return p.coin(d.Locks[0].Txid, source)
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
	paired := *d.OfflinePairing
	paired.Operation = ark.UnsignedTx.TxID()
	d.OfflinePairing = &paired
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
		if err := verifyOfflinePairing(bundle, signed, key...); err != nil {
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
	if err := verifyOfflinePairing(bundle, *d.Released, key...); err != nil {
		return err
	}
	if t.MakerRole == "buyer" {
		return a.ValidatePairedTimeout(t, d, lock)
	}
	return nil
}
