package market

import (
	"arket/server/internal/deployment"
	"arket/server/internal/keyfile"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"reflect"
	"slices"
	"strconv"
	"strings"

	"arket/server/internal/wire"
	arklib "github.com/arkade-os/arkd/pkg/ark-lib"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/arkade-os/arkd/pkg/ark-lib/script"
	"github.com/arkade-os/arkd/pkg/ark-lib/txutils"
	sdkidentity "github.com/arkade-os/arkd/pkg/client-lib/identity"
	singlekey "github.com/arkade-os/arkd/pkg/client-lib/identity/singlekey"
	inmemory "github.com/arkade-os/arkd/pkg/client-lib/identity/singlekey/store/inmemory"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"

	"github.com/btcsuite/btcd/btcutil/psbt"
	"github.com/btcsuite/btcd/txscript"
	btcwire "github.com/btcsuite/btcd/wire"
)

type Participant struct {
	Actor          string `json:"actor"`
	Key            string `json:"key"`
	Chat           string `json:"chat"`
	Address        string `json:"address"`
	BitcoinAddress string `json:"bitcoinAddress"`
	Appearance     string `json:"appearance,omitempty"`
}
type Lock struct {
	Role   string `json:"role"`
	Txid   string `json:"txid"`
	Vout   uint32 `json:"vout"`
	Value  int64  `json:"value"`
	Script string `json:"script"`
}
type Submission struct {
	SignedArkTx   string   `json:"signedArkTx"`
	CheckpointTxs []string `json:"checkpointTxs"`
	PendingProof  string   `json:"pendingProof,omitempty"`
}
type PayoutPreparation struct {
	Response    json.RawMessage `json:"response"`
	Checkpoints []string        `json:"checkpoints"`
}

func TradeSummary(t wire.Trade, d TradeDetails) (wire.Trade, error) {
	recovery, err := RecipientRecovery(t, d)
	if err != nil {
		return t, err
	}
	t.Details = nil
	t.RecipientRecovery = &recovery
	return t, nil
}

// Locators only. The recipient still verifies the complete authorized payout
// before saving it; summaries grant no signing or dispatch authority.
func RecipientRecovery(t wire.Trade, d TradeDetails) (wire.RecipientRecovery, error) {
	out := wire.RecipientRecovery{Generation: d.Generation, Recipients: map[string][]string{}}
	add := func(role string, prep *PayoutPreparation) error {
		if prep == nil {
			return nil
		}
		var response struct {
			ArkTxid string `json:"arkTxid"`
		}
		if json.Unmarshal(prep.Response, &response) != nil {
			return errors.New("invalid recovery locator")
		}
		if response.ArkTxid == "" {
			return nil
		}
		if !ValidKey(response.ArkTxid) {
			return errors.New("invalid recovery operation")
		}
		actor := t.Maker
		if role != string(t.MakerRole) {
			if t.Taker == nil {
				return errors.New("recovery recipient missing")
			}
			actor = *t.Taker
		}
		out.Recipients[actor] = append(out.Recipients[actor], response.ArkTxid)
		return nil
	}
	if d.Bitcoin != nil || d.Outcome == "withdrawal" || d.Outcome == "pairing" {
		return out, nil
	}
	if d.Outcome == "early_refund" {
		if d.EarlyCancellation != nil && !d.EarlyCancellation.SellerDefault && !d.EarlyCancellation.MakerTimeout {
			actor := d.EarlyCancellation.Consent.Command.Actor
			role := Role(t, actor)
			if role == "" {
				return out, errors.New("early recovery owner missing")
			}
			peer := "buyer"
			if role == "buyer" {
				peer = "seller"
			}
			// Only the cancelling leg pays the peer. The peer's independent
			// return pays its executor and creates no recipient obligation.
			if err := add(peer, d.EarlyCancellation.Returns[actor].Preparation); err != nil {
				return out, err
			}
		}
		return out, nil
	}
	if d.Preparation == nil {
		return out, nil
	}
	peer := "buyer"
	if Executor(d) == "buyer" {
		peer = "seller"
	}
	if d.Outcome == "dispute" {
		if d.Allocation == nil {
			return out, errors.New("recovery allocation missing")
		}
		amounts, err := AllocateContributions(d.Locks, *d.Allocation)
		if err != nil {
			return out, err
		}
		index := 0
		if peer == "seller" {
			index = 1
		}
		if amounts[index] == 0 {
			return out, nil
		}
	}
	if d.Outcome == "refund" && !slices.ContainsFunc(d.Locks, func(lock Lock) bool { return LockOwner(t, lock.Role) == peer && lock.Value > 0 }) {
		return out, nil
	}
	return out, add(peer, d.Preparation)
}

// Preparation is public transaction material retained by the existing trade.
// It permits recovery, never new signatures or different settlement authority.
func ValidatePreparation(d TradeDetails, p *PayoutPreparation) error {
	if p == nil || d.Released == nil {
		return errors.New("exact payout preparation is missing")
	}
	var response struct {
		ArkTxid             string   `json:"arkTxid"`
		FinalArkTx          string   `json:"finalArkTx"`
		SignedCheckpointTxs []string `json:"signedCheckpointTxs"`
	}
	expected, err := ParsePSBT(d.Released.SignedArkTx)
	if err != nil || json.Unmarshal(p.Response, &response) != nil {
		return errors.New("invalid payout response")
	}
	received, err := ParsePSBT(response.FinalArkTx)
	if err != nil || response.ArkTxid != expected.UnsignedTx.TxHash().String() || VerifyPreparedTransaction(received, expected) != nil || len(p.Checkpoints) != len(d.Locks) {
		return errors.New("operator response differs from the authorized payout")
	}
	if err := VerifyFinalCheckpoints(p.Checkpoints, d.Released.CheckpointTxs); err != nil {
		return err
	}
	if len(response.SignedCheckpointTxs) != len(p.Checkpoints) {
		return errors.New("operator checkpoints are missing")
	}
	remaining := make(map[string]*psbt.Packet)
	for _, encoded := range d.Released.CheckpointTxs {
		tx, _ := ParsePSBT(encoded)
		remaining[tx.UnsignedTx.TxHash().String()] = tx
	}
	skip := []string{d.Maker.Key, d.Arbiter}
	if d.Taker != nil {
		skip = append(skip, d.Taker.Key)
	}
	for _, encoded := range response.SignedCheckpointTxs {
		tx, e := ParsePSBT(encoded)
		if e != nil || remaining[tx.UnsignedTx.TxHash().String()] == nil || VerifyPreparedTransaction(tx, remaining[tx.UnsignedTx.TxHash().String()], skip...) != nil {
			return errors.New("operator checkpoint differs")
		}
		delete(remaining, tx.UnsignedTx.TxHash().String())
	}
	return nil
}

// A txid does not commit to PSBT prevouts or signing leaves. Bind them to
// the authorized material before asking ark-lib to verify every signature.
func VerifyPreparedTransaction(signed, expected *psbt.Packet, skip ...string) error {
	if signed.UnsignedTx.TxHash() != expected.UnsignedTx.TxHash() || len(signed.Inputs) != len(expected.Inputs) {
		return errors.New("prepared transaction differs")
	}
	for i, in := range signed.Inputs {
		want := expected.Inputs[i]
		if len(in.TaprootLeafScript) != 1 || !reflect.DeepEqual(in.WitnessUtxo, want.WitnessUtxo) || !reflect.DeepEqual(in.TaprootLeafScript, want.TaprootLeafScript) {
			return errors.New("prepared signing material differs")
		}
	}
	return VerifySignatures(signed, skip...)
}

func SamePreparation(a, b *PayoutPreparation) bool {
	if a == nil || b == nil {
		return a == b
	}
	var left, right any
	return json.Unmarshal(a.Response, &left) == nil && json.Unmarshal(b.Response, &right) == nil && reflect.DeepEqual(left, right) && slices.Equal(a.Checkpoints, b.Checkpoints)
}

type Funding struct {
	Operation  string `json:"operation"`
	Locks      []Lock `json:"locks"`
	AdmittedAt int64  `json:"admittedAt,omitempty"`
}

type PaymentOption struct {
	Method  string     `json:"method"`
	Class   SpeedClass `json:"class"`
	Seconds int64      `json:"seconds"`
}

type TradeDetails struct {
	Rollover                *MakerPenalty                      `json:"rollover,omitempty"`
	ExpiryReturn            *MakerPenalty                      `json:"expiryReturn,omitempty"`
	BitcoinRecoveryRuling   string                             `json:"bitcoinRecoveryRuling,omitempty"`
	PaymentOptions          []PaymentOption                    `json:"paymentOptions"`
	DirectFunding           *wire.DirectFundingTerms           `json:"directFunding,omitempty"`
	FundingDeadline         int64                              `json:"fundingDeadline,omitempty"`
	Reserve                 int64                              `json:"reserve,omitempty"`
	SWIFT                   *SWIFTProfile                      `json:"swift,omitempty"`
	PaymentMethods          []string                           `json:"paymentMethods"`
	LatestMatchAt           int64                              `json:"latestMatchAt"`
	PublicDuration          int64                              `json:"publicDuration"`
	PublicUntil             int64                              `json:"publicUntil,omitempty"`
	DraftExpiresAt          int64                              `json:"draftExpiresAt"`
	DiscardedAt             int64                              `json:"discardedAt,omitempty"`
	EarlyCancellation       *EarlyCancellation                 `json:"earlyCancellation,omitempty"`
	PremiumBps              int64                              `json:"premiumBps,omitempty"`
	ContractDescription     string                             `json:"contractDescription,omitempty"`
	MinimumFiat             string                             `json:"minimumFiat"`
	Rate                    RateQuote                          `json:"rate"`
	AcceptedRate            *RateQuote                         `json:"acceptedRate,omitempty"`
	PaymentMethod           string                             `json:"paymentMethod"`
	Approvers               string                             `json:"approvers,omitempty"`
	RulingSelection         *RulingSelection                   `json:"rulingSelection,omitempty"`
	Executor                string                             `json:"executor,omitempty"`
	MakerBondPaired         bool                               `json:"makerBondPaired,omitempty"`
	PairingConsent          *wire.SignedTradeCommand           `json:"pairingConsent,omitempty"`
	Allocation              *Allocation                        `json:"allocation,omitempty"`
	Bitcoin                 *BitcoinSettlement                 `json:"bitcoin,omitempty"`
	Dispute                 *wire.SignedTradeCommand           `json:"dispute,omitempty"`
	PriorRuling             *wire.SignedTradeCommand           `json:"priorRuling,omitempty"`
	PriorRulingConsent      *wire.SignedTradeCommand           `json:"priorRulingConsent,omitempty"`
	PriorRulingSelection    *RulingSelection                   `json:"priorRulingSelection,omitempty"`
	RetiredCancellation     *wire.SignedTradeCommand           `json:"retiredCancellation,omitempty"`
	RenewalHistory          []EscrowRenewalRecord              `json:"renewalHistory,omitempty"`
	ReadinessProof          *DisputeRefreshProof               `json:"readinessProof,omitempty"`
	ReadinessRenewal        *wire.SignedTradeCommand           `json:"readinessRenewal,omitempty"`
	Renewal                 *wire.SignedTradeCommand           `json:"renewal,omitempty"`
	RefreshProof            *DisputeRefreshProof               `json:"refreshProof,omitempty"`
	DisputeTranscript       []string                           `json:"disputeTranscript,omitempty"`
	DisputeTranscriptDigest string                             `json:"disputeTranscriptDigest,omitempty"`
	Evidence                map[string]wire.SignedTradeCommand `json:"evidence,omitempty"`
	Ruling                  *wire.SignedTradeCommand           `json:"ruling,omitempty"`
	RulingConsents          map[string]wire.SignedTradeCommand `json:"rulingConsents,omitempty"`
	Funding                 map[string]Funding                 `json:"funding,omitempty"`
	Outcome                 string                             `json:"outcome,omitempty"`
	MakerConsent            wire.SignedTradeCommand            `json:"makerConsent"`
	TakerConsent            *wire.SignedTradeCommand           `json:"takerConsent,omitempty"`
	ReleaseConsent          *wire.SignedTradeCommand           `json:"releaseConsent,omitempty"`
	Cancellation            *wire.SignedTradeCommand           `json:"cancellation,omitempty"`
	CancellationState       string                             `json:"cancellationState,omitempty"`
	RefundConsent           *wire.SignedTradeCommand           `json:"refundConsent,omitempty"`
	Generation              string                             `json:"generation"`
	Maker                   Participant                        `json:"maker"`
	Taker                   *Participant                       `json:"taker,omitempty"`
	Arbiter                 string                             `json:"arbiter"`
	Operator                string                             `json:"operator"`
	FeeIndex                *uint32                            `json:"feeIndex,omitempty"`
	FeeAddress              string                             `json:"feeAddress"`
	Delay                   int64                              `json:"delay"`
	Locks                   []Lock                             `json:"locks"`
	Payout                  *Submission                        `json:"payout,omitempty"`
	Released                *Submission                        `json:"released,omitempty"`
	Preparation             *PayoutPreparation                 `json:"preparation,omitempty"`
	MakerStanding           string                             `json:"makerStanding,omitempty"`
	TakerStanding           string                             `json:"takerStanding,omitempty"`
	// Payment readiness: the one clock started by the verified payout
	// transition that first commits the fully funded trade.
	EscrowExpiresAt   int64        `json:"escrowExpiresAt,omitempty"`
	FollowUpAt        int64        `json:"followUpAt,omitempty"`
	FollowUpFlaggedAt int64        `json:"followUpFlaggedAt,omitempty"`
	PaymentReadyAt    int64        `json:"paymentReadyAt,omitempty"`
	Deadline          int64        `json:"deadline,omitempty"`
	TimingProof       *TimingProof `json:"timingProof,omitempty"`
	MatchedAt         int64        `json:"matchedAt,omitempty"`
	MatchProof        *MatchProof  `json:"matchProof,omitempty"`
	Window            int64        `json:"window,omitempty"`
}
type TradePayload struct {
	RenewFrom        string                   `json:"renewFrom,omitempty"`
	BitcoinHandoff   *BitcoinHandoff          `json:"bitcoinHandoff,omitempty"`
	PaymentOptions   []PaymentOption          `json:"paymentOptions"`
	SecurePrincipal  string                   `json:"securePrincipal,omitempty"`
	MakerTimeout     bool                     `json:"makerTimeout,omitempty"`
	SellerDefault    bool                     `json:"sellerDefault,omitempty"`
	DirectFunding    *wire.DirectFundingTerms `json:"directFunding,omitempty"`
	Take             *wire.TakeTerms          `json:"take,omitempty"`
	Reserve          int64                    `json:"reserve,omitempty"`
	SWIFT            *SWIFTProfile            `json:"swift,omitempty"`
	PaymentMethods   []string                 `json:"paymentMethods,omitempty"`
	LatestMatchAt    int64                    `json:"latestMatchAt"`
	PublicDuration   int64                    `json:"publicDuration,omitempty"`
	PremiumBps       int64                    `json:"premiumBps,omitempty"`
	Bitcoin          *BitcoinSettlement       `json:"bitcoin,omitempty"`
	BitcoinSelection bool                     `json:"bitcoinSelection,omitempty"`
	MinimumFiat      string                   `json:"minimumFiat,omitempty"`
	Rate             *RateQuote               `json:"rate,omitempty"`
	Currency         string                   `json:"currency,omitempty"`
	PaymentMethod    string                   `json:"paymentMethod,omitempty"`
	Approvers        string                   `json:"approvers,omitempty"`
	Bundles          map[string]Submission    `json:"bundles,omitempty"`
	Executor         string                   `json:"executor,omitempty"`
	Allocation       *Allocation              `json:"allocation,omitempty"`
	Minimum          string                   `json:"minimum,omitempty"`
	Policy           string                   `json:"policy,omitempty"`
	Dispute          string                   `json:"dispute,omitempty"`
	Ruling           string                   `json:"ruling,omitempty"`
	RulingDigest     string                   `json:"rulingDigest,omitempty"`
	FeeSats          string                   `json:"feeSats,omitempty"`
	PenaltySats      string                   `json:"penaltySats,omitempty"`
	Reviewed         bool                     `json:"reviewed,omitempty"`
	EvidenceIDs      []string                 `json:"evidenceIDs,omitempty"`
	ChatDisclosure   string                   `json:"chatDisclosure,omitempty"`
	ChatIDs          []string                 `json:"chatIDs,omitempty"`
	PreviousState    string                   `json:"previousState,omitempty"`
	Principal        string                   `json:"principal,omitempty"`
	Fiat             string                   `json:"fiat,omitempty"`
	MakerRole        string                   `json:"makerRole,omitempty"`
	Generation       string                   `json:"generation,omitempty"`
	Person           *Participant             `json:"person,omitempty"`
	Locks            []Lock                   `json:"locks,omitempty"`
	Refresh          *DisputeRefresh          `json:"refresh,omitempty"`
	Payout           *Submission              `json:"payout,omitempty"`
	Preparation      *PayoutPreparation       `json:"preparation,omitempty"`
	Operation        string                   `json:"operation,omitempty"`
	Ciphers          []string                 `json:"ciphers,omitempty"`
	Cipher           string                   `json:"cipher,omitempty"`
	Commitment       string                   `json:"commitment,omitempty"`
	Standing         *StandingPresentation    `json:"standing,omitempty"`
	Blinded          string                   `json:"blinded,omitempty"`
	Window           int64                    `json:"window,omitempty"`

	ContractDescription string `json:"contractDescription,omitempty"`
	AcceptedDescription string `json:"acceptedDescription,omitempty"`
}

func TradeCommandBytes(c wire.TradeCommand) []byte {
	b, _ := json.Marshal([]string{"arket.trade-command.v1", string(c.Network), c.Coordinator, string(c.Action), c.CommandId, c.Actor, c.TradeId, c.ExpectedRevision, c.Payload})
	return b
}
func TradeDigest(c wire.TradeCommand) string {
	h := sha256.Sum256(TradeCommandBytes(c))
	return hex.EncodeToString(h[:])
}

// DisputeTranscriptDigest commits to every signed chat record, in order. IDs
// alone cannot bind the message openings later disclosed to the arbiter. Each leaf
// covers the canonical command bytes and raw signature bytes; the root covers
// the UTF-8 JSON encoding of the ordered leaf strings, including [] when empty.
func DisputeTranscriptDigest(messages []wire.SignedTradeCommand) (string, error) {
	leaves := make([]string, len(messages))
	for i, signed := range messages {
		signature, err := hex.DecodeString(signed.Signature)
		if err != nil {
			return "", err
		}
		if len(signature) != 64 {
			return "", errors.New("invalid frozen chat signature length")
		}
		leafBytes := append(append([]byte{}, TradeCommandBytes(signed.Command)...), signature...)
		leaf := sha256.Sum256(leafBytes)
		leaves[i] = hex.EncodeToString(leaf[:])
	}
	encoded, err := json.Marshal(leaves)
	if err != nil {
		return "", err
	}
	root := sha256.Sum256(encoded)
	return hex.EncodeToString(root[:]), nil
}
func ValidateTradeCommand(c wire.TradeCommand) bool {
	if c.Network != Network || c.Coordinator != Coordinator || !ValidID(c.CommandId) || !ValidID(c.TradeId) || !ValidKey(c.Actor) || len(c.Payload) > 2<<20 {
		return false
	}
	for _, b := range []byte(c.Payload) {
		if b < 32 || b > 126 {
			return false
		}
	}
	_, err := Decimal(c.ExpectedRevision)
	return err == nil
}
func ReadDetails(t wire.Trade) (TradeDetails, error) {
	var d TradeDetails
	if t.Details == nil {
		return d, errors.New("trade has no financial terms")
	}
	err := json.Unmarshal([]byte(*t.Details), &d)
	return d, err
}

func PutDetails(t *wire.Trade, d TradeDetails) {
	b, _ := json.Marshal(d)
	s := string(b)
	t.Details = &s
}
func Person(t wire.Trade, d TradeDetails, role string) Participant {
	if string(t.MakerRole) == role {
		return d.Maker
	}
	if d.Taker != nil {
		return *d.Taker
	}
	return Participant{}
}
func Role(t wire.Trade, actor string) string {
	if t.Maker == actor {
		return string(t.MakerRole)
	}
	if t.Taker != nil && *t.Taker == actor {
		if t.MakerRole == "buyer" {
			return "seller"
		}
		return "buyer"
	}
	return ""
}
func Key(s string) (*btcec.PublicKey, error) {
	b, err := hex.DecodeString(s)
	if err != nil {
		return nil, err
	}
	return schnorr.ParsePubKey(b)
}
func ValidPerson(p Participant, operator string) bool {
	if _, err := bitcoinAwardScript(p.BitcoinAddress); err != nil {
		return false
	}
	if !ValidKey(p.Actor) || !ValidKey(p.Chat) {
		return false
	}
	if _, e := Key(p.Key); e != nil {
		return false
	}
	if _, e := Key(p.Chat); e != nil {
		return false
	}
	if p.Appearance != "" && (!ValidKey(p.Appearance)) {
		return false
	}
	_, e := AddressScript(p.Address, operator)
	return e == nil
}
func AddressScript(address, operator string) ([]byte, error) {
	a, e := arklib.DecodeAddressV0(address)
	if e != nil || a.HRP != deployment.ArkHRP || hex.EncodeToString(schnorr.SerializePubKey(a.Signer)) != operator {
		return nil, errors.New("wrong Ark destination")
	}
	return script.P2TRScript(a.VtxoTapKey)
}

// Identical policy composition to the browser, through ark-lib. Principal has
// no arbiter-only or timeout-refund leaf. Maker bonds support completed-trade
// payouts and unmatched withdrawal with the maker, plus a time-locked
// operator and arbiter path for a matched maker timeout.
// Paired contributions can share a script. Spending checks must bind each
// exact outpoint and amount to the signed trade generation.
func Contract(t wire.Trade, d TradeDetails, role string) (*script.TapscriptsVtxoScript, error) {
	op, e := Key(d.Operator)
	if e != nil {
		return nil, e
	}
	arb, e := Key(d.Arbiter)
	if e != nil {
		return nil, e
	}
	var pairs [][]*btcec.PublicKey
	if role == "maker_bond" && !d.MakerBondPaired {
		maker, e := Key(d.Maker.Key)
		if e != nil {
			return nil, e
		}
		pairs = [][]*btcec.PublicKey{{maker, arb}}
	} else {
		buyer, e := Key(Person(t, d, "buyer").Key)
		if e != nil {
			return nil, e
		}
		seller, e := Key(Person(t, d, "seller").Key)
		if e != nil {
			return nil, e
		}
		pairs = [][]*btcec.PublicKey{{seller, arb}, {buyer, arb}, {buyer, seller}}
	}
	out := &script.TapscriptsVtxoScript{}
	for _, pair := range pairs {
		keys := append(append([]*btcec.PublicKey{}, pair...), op)
		out.Closures = append(out.Closures, &script.MultisigClosure{PubKeys: keys})
	}
	for _, pair := range pairs {
		out.Closures = append(out.Closures, &script.CSVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: pair}, Locktime: arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: uint32(d.Delay)}})
	}
	if role == "maker_bond" && !d.MakerBondPaired && d.LatestMatchAt > 0 {
		if d.DirectFunding == nil || !ValidFundingWindow(d.DirectFunding.FundingWindow) || d.LatestMatchAt < 500000000 || d.LatestMatchAt > 0xffffffff-d.DirectFunding.FundingWindow {
			return nil, errors.New("invalid publication bond maturity")
		}
		out.Closures = append(out.Closures, &script.CLTVMultisigClosure{MultisigClosure: script.MultisigClosure{PubKeys: []*btcec.PublicKey{arb, op}}, Locktime: arklib.AbsoluteLocktime(d.LatestMatchAt + d.DirectFunding.FundingWindow)})
	}
	return out, nil
}
func ContractScript(t wire.Trade, d TradeDetails, role string) ([]byte, error) {
	c, e := Contract(t, d, role)
	if e != nil {
		return nil, e
	}
	key, _, e := c.TapTree()
	if e != nil {
		return nil, e
	}
	return script.P2TRScript(key)
}
func PayoutOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	if d.Outcome == "take_return" {
		return takeReturnOutputs(d)
	}
	if d.Outcome == "early_refund" {
		return earlyReturnOutputs(t, d)
	}
	if d.Outcome == "pairing" {
		if t.PolicyId != PolicyID || d.MakerBondPaired || t.State != "matched" || d.Taker == nil || len(d.Locks) != 1 || d.Locks[0].Role != "maker_bond" || d.Locks[0].Value != Bond(t, "maker_bond") {
			return nil, errors.New("invalid publication bond pairing")
		}
		source, e := ContractScript(t, d, "maker_bond")
		if e != nil || hex.EncodeToString(source) != d.Locks[0].Script {
			return nil, errors.New("publication bond differs")
		}
		d.MakerBondPaired = true
		target, e := ContractScript(t, d, "maker_bond")
		if e != nil {
			return nil, e
		}
		return []*btcwire.TxOut{btcwire.NewTxOut(d.Locks[0].Value, target)}, nil
	}
	if d.Outcome == "withdrawal" {
		if (t.State != "listed" && t.State != "paused" && t.State != "withdrawing" && t.State != "withdrawn") || t.Taker != nil || d.Taker != nil || len(d.Locks) != 1 || d.Locks[0].Role != "maker_bond" || d.Locks[0].Value != Bond(t, "maker_bond") {
			return nil, errors.New("withdrawal requires only the unmatched maker bond")
		}
		pk, err := AddressScript(d.Maker.Address, d.Operator)
		if err != nil {
			return nil, err
		}
		return []*btcwire.TxOut{btcwire.NewTxOut(Bond(t, "maker_bond"), pk)}, nil
	}
	if d.Outcome == "refund" || d.Outcome == "dispute" {

		// All matched subsets require both exact persona consents. Sum only
		// independently observed original locks; absent deposits are not debts.
		if d.Taker == nil || len(d.Locks) < 1 || len(d.Locks) > 3 || t.MakerRole == "buyer" && len(d.Locks) == 2 {
			return nil, errors.New("refund requires a reachable locked contribution set")
		}
		totals := map[string]int64{}
		seen := map[string]bool{}
		points := map[string]bool{}
		for _, lock := range d.Locks {
			want := Bond(t, lock.Role)
			if lock.Role == "principal" {
				want, _ = Decimal(t.PrincipalSats)
			}
			pk, err := ContractScript(t, d, lock.Role)
			point := lock.Txid + ":" + strconv.FormatUint(uint64(lock.Vout), 10)
			if !slices.Contains([]string{"maker_bond", "taker_bond", "principal"}, lock.Role) || seen[lock.Role] || points[point] || lock.Value != want || err != nil || hex.EncodeToString(pk) != lock.Script {
				return nil, errors.New("refund lock owner, amount or script differs")
			}
			seen[lock.Role] = true
			points[point] = true
			owner := "seller"
			if lock.Role == "maker_bond" {
				owner = string(t.MakerRole)
			} else if lock.Role == "taker_bond" && t.MakerRole == "seller" {
				owner = "buyer"
			}
			totals[owner] += lock.Value
		}
		if !seen["maker_bond"] {
			return nil, errors.New("refund maker bond is missing")
		}
		if d.Outcome == "dispute" {
			if t.PolicyId != PolicyID || !d.MakerBondPaired || d.Allocation == nil || len(d.Locks) != 3 {
				return nil, errors.New("percentage ruling requires its originally agreed full funding")
			}
			amounts, err := AllocateContributions(d.Locks, *d.Allocation)
			if err != nil {
				return nil, err
			}
			dest := []string{Person(t, d, "buyer").Address, Person(t, d, "seller").Address, d.FeeAddress}
			out := []*btcwire.TxOut{}
			for i, amount := range amounts {
				if amount == 0 {
					continue
				}
				pk, e := AddressScript(dest[i], d.Operator)
				if e != nil {
					return nil, e
				}
				out = append(out, btcwire.NewTxOut(amount, pk))
			}
			return out, nil
		}
		var out []*btcwire.TxOut
		for _, owner := range []string{"buyer", "seller"} {
			if totals[owner] == 0 {
				continue
			}
			pk, err := AddressScript(Person(t, d, owner).Address, d.Operator)
			if err != nil {
				return nil, err
			}
			out = append(out, btcwire.NewTxOut(totals[owner], pk))
		}
		return out, nil
	}
	if d.Outcome != "" {
		return nil, errors.New("unsupported trade outcome")
	}
	amounts, err := SettlementAmounts(t)
	if err != nil {
		return nil, err
	}
	dest := []string{Person(t, d, "buyer").Address, Person(t, d, "seller").Address, d.FeeAddress}
	out := make([]*btcwire.TxOut, 3)
	for i, a := range dest {
		pk, e := AddressScript(a, d.Operator)
		if e != nil {
			return nil, e
		}
		out[i] = btcwire.NewTxOut(amounts[i], pk)
	}
	return out, nil
}
func ParsePSBT(encoded string) (*psbt.Packet, error) {
	if len(encoded) > 60000 {
		return nil, errors.New("oversized PSBT")
	}
	return psbt.NewFromRawBytes(strings.NewReader(encoded), true)
}
func VerifySignatures(tx *psbt.Packet, skip ...string) error {
	prev := make(map[btcwire.OutPoint]*btcwire.TxOut)
	for i, in := range tx.Inputs {
		if in.WitnessUtxo == nil || in.SighashType != txscript.SigHashDefault {
			return errors.New("missing exact prevout or unsupported sighash")
		}
		for _, sig := range in.TaprootScriptSpendSig {
			if sig.SigHash != txscript.SigHashDefault {
				return errors.New("unsupported signature sighash")
			}
		}
		prev[tx.UnsignedTx.TxIn[i].PreviousOutPoint] = in.WitnessUtxo
	}
	var keys []*btcec.PublicKey
	for _, s := range skip {
		k, e := Key(s)
		if e != nil {
			return e
		}
		keys = append(keys, k)
	}
	_, e := script.VerifyTapscriptSigs(tx, txscript.NewMultiPrevOutFetcher(prev), script.WithSkipPublicKeys(keys...))
	return e
}

// Ark may return checkpoints in a different order. Bind the complete signed
// set by transaction ID; never reorder or rebuild the wallet's saved request.
func VerifyFinalCheckpoints(signed, expected []string) error {
	if len(signed) != len(expected) || len(expected) < 1 || len(expected) > 3 {
		return errors.New("checkpoint set differs")
	}
	remaining := make(map[string]*psbt.Packet, len(expected))
	for _, encoded := range expected {
		tx, err := ParsePSBT(encoded)
		if err != nil {
			return err
		}
		id := tx.UnsignedTx.TxHash().String()
		if remaining[id] != nil {
			return errors.New("duplicate checkpoint")
		}
		remaining[id] = tx
	}
	for _, encoded := range signed {
		tx, err := ParsePSBT(encoded)
		if err != nil {
			return err
		}
		id := tx.UnsignedTx.TxHash().String()
		if remaining[id] == nil {
			return errors.New("checkpoint identity differs")
		}
		if err := VerifyPreparedTransaction(tx, remaining[id]); err != nil {
			return err
		}
		delete(remaining, id)
	}
	return nil
}
func ValidatePayout(t wire.Trade, d TradeDetails, s Submission, checkpointScript string, required ...string) error {
	expected, err := PayoutOutputs(t, d)
	if err != nil {
		return err
	}
	executor := ""
	if d.Outcome == "dispute" || d.Outcome == "early_refund" {
		executor = Executor(d)
	}
	count := 3
	if d.Outcome != "" {
		count = len(d.Locks)
	}
	return validatePayout(t, d, s, checkpointScript, expected, count, executor, required...)
}

func validatePayout(t wire.Trade, d TradeDetails, s Submission, checkpointScript string, expected []*btcwire.TxOut, count int, executor string, required ...string) error {
	checkpoint, e := hex.DecodeString(checkpointScript)
	if e != nil || len(checkpoint) == 0 {
		return errors.New("checkpoint policy unavailable")
	}
	tx, e := ParsePSBT(s.SignedArkTx)
	if e != nil {
		return e
	}
	if len(s.CheckpointTxs) != count || len(tx.Inputs) != count || len(tx.UnsignedTx.TxOut) != len(expected)+1 {
		return errors.New("payout requires the exact locked inputs and outputs")
	}
	for i, out := range expected {
		got := tx.UnsignedTx.TxOut[i]
		if got.Value != out.Value || !bytes.Equal(got.PkScript, out.PkScript) {
			return errors.New("payout allocation differs")
		}
	}
	anchor := tx.UnsignedTx.TxOut[len(expected)]
	if anchor.Value != 0 || !bytes.Equal(anchor.PkScript, []byte{0x51, 0x02, 0x4e, 0x73}) {
		return errors.New("payout anchor differs")
	}
	seen := map[string]bool{}
	// Verification is asymmetric by design: only the required keys must have
	// signed these exact bytes. Every other leaf key is skipped because the
	// poster's persona command already binds the payload, every input and
	// output is recomputed above, and submission cannot complete without each
	// missing signature. A skip never widens what the arbiter may sign.
	skip := []string{d.Operator}
	if !slices.Contains(required, d.Arbiter) {
		skip = append(skip, d.Arbiter)
	}
	for _, person := range []Participant{d.Maker, Person(t, d, "buyer"), Person(t, d, "seller")} {
		if person.Key != "" && !slices.Contains(required, person.Key) {
			skip = append(skip, person.Key)
		}
	}
	for i, encoded := range s.CheckpointTxs {
		cp, e := ParsePSBT(encoded)
		if e != nil || len(cp.Inputs) != 1 || len(cp.UnsignedTx.TxOut) != 2 {
			return errors.New("invalid payout checkpoint")
		}
		point := cp.UnsignedTx.TxIn[0].PreviousOutPoint
		var locked *Lock
		for j := range d.Locks {
			l := &d.Locks[j]
			if l.Txid == point.Hash.String() && l.Vout == point.Index {
				locked = l
				break
			}
		}
		if locked == nil || seen[locked.Role] {
			return errors.New("payout inputs differ")
		}
		seen[locked.Role] = true
		in := cp.Inputs[0]
		if in.WitnessUtxo == nil || in.WitnessUtxo.Value != locked.Value || hex.EncodeToString(in.WitnessUtxo.PkScript) != locked.Script || len(in.TaprootLeafScript) != 1 || in.SighashType != txscript.SigHashDefault {
			return errors.New("checkpoint input differs")
		}
		contract, e := Contract(t, d, locked.Role)
		if e != nil {
			return e
		}
		leaf := 0
		if locked.Role != "maker_bond" || d.MakerBondPaired {
			leaf = 2
			if executor != "" {
				if executor == "seller" {
					leaf = 0
				} else {
					leaf = 1
				}
			}
		}
		want, _ := contract.Closures[leaf].Script()
		if !bytes.Equal(in.TaprootLeafScript[0].Script, want) {
			return errors.New("payout authorization leaf differs")
		}
		if cp.UnsignedTx.TxOut[0].Value != locked.Value || cp.UnsignedTx.TxOut[1].Value != 0 {
			return errors.New("checkpoint changes value")
		}
		ref := tx.UnsignedTx.TxIn[i].PreviousOutPoint
		if ref.Hash != cp.UnsignedTx.TxHash() || ref.Index != 0 || tx.Inputs[i].WitnessUtxo == nil || !bytes.Equal(tx.Inputs[i].WitnessUtxo.PkScript, cp.UnsignedTx.TxOut[0].PkScript) || tx.Inputs[i].WitnessUtxo.Value != locked.Value {
			return errors.New("Ark checkpoint binding differs")
		}
		if len(tx.Inputs[i].TaprootLeafScript) != 1 || !bytes.Equal(tx.Inputs[i].TaprootLeafScript[0].Script, want) {
			return errors.New("Ark authorization leaf differs")
		}
		// A matching spend leaf alone is insufficient: an extra attacker leaf
		// could steal the intermediate checkpoint. Accept only the public SDK's
		// two-branch checkpoint policy, rebuilt with ark-lib's canonical tree.
		trees, err := txutils.GetArkPsbtFields(tx, i, txutils.VtxoTaprootTreeField)
		if err != nil || len(trees) != 1 || len(trees[0]) != 2 {
			return errors.New("checkpoint tree differs")
		}
		parsed, err := script.ParseVtxoScript(trees[0])
		if err != nil {
			return err
		}
		coop, unroll := false, false
		for _, closure := range parsed.ForfeitClosures() {
			raw, _ := closure.Script()
			if bytes.Equal(raw, want) {
				coop = true
			}
		}
		for _, closure := range parsed.ExitClosures() {
			// Ark's forfeit key may differ from its transaction signer. Bind the
			// entire provider policy, including key and delay, rather than infer it.
			raw, _ := closure.Script()
			if _, ok := closure.(*script.CSVMultisigClosure); ok && bytes.Equal(raw, checkpoint) {
				unroll = true
			}
		}
		key, _, err := parsed.TapTree()
		if err != nil {
			return err
		}
		checkpointOutput, _ := script.P2TRScript(key)
		if !coop || !unroll || !bytes.Equal(checkpointOutput, cp.UnsignedTx.TxOut[0].PkScript) {
			return errors.New("checkpoint policy differs")
		}
		// Both participant signatures commit to every payout output (DEFAULT only).
		if e := VerifySignatures(cp, skip...); e != nil {
			return e
		}
	}
	if e = VerifySignatures(tx, skip...); e != nil {
		return e
	}
	proof, e := ParsePSBT(s.PendingProof)
	if e != nil || len(proof.Inputs) != count+1 {
		return errors.New("missing exact pending proof")
	}
	for i, locked := range d.Locks {
		cp, checkpointError := ParsePSBT(s.CheckpointTxs[i])
		if checkpointError != nil {
			return checkpointError
		}
		in := proof.Inputs[i+1]
		point := proof.UnsignedTx.TxIn[i+1].PreviousOutPoint
		if point.Hash.String() != locked.Txid || point.Index != locked.Vout || in.WitnessUtxo == nil || in.WitnessUtxo.Value != locked.Value || hex.EncodeToString(in.WitnessUtxo.PkScript) != locked.Script || len(in.TaprootLeafScript) != 1 || !bytes.Equal(in.TaprootLeafScript[0].Script, cp.Inputs[0].TaprootLeafScript[0].Script) {
			return errors.New("pending proof input differs")
		}
	}
	var skipKeys []*btcec.PublicKey
	for _, skipped := range skip {
		key, keyError := Key(skipped)
		if keyError != nil {
			return keyError
		}
		skipKeys = append(skipKeys, key)
	}
	return intent.Verify(s.PendingProof, `{"type":"get-pending-tx","expire_at":0}`, skipKeys)
}

type Authority struct {
	Identity         sdkidentity.Identity
	PublicKey        string
	CheckpointScript string
}

func (a *Authority) signMessage(ctx context.Context, message []byte) (string, error) {
	digest := sha256.Sum256(message)
	return a.Identity.SignMessage(ctx, digest[:])
}

func NewAuthority(path string) (*Authority, error) {
	var raw []byte
	if path != "" {
		b, e := os.ReadFile(path)
		if e == nil {
			info, err := os.Stat(path)
			if err != nil || info.Mode().Perm()&0077 != 0 {
				return nil, errors.New("arbiter key file must be private")
			}
			raw = b
		} else if !os.IsNotExist(e) {
			return nil, e
		}
	}
	if raw == nil {
		k, e := btcec.NewPrivateKey()
		if e != nil {
			return nil, e
		}
		raw = k.Serialize()
		if path != "" {
			if e := keyfile.Create(path, raw); e != nil {
				clear(raw)
				return nil, e
			}
		}
	}
	defer clear(raw)
	return AuthorityFromKey(raw)
}

func AuthorityFromKey(raw []byte) (*Authority, error) {
	if len(raw) != 32 {
		return nil, errors.New("arbiter key must contain 32 bytes")
	}
	memory, _ := inmemory.NewStore()
	identity, e := singlekey.NewIdentity(memory)
	if e != nil {
		return nil, e
	}
	ctx := context.Background()
	// The upstream identity encrypts its in-memory copy. The persisted server
	// key file is private (0600), separate from every participant wallet.
	hash := sha256.Sum256(raw)
	password := hex.EncodeToString(hash[:])
	params, _ := deployment.BitcoinNetwork(Network)
	if _, e = identity.Create(ctx, *params, password, hex.EncodeToString(raw)); e != nil {
		return nil, e
	}
	if _, e = identity.Unlock(ctx, password); e != nil {
		return nil, e
	}
	key, _ := identity.GetKey(ctx, "")
	return &Authority{Identity: identity, PublicKey: hex.EncodeToString(schnorr.SerializePubKey(key.PubKey))}, nil
}
func (a *Authority) Release(ctx context.Context, t wire.Trade, d TradeDetails, s Submission) (Submission, error) {
	refund := d.Outcome == "refund" && t.State == "refunding" && RefundApproved(t, d, s) == nil
	if d.Arbiter != a.PublicKey || !refund && (t.State != "payment_sent" || d.Outcome != "") {
		return s, errors.New("maker bond completion is not authorized")
	}
	// The seller's signed persona command authorizes this exact payout. Return
	// the arbiter's maker-bond share before the seller signs Bitcoin inputs, so
	// those final spending signatures first cross the wallet's submit barrier.
	if e := ValidatePayout(t, d, s, a.CheckpointScript, Person(t, d, "buyer").Key); e != nil {
		return s, e
	}
	if d.Payout == nil {
		return s, errors.New("buyer payout authorization is missing")
	}
	early, earlyError := ParsePSBT(d.Payout.SignedArkTx)
	full, fullError := ParsePSBT(s.SignedArkTx)
	if earlyError != nil || fullError != nil {
		return s, errors.New("buyer payout authorization is unreadable")
	}
	if early.UnsignedTx.TxHash() != full.UnsignedTx.TxHash() {
		return s, errors.New("buyer authorized a different payout")
	}
	return a.signPayout(ctx, s)
}

// Both exact persona consents are required; time never authorizes principal.
// The arbiter adds only its maker-bond share, never either principal key.
func RefundApproved(t wire.Trade, d TradeDetails, s Submission) error {
	if d.Outcome != "refund" || d.Cancellation == nil || d.RefundConsent == nil || d.Cancellation.Command.Actor == d.RefundConsent.Command.Actor {
		return errors.New("refund needs both participants")
	}
	for i, signed := range []*wire.SignedTradeCommand{d.Cancellation, d.RefundConsent} {
		c := signed.Command
		want := wire.TradeCommandAction("cancel")
		if i == 1 {
			want = "refund"
		}
		if c.Action != want || c.TradeId != t.Id || Role(t, c.Actor) == "" || !ValidateTradeCommand(c) || !Verify(c.Actor, signed.Signature, TradeCommandBytes(c)) {
			return errors.New("invalid cooperative refund consent")
		}
		var p TradePayload
		if json.Unmarshal([]byte(c.Payload), &p) != nil || p.Payout == nil || len(p.Payout.CheckpointTxs) != len(s.CheckpointTxs) {
			return errors.New("refund consent is incomplete")
		}
		left := append([]string{p.Payout.SignedArkTx, p.Payout.PendingProof}, p.Payout.CheckpointTxs...)
		right := append([]string{s.SignedArkTx, s.PendingProof}, s.CheckpointTxs...)
		for j, encoded := range left {
			a, err := ParsePSBT(encoded)
			if err != nil {
				return err
			}
			b, err := ParsePSBT(right[j])
			if err != nil {
				return err
			}
			if a.UnsignedTx.TxHash() != b.UnsignedTx.TxHash() {
				return errors.New("refund differs from exact consent")
			}
		}
	}
	return nil
}
func (a *Authority) Withdraw(ctx context.Context, t wire.Trade, d TradeDetails, s Submission) (Submission, error) {
	if d.Arbiter != a.PublicKey || (t.State != "listed" && t.State != "paused") || d.Outcome != "withdrawal" {
		return s, errors.New("maker bond withdrawal is not authorized")
	}
	// The maker's persona reserves withdrawal before disclosing any Bitcoin
	// spending signature. No principal, timeout or penalty is authorized here.
	if err := ValidatePayout(t, d, s, a.CheckpointScript); err != nil {
		return s, err
	}
	return a.signPayout(ctx, s)
}
func (a *Authority) PairBond(ctx context.Context, t wire.Trade, d TradeDetails, s Submission) (Submission, error) {
	if d.Arbiter != a.PublicKey || t.State != "matched" || d.Outcome != "pairing" {
		return s, errors.New("bond pairing is not authorized")
	}
	if e := ValidatePayout(t, d, s, a.CheckpointScript); e != nil {
		return s, e
	}
	return a.signPayout(ctx, s)
}
func (a *Authority) signPayout(ctx context.Context, s Submission) (Submission, error) {
	signed, e := a.Identity.SignTransaction(ctx, s.SignedArkTx, nil)
	if e != nil {
		return s, e
	}
	s.SignedArkTx = signed
	for i, encoded := range s.CheckpointTxs {
		cp, parseError := ParsePSBT(encoded)
		if parseError != nil {
			return s, parseError
		}
		has := slices.ContainsFunc(cp.Inputs[0].TaprootLeafScript, func(l *psbt.TaprootTapLeafScript) bool { return bytes.Contains(l.Script, mustKeyBytes(a.PublicKey)) })
		if has {
			s.CheckpointTxs[i], e = a.Identity.SignTransaction(ctx, encoded, nil)
			if e != nil {
				return s, e
			}
		}
	}
	s.PendingProof, e = a.Identity.SignTransaction(ctx, s.PendingProof, nil)
	if e != nil {
		return s, e
	}
	return s, nil
}
func mustKeyBytes(s string) []byte { b, _ := hex.DecodeString(s); return b }
