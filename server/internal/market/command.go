package market

import (
	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
)

// CanDiscardDraft is checked before planning and again against the locked row.
func CanDiscardDraft(t wire.Trade, d TradeDetails, c wire.TradeCommand, generation string) bool {
	return c.Actor == t.Maker && t.State == "draft" && generation == d.Generation &&
		t.Taker == nil && d.DiscardedAt == 0 && len(d.Locks) == 0 && len(d.Funding) == 0
}

// Availability shares matching's locked revision. It changes no funded terms,
// admission or authority; the caller observes the original bond before resume.
func OfferAvailability(t wire.Trade, d TradeDetails, c wire.TradeCommand, generation string, at int64) (wire.TradeState, bool) {
	if c.Actor != t.Maker || c.TradeId != t.Id || c.ExpectedRevision != t.Revision ||
		t.Taker != nil || d.Taker != nil || generation != d.Generation || !ValidID(generation) || d.Outcome != "" || len(d.Funding) != 0 ||
		len(d.Locks) != 1 || d.Locks[0].Role != "maker_bond" {
		return "", false
	}
	if c.Action == "pause" && t.State == "listed" {
		return "paused", true
	}
	if c.Action == "resume" && t.State == "paused" && d.PublicUntil > 0 && !OfferExpired(d, at) {
		return "listed", true
	}
	return "", false
}

const Network = deployment.Network
const Coordinator = deployment.Coordinator
const PolicyID = "arket-market-v4"

var hexSignature = regexp.MustCompile(`^[0-9a-f]{128}$`)
var hexKey = regexp.MustCompile(`^[0-9a-f]{64}$`)
var uuid = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
var decimal = regexp.MustCompile(`^(0|[1-9][0-9]{0,17})$`)

func Decimal(s string) (int64, error) {
	if !decimal.MatchString(s) {
		return 0, errors.New("invalid decimal")
	}
	return strconv.ParseInt(s, 10, 64)
}

func ValidKey(s string) bool { return hexKey.MatchString(s) }
func ValidID(s string) bool  { return uuid.MatchString(s) }

func SessionActorBytes(nonce, session, actor string) []byte {
	b, _ := json.Marshal([]string{"arket.session-actor.v1", Network, Coordinator, nonce, session, actor})
	return b
}
func Verify(actor, signature string, message []byte) bool {
	if !ValidKey(actor) || !hexSignature.MatchString(signature) {
		return false
	}
	key, _ := hex.DecodeString(actor)
	sig, err := hex.DecodeString(signature)
	return err == nil && ed25519.Verify(key, message, sig)
}

// Amounts are bounded by policy before multiplying, including the ceiling term.
func Fees(sats int64) (maker, taker int64, err error) {
	if sats < MinPrincipal || sats > 5_000_000 {
		return 0, 0, errors.New("principal outside market limits")
	}
	// Rounded up, and at the minimum principal already the 330-sat dust limit:
	// the coordinator's share is one payout output the provider would refuse below it.
	return (sats*50 + 9_999) / 10_000, (sats*100 + 9_999) / 10_000, nil
}

// MinPrincipal is the smallest accepted trade: 22,000 sats keeps the coordinator's
// 0.5% + 1% fee output at or above the 330-sat dust limit.
const MinPrincipal int64 = 22_000
