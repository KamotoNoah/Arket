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
	PayoutKey      string `json:"payoutKey"`
	BitcoinAddress string `json:"bitcoinAddress"`
	Appearance     string `json:"appearance,omitempty"`
}

const EscrowLockCount = 2

type Lock struct {
	Role   string `json:"role"`
	Txid   string `json:"txid"`
	Vout   uint32 `json:"vout"`
	Value  int64  `json:"value"`
	Script string `json:"script"`
	Signer string `json:"signer,omitempty"`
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
		if d.EarlyCancellation != nil && !d.EarlyCancellation.MakerTimeout {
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
		amounts, err := AllocateContributions(t, *d.Allocation)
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
	if err != nil || response.ArkTxid != expected.UnsignedTx.TxHash().String() || VerifyPreparedTransaction(received, expected) != nil || len(p.Checkpoints) != len(d.Locks) || len(p.Checkpoints) > EscrowLockCount {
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
	Operation string `json:"operation"`
	Locks     []Lock `json:"locks"`
}

type PaymentOption struct {
	Method      string     `json:"method"`
	Class       SpeedClass `json:"class"`
	Seconds     int64      `json:"seconds"`
	ChatSeconds int64      `json:"chatSeconds,omitempty"`
}

type JointReturn struct {
	Take     wire.SignedTradeCommand `json:"take"`
	Approval wire.SignedTradeCommand `json:"approval"`
}

type TradeDetails struct {
	JointReturn             *JointReturn                       `json:"jointReturn,omitempty"`
	OfflinePairing          *OfflinePairing                    `json:"offlinePairing,omitempty"`
	BuyerPermit             string                             `json:"buyerPermit,omitempty"`
	SalePermit              string                             `json:"salePermit,omitempty"`
	PaymentReport           *wire.SignedTradeCommand           `json:"paymentReport,omitempty"`
	RenewedRelease          bool                               `json:"renewedRelease,omitempty"`
	Rollover                *MakerPenalty                      `json:"rollover,omitempty"`
	ExpiryReturn            *MakerPenalty                      `json:"expiryReturn,omitempty"`
	BitcoinRecoveryRuling   string                             `json:"bitcoinRecoveryRuling,omitempty"`
	PaymentOptions          []PaymentOption                    `json:"paymentOptions"`
	DirectFunding           wire.DirectFundingTerms            `json:"directFunding"`
	FundingDeadline         int64                              `json:"fundingDeadline,omitempty"`
	Reserve                 int64                              `json:"reserve"`
	SWIFT                   *wire.SWIFTProfile                 `json:"swift,omitempty"`
	LatestMatchAt           int64                              `json:"latestMatchAt"`
	PublicDuration          int64                              `json:"publicDuration"`
	PublicUntil             int64                              `json:"publicUntil,omitempty"`
	DraftExpiresAt          int64                              `json:"draftExpiresAt"`
	DiscardedAt             int64                              `json:"discardedAt,omitempty"`
	EarlyCancellation       *EarlyCancellation                 `json:"earlyCancellation,omitempty"`
	PremiumBps              int64                              `json:"premiumBps,omitempty"`
	ContractDescription     string                             `json:"contractDescription,omitempty"`
	MinimumFiat             string                             `json:"minimumFiat"`
	Rate                    wire.ExchangeRate                  `json:"rate"`
	AcceptedRate            *wire.ExchangeRate                 `json:"acceptedRate,omitempty"`
	PaymentMethod           string                             `json:"paymentMethod"`
	Approvers               string                             `json:"approvers,omitempty"`
	RulingSelection         *RulingSelection                   `json:"rulingSelection,omitempty"`
	Executor                string                             `json:"executor,omitempty"`
	MakerBondPaired         bool                               `json:"makerBondPaired,omitempty"`
	PairingConsent          *wire.SignedTradeCommand           `json:"pairingConsent,omitempty"`
	PairingSignatures       []byte                             `json:"pairingSignatures,omitempty"`
	Allocation              *Allocation                        `json:"allocation,omitempty"`
	Bitcoin                 *BitcoinSettlement                 `json:"bitcoin,omitempty"`
	Dispute                 *wire.SignedTradeCommand           `json:"dispute,omitempty"`
	PriorRuling             *wire.SignedTradeCommand           `json:"priorRuling,omitempty"`
	PriorRulingConsent      *wire.SignedTradeCommand           `json:"priorRulingConsent,omitempty"`
	PriorRulingSelection    *RulingSelection                   `json:"priorRulingSelection,omitempty"`
	RenewalHistory          []EscrowRenewalRecord              `json:"renewalHistory,omitempty"`
	ReadinessProof          *DisputeRefreshProof               `json:"readinessProof,omitempty"`
	ReadinessRenewal        *wire.SignedTradeCommand           `json:"readinessRenewal,omitempty"`
	Renewal                 *wire.SignedTradeCommand           `json:"renewal,omitempty"`
	RefreshProof            *DisputeRefreshProof               `json:"refreshProof,omitempty"`
	DisputeRotations        []wire.SignedTradeCommand          `json:"disputeRotations,omitempty"`
	DisputeTranscript       []string                           `json:"disputeTranscript,omitempty"`
	DisputeTranscriptDigest string                             `json:"disputeTranscriptDigest,omitempty"`
	StatementDeadline       int64                              `json:"statementDeadline,omitempty"`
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
	FeeKey                  string                             `json:"feeKey,omitempty"`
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
}
type TradePayload struct {
	SpentBy           string                   `json:"spentBy,omitempty"`
	OfflinePairing    *OfflinePairing          `json:"offlinePairing,omitempty"`
	OfflineGrant      *OfflineGrant            `json:"offlineGrant,omitempty"`
	JointRenewal      *wire.SignedTradeCommand `json:"jointRenewal,omitempty"`
	PairedPenalty     *Submission              `json:"pairedPenalty,omitempty"`
	ReturnIfOutbid    bool                     `json:"returnIfOutbid,omitempty"`
	ReturnIfCancelled bool                     `json:"returnIfCancelled,omitempty"`
	TimeoutReturn     *TimeoutReturnApproval   `json:"timeoutReturn,omitempty"`
	PayoutDigest      string                   `json:"payoutDigest,omitempty"`
	RenewedRelease    string                   `json:"renewedRelease,omitempty"`
	Economics         *wire.TradeEconomics     `json:"economics,omitempty"`
	RenewFrom         string                   `json:"renewFrom,omitempty"`
	BitcoinHandoff    *BitcoinHandoff          `json:"bitcoinHandoff,omitempty"`
	PaymentOptions    []PaymentOption          `json:"paymentOptions"`
	SecurePrincipal   string                   `json:"securePrincipal,omitempty"`
	MakerTimeout      bool                     `json:"makerTimeout,omitempty"`
	PairingConsent    *wire.SignedTradeCommand `json:"pairingConsent,omitempty"`
	DirectFunding     *wire.DirectFundingTerms `json:"directFunding,omitempty"`
	Take              *wire.TakeTerms          `json:"take,omitempty"`
	Reserve           int64                    `json:"reserve,omitempty"`
	SWIFT             *wire.SWIFTProfile       `json:"swift,omitempty"`
	LatestMatchAt     int64                    `json:"latestMatchAt"`
	PublicDuration    int64                    `json:"publicDuration,omitempty"`
	PremiumBps        int64                    `json:"premiumBps,omitempty"`
	Bitcoin           *BitcoinSettlement       `json:"bitcoin,omitempty"`
	BitcoinSelection  bool                     `json:"bitcoinSelection,omitempty"`
	MinimumFiat       string                   `json:"minimumFiat,omitempty"`
	Rate              *wire.ExchangeRate       `json:"rate,omitempty"`
	Currency          string                   `json:"currency,omitempty"`
	PaymentMethod     string                   `json:"paymentMethod,omitempty"`
	Approvers         string                   `json:"approvers,omitempty"`
	Bundles           map[string]Submission    `json:"bundles,omitempty"`
	Executor          string                   `json:"executor,omitempty"`
	Allocation        *Allocation              `json:"allocation,omitempty"`
	Minimum           string                   `json:"minimum,omitempty"`
	Policy            string                   `json:"policy,omitempty"`
	Dispute           string                   `json:"dispute,omitempty"`
	Ruling            string                   `json:"ruling,omitempty"`
	RulingDigest      string                   `json:"rulingDigest,omitempty"`
	FeeSats           string                   `json:"feeSats,omitempty"`
	PenaltySats       string                   `json:"penaltySats,omitempty"`
	Reviewed          bool                     `json:"reviewed,omitempty"`
	EvidenceIDs       []string                 `json:"evidenceIDs,omitzero"` // Preserve [] for an explicit timeout review.
	NoStatementsAt    int64                    `json:"noStatementsAt,omitempty"`
	ChatDisclosure    string                   `json:"chatDisclosure,omitempty"`
	ChatIDs           []string                 `json:"chatIDs,omitempty"`
	PreviousState     string                   `json:"previousState,omitempty"`
	Principal         string                   `json:"principal,omitempty"`
	Fiat              string                   `json:"fiat,omitempty"`
	MakerRole         string                   `json:"makerRole,omitempty"`
	Generation        string                   `json:"generation,omitempty"`
	Person            *Participant             `json:"person,omitempty"`
	Locks             []Lock                   `json:"locks,omitempty"`
	Refresh           *DisputeRefresh          `json:"refresh,omitempty"`
	Payout            *Submission              `json:"payout,omitempty"`
	Preparation       *PayoutPreparation       `json:"preparation,omitempty"`
	Operation         string                   `json:"operation,omitempty"`
	Ciphers           []string                 `json:"ciphers,omitempty"`
	Cipher            string                   `json:"cipher,omitempty"`
	Commitment        string                   `json:"commitment,omitempty"`
	FundedOnly        bool                     `json:"fundedOnly,omitempty"`
	HoldForPayment    string                   `json:"holdForPayment,omitempty"`
	Standing          *StandingWindowEnvelope  `json:"standing,omitempty"`
	StandingRevision  *string                  `json:"standingRevision,omitempty"`
	Count             int                      `json:"count,omitempty"`
	Blinded           string                   `json:"blinded,omitempty"`

	ContractDescription string `json:"contractDescription,omitempty"`
	AcceptedDescription string `json:"acceptedDescription,omitempty"`
}

// DecodeTradePayload admits a single signed object. Unknown fields could
// otherwise silently change the meaning of the wallet's authorization.
func DecodeTradePayload(payload string) (TradePayload, error) {
	var p TradePayload
	if !decodeSignedObject(payload, &p) {
		return TradePayload{}, errors.New("invalid trade payload")
	}
	return p, nil
}

func decodeSignedObject(payload string, target any) bool {
	payload = strings.TrimSpace(payload)
	decoder := json.NewDecoder(strings.NewReader(payload))
	decoder.DisallowUnknownFields()
	return strings.HasPrefix(payload, "{") && decoder.Decode(target) == nil && decoder.InputOffset() == int64(len(payload))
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
	address, err := ReceivingAddress(p.PayoutKey, operator)
	return err == nil && address == p.Address
}
func AddressScript(address, operator string) ([]byte, error) {
	a, e := arklib.DecodeAddressV0(address)
	if e != nil || a.HRP != deployment.ArkHRP || hex.EncodeToString(schnorr.SerializePubKey(a.Signer)) != operator {
		return nil, errors.New("wrong Ark destination")
	}
	return script.P2TRScript(a.VtxoTapKey)
}

// Compare the parsed x-only keys, since the same key can have multiple hex spellings.
func contractKey(encoded string, assigned ...*btcec.PublicKey) (*btcec.PublicKey, error) {
	key, err := Key(encoded)
	if err == nil && slices.ContainsFunc(assigned, key.IsEqual) {
		return nil, errors.New("independent escrow signing keys required")
	}
	return key, err
}

// Identical policy composition to the browser, through ark-lib. Principal has
// no arbiter-only or timeout-refund leaf. Maker bonds support completed-trade
// payouts and unmatched withdrawal with the maker, plus a time-locked
// operator and arbiter path for a matched maker timeout.
// Paired contributions can share a script. Spending checks must bind each
// exact outpoint and amount to the signed trade generation.
func Contract(t wire.Trade, d TradeDetails, role string) (*script.TapscriptsVtxoScript, error) {
	if role != "maker_bond" && role != "taker_bond" {
		return nil, errors.New("unknown escrow output")
	}
	// Check before narrowing to the unsigned SDK type. The wallet encodes
	// relative time in whole BIP68 intervals.
	if d.Delay < arklib.SECONDS_MOD || d.Delay > arklib.SECONDS_MAX || d.Delay%arklib.SECONDS_MOD != 0 {
		return nil, errors.New("invalid escrow exit delay")
	}
	op, e := Key(d.EscrowSigner())
	if e != nil {
		return nil, e
	}
	arb, e := contractKey(d.Arbiter, op)
	if e != nil {
		return nil, e
	}
	delay := arklib.RelativeLocktime{Type: arklib.LocktimeTypeSecond, Value: uint32(d.Delay)}
	if role == "maker_bond" && !d.MakerBondPaired {
		maker, e := contractKey(d.Maker.Key, op, arb)
		if e != nil {
			return nil, e
		}
		if !d.ValidFundingTerms() {
			return nil, errors.New("invalid publication bond maturity")
		}
		penaltyAt := arklib.AbsoluteLocktime(d.LatestMatchAt + d.DirectFunding.FundingWindow)
		contract := offerTree(maker, arb, op, delay, penaltyAt)
		if d.OfflinePairing != nil {
			policy, err := offlinePolicy(t, d)
			if err != nil {
				return nil, err
			}
			contract.Closures = append(contract.Closures, policy.fill)
		}
		return contract, nil
	}
	buyer, e := contractKey(Person(t, d, "buyer").Key, op, arb)
	if e != nil {
		return nil, e
	}
	seller, e := contractKey(Person(t, d, "seller").Key, op, arb, buyer)
	if e != nil {
		return nil, e
	}
	return escrowTree(buyer, seller, arb, op, delay), nil
}

// The maker's unpaired bond has its own spend path. All paired contributions
// share a script, including the maker's bond once it enters the escrow.
func paymentLeaf(t wire.Trade, d TradeDetails, role, executor string) ([]byte, error) {
	contract, err := Contract(t, d, role)
	if err != nil {
		return nil, err
	}
	var path int
	switch {
	case role == "maker_bond" && !d.MakerBondPaired:
		path = offerSpendPath
	case executor == "":
		path = escrowReleasePath
	case executor == "seller":
		path = escrowSellerRulingPath
	case executor == "buyer":
		path = escrowBuyerRulingPath
	default:
		return nil, errors.New("invalid escrow executor")
	}
	return contract.Closures[path].Script()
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

func escrowPair(locks []Lock) bool {
	return len(locks) == EscrowLockCount && locks[0].Role == "maker_bond" && locks[1].Role == "taker_bond"
}

// The publication output is replaced in place when the maker pairs. Both
// escrow outputs then use the same script but must have distinct outpoints.
func validEscrows(t wire.Trade, d TradeDetails, locks []Lock) bool {
	d.Locks = locks
	if d.Taker == nil || !escrowPair(locks) ||
		locks[0].Txid == locks[1].Txid && locks[0].Vout == locks[1].Vout {
		return false
	}
	var script string
	for i, lock := range locks {
		if !ValidKey(lock.Txid) || lock.Value <= 0 || lock.Value != LockValue(t, d, lock.Role) {
			return false
		}
		if i == 0 || !d.MakerBondPaired {
			pk, err := ContractScript(t, d, lock.Role)
			if err != nil {
				return false
			}
			script = hex.EncodeToString(pk)
		}
		if lock.Script != script {
			return false
		}
	}
	return true
}

func PayoutOutputs(t wire.Trade, d TradeDetails) ([]*btcwire.TxOut, error) {
	if d.Outcome == "take_return" {
		return takeReturnOutputs(t, d)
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
		value := LockValue(t, d, "maker_bond")
		if value <= 0 {
			return nil, errors.New("invalid paired maker amount")
		}
		return []*btcwire.TxOut{btcwire.NewTxOut(value, target)}, nil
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
	if !validEscrows(t, d, d.Locks) || !d.MakerBondPaired && d.Outcome != "refund" {
		return nil, errors.New("payout requires both exact escrow outputs")
	}
	if d.Outcome == "refund" || d.Outcome == "dispute" {
		if d.Outcome == "dispute" {
			if t.PolicyId != PolicyID || d.Allocation == nil {
				return nil, errors.New("percentage ruling requires its originally agreed full funding")
			}
			amounts, err := AllocateContributions(t, *d.Allocation)
			if err != nil {
				return nil, err
			}
			dest := []string{"buyer", "seller", "coordinator"}
			out := []*btcwire.TxOut{}
			for i, amount := range amounts {
				if amount == 0 {
					continue
				}
				pk, e := payoutScript(t, d, dest[i])
				if e != nil {
					return nil, e
				}
				out = append(out, btcwire.NewTxOut(amount, pk))
			}
			return out, nil
		}
		totals := map[string]int64{}
		for _, lock := range d.Locks {
			totals[LockOwner(t, lock.Role)] = lock.Value
		}
		var out []*btcwire.TxOut
		for _, owner := range []string{"buyer", "seller"} {
			pk, err := payoutScript(t, d, owner)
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
	dest := []string{"buyer", "seller", "coordinator"}
	out := make([]*btcwire.TxOut, 3)
	for i, a := range dest {
		pk, e := payoutScript(t, d, a)
		if e != nil {
			return nil, e
		}
		out[i] = btcwire.NewTxOut(amounts[i], pk)
	}
	return out, nil
}
func ParsePSBT(encoded string) (*psbt.Packet, error) {
	// Match the wallet and the Ark writer for mixed-input seller funding.
	if len(encoded) > 128_000 {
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

// Ark's intent.Verify checks the message outpoint and signatures, but
// reconstructs the message prevout itself. Also bind the PSBT our signer
// receives to the wallet's cooperative proof template, even before signing.
func matchesIntentProof(proof *psbt.Packet, inputs, outputs int) bool {
	tx := proof.UnsignedTx
	if inputs < 1 || len(proof.Inputs) != inputs+1 || len(tx.TxOut) != outputs || tx.Version != 2 || tx.LockTime != 0 {
		return false
	}
	for i, in := range proof.Inputs {
		if tx.TxIn[i].Sequence != btcwire.MaxTxInSequenceNum || in.WitnessUtxo == nil ||
			in.SighashType != txscript.SigHashAll || len(in.TaprootLeafScript) != 1 ||
			in.TaprootLeafScript[0].LeafVersion != txscript.BaseLeafVersion {
			return false
		}
		for _, sig := range in.TaprootScriptSpendSig {
			if sig.SigHash != txscript.SigHashAll {
				return false
			}
		}
	}
	message, first := proof.Inputs[0], proof.Inputs[1]
	return message.WitnessUtxo.Value == 0 && bytes.Equal(message.WitnessUtxo.PkScript, first.WitnessUtxo.PkScript) &&
		bytes.Equal(message.TaprootLeafScript[0].Script, first.TaprootLeafScript[0].Script)
}

// The provider accepts unsigned checkpoints at submission. Keep all trader
// signatures on the retained packet until its reply has been verified.
func UnsignedCheckpoint(cp *psbt.Packet) (string, error) {
	if len(cp.Inputs) != 1 {
		return "", errors.New("expected one checkpoint input")
	}
	unsigned := *cp
	unsigned.Inputs = []psbt.PInput{cp.Inputs[0]}
	unsigned.Inputs[0].TaprootScriptSpendSig = nil
	return unsigned.B64Encode()
}

// Ark may return checkpoints in a different order. Bind the complete signed
// set by transaction ID; never reorder or rebuild the wallet's saved request.
func VerifyFinalCheckpoints(signed, expected []string) error {
	if len(signed) != len(expected) || len(expected) < 1 || len(expected) > 100 {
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

// ReleaseApproval references the buyer's already stored transaction. A signature
// over the command binds its network, trade, revision and the entire ordered set
// of unsigned transaction IDs. Signing metadata is verified by ValidatePayout.
func ReleaseApproval(s Submission) (TradePayload, error) {
	if len(s.CheckpointTxs) != EscrowLockCount {
		return TradePayload{}, errors.New("incomplete release")
	}
	ids := []string{"arket.release.v1"}
	for _, encoded := range []string{s.SignedArkTx, s.CheckpointTxs[0], s.CheckpointTxs[1], s.PendingProof} {
		tx, err := ParsePSBT(encoded)
		if err != nil {
			return TradePayload{}, err
		}
		ids = append(ids, tx.UnsignedTx.TxHash().String())
	}
	raw, err := json.Marshal(ids)
	if err != nil {
		return TradePayload{}, err
	}
	digest := sha256.Sum256(raw)
	return TradePayload{Operation: ids[1], PayoutDigest: hex.EncodeToString(digest[:])}, nil
}

var errReleasePolicy = errors.New("transaction differs from the signed release policy")

func ValidatePayout(t wire.Trade, d TradeDetails, s Submission, checkpointScript string, required ...string) error {
	if d.Outcome == "pairing" && t.MakerRole != "buyer" {
		return errors.New("seller pairing requires the sale funding inputs")
	}
	if d.RenewedRelease && (d.Outcome != "" || d.Payout != nil) {
		return errors.New("renewed release conflicts with an existing payout")
	}
	expected, err := PayoutOutputs(t, d)
	if err != nil {
		return err
	}
	executor := ""
	if d.RenewedRelease || d.Outcome == "dispute" || d.Outcome == "early_refund" {
		executor = Executor(d)
	}
	return validatePayout(t, d, s, checkpointScript, expected, executor, required...)
}

func validatePayout(t wire.Trade, d TradeDetails, s Submission, checkpointScript string, expected []*btcwire.TxOut, executor string, required ...string) error {
	checkpoint, e := hex.DecodeString(checkpointScript)
	if e != nil || len(checkpoint) == 0 {
		return errors.New("checkpoint policy unavailable")
	}
	tx, e := ParsePSBT(s.SignedArkTx)
	if e != nil {
		return e
	}
	count := len(d.Locks)
	if count == 0 || len(s.CheckpointTxs) != count || len(tx.Inputs) != count {
		return errors.New("payout requires the exact locked inputs and outputs")
	}
	// Both release paths have the same economic terms. Refunds, rollovers
	// and other non-sale transactions have their own output lists.
	release := d.MakerBondPaired && d.Outcome == ""
	if release && t.PolicyId != PolicyID {
		return errReleasePolicy
	}
	if !matchesCooperativeTx(tx.UnsignedTx) || !matchesPayoutOutputs(tx.UnsignedTx, expected, release) {
		if release {
			return errReleasePolicy
		}
		return errors.New("payout allocation differs")
	}
	proof, e := ParsePSBT(s.PendingProof)
	if e != nil || !matchesIntentProof(proof, count, 1) || proof.UnsignedTx.TxOut[0].Value != 0 ||
		!bytes.Equal(proof.UnsignedTx.TxOut[0].PkScript, []byte{txscript.OP_RETURN}) {
		return errors.New("missing exact pending proof")
	}
	if d.OfflinePairing != nil && !d.MakerBondPaired && d.Locks[0].Role == "maker_bond" {
		if err := verifyOfflineTweaks(t, d, tx, proof); err != nil {
			return err
		}
	}
	seen := make(map[btcwire.OutPoint]bool, count)
	// Verification is asymmetric by design: only the required keys must have
	// signed these exact bytes. Every other leaf key is skipped because the
	// poster's persona command already binds the payload, every input and
	// output is recomputed above, and submission cannot complete without each
	// missing signature. A skip never widens what the arbiter may sign.
	skip := []string{d.EscrowSigner()}
	if !slices.Contains(required, d.Arbiter) {
		skip = append(skip, d.Arbiter)
	}
	for _, person := range []Participant{d.Maker, Person(t, d, "buyer"), Person(t, d, "seller")} {
		if person.Key != "" && !slices.Contains(required, person.Key) {
			skip = append(skip, person.Key)
		}
	}
	// Both paired locks spend the same leaf. Unpaired refunds use two trees.
	var want []byte
	for i, encoded := range s.CheckpointTxs {
		cp, e := ParsePSBT(encoded)
		if e != nil || len(cp.Inputs) != 1 || len(cp.UnsignedTx.TxOut) != 2 || !matchesCooperativeTx(cp.UnsignedTx) {
			return errors.New("invalid payout checkpoint")
		}
		point := cp.UnsignedTx.TxIn[0].PreviousOutPoint
		locked := d.Locks[i]
		if point.Hash.String() != locked.Txid || point.Index != locked.Vout || seen[point] {
			return errors.New("payout inputs differ")
		}
		seen[point] = true
		in := cp.Inputs[0]
		if !matchesPayoutInput(in.WitnessUtxo, locked, release) || len(in.TaprootLeafScript) != 1 || in.SighashType != txscript.SigHashDefault {
			return errors.New("checkpoint input differs")
		}
		if d.Outcome == "pairing" && t.MakerRole == "seller" && i > 0 {
			want, e = pairingWalletLeaf(d, in.TaprootLeafScript[0].Script, in.TaprootLeafScript[0].ControlBlock, in.WitnessUtxo.PkScript)
		} else if i == 0 || !d.MakerBondPaired {
			want, e = paymentLeaf(t, d, locked.Role, executor)
		}
		if e != nil {
			return e
		}
		if in.TaprootLeafScript[0].LeafVersion != txscript.BaseLeafVersion || !bytes.Equal(in.TaprootLeafScript[0].Script, want) {
			return errors.New("payout authorization leaf differs")
		}
		if cp.UnsignedTx.TxOut[0].Value != locked.Value {
			return errors.New("checkpoint changes value")
		}
		ref := tx.UnsignedTx.TxIn[i].PreviousOutPoint
		if ref.Hash != cp.UnsignedTx.TxHash() || ref.Index != 0 || tx.Inputs[i].WitnessUtxo == nil || !bytes.Equal(tx.Inputs[i].WitnessUtxo.PkScript, cp.UnsignedTx.TxOut[0].PkScript) || tx.Inputs[i].WitnessUtxo.Value != locked.Value {
			return errors.New("Ark checkpoint binding differs")
		}
		if len(tx.Inputs[i].TaprootLeafScript) != 1 || tx.Inputs[i].TaprootLeafScript[0].LeafVersion != txscript.BaseLeafVersion || !bytes.Equal(tx.Inputs[i].TaprootLeafScript[0].Script, want) {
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
		proofIn := proof.Inputs[i+1]
		proofPoint := proof.UnsignedTx.TxIn[i+1].PreviousOutPoint
		if proofPoint != point || proofIn.WitnessUtxo.Value != locked.Value || !bytes.Equal(proofIn.WitnessUtxo.PkScript, in.WitnessUtxo.PkScript) ||
			!bytes.Equal(proofIn.TaprootLeafScript[0].Script, want) {
			return errors.New("pending proof input differs")
		}
		// Both participant signatures commit to every payout output (DEFAULT only).
		if e := VerifySignatures(cp, skip...); e != nil {
			return e
		}
	}
	if e = VerifySignatures(tx, skip...); e != nil {
		return e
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

// Authority messages use BIP340 over the SHA-256 of the domain-specific
// bytes. Trader commands use Ed25519 over their original bytes.
func verifyAuthorityMessage(key, signature string, message []byte) bool {
	if len(signature) != 2*schnorr.SignatureSize {
		return false
	}
	public, err := Key(key)
	if err != nil {
		return false
	}
	raw, err := hex.DecodeString(signature)
	if err != nil {
		return false
	}
	sig, err := schnorr.ParseSignature(raw)
	if err != nil {
		return false
	}
	digest := sha256.Sum256(message)
	return sig.Verify(digest[:], public)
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
	if d.Payout == nil || s.SignedArkTx != d.Payout.SignedArkTx || s.PendingProof != d.Payout.PendingProof ||
		!slices.Equal(s.CheckpointTxs, d.Payout.CheckpointTxs) {
		return s, errors.New("buyer payout authorization differs")
	}
	if !refund {
		if _, err := paymentReportDigest(t, d); err != nil {
			return s, err
		}
	}
	if e := ValidatePayout(t, d, s, a.CheckpointScript, Person(t, d, "buyer").Key); e != nil {
		return s, e
	}
	// Paired inputs on this path only use the traders and Ark operator.
	// The publication bond alone needs the arbiter's share on return.
	if d.MakerBondPaired {
		return s, nil
	}
	return a.signPayout(ctx, s)
}

// Both exact persona consents are required; time never authorizes principal.
// Only a return of the unpaired publication output needs the arbiter.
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
	if e := ValidatePayout(t, d, s, a.CheckpointScript, d.Maker.Key); e != nil {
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
	// The caller retains the original signed approval for exact replay.
	s.CheckpointTxs = slices.Clone(s.CheckpointTxs)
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
