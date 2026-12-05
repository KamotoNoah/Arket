package market

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strconv"

	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

// MatchProof authenticates the coordinator's match stamp, with the same
// authority identity that signs rates. Matching fixes the amount and the
// agreed duration; it does not start the payment clock, so the stamp carries
// match history (the exact matched second) and the reviewed duration, never a
// deadline that could later be mistaken for payment readiness.
type MatchProof struct {
	Window    int64  `json:"window"`
	MatchedAt int64  `json:"matchedAt"`
	Signature string `json:"signature"`
}

func MatchProofBytes(tradeID string, d TradeDetails, p MatchProof) []byte {
	var currency, route string
	if d.PaymentMethod == "swift" && d.SWIFT != nil {
		currency, route = d.SWIFT.Currency, d.SWIFT.Route
	}
	return []byte("arket.match.v4|" + Coordinator + "|" + Network + "|" + PolicyID + "|" + tradeID + "|" + d.Generation + "|" +
		strconv.FormatInt(p.Window, 10) + "|" + strconv.FormatInt(p.MatchedAt, 10) + "|" + d.PaymentMethod + "|" +
		strconv.FormatInt(PaymentWindowCap(d.PaymentMethod, d.PaymentWindow(d.PaymentMethod)), 10) + "|" +
		strconv.FormatInt(d.ReserveSeconds(), 10) + "|" + currency + "|" + route)
}

func (a *Authority) SignMatch(ctx context.Context, tradeID string, d TradeDetails) (MatchProof, error) {
	p := MatchProof{Window: d.Window, MatchedAt: d.MatchedAt}
	signature, err := a.signMessage(ctx, MatchProofBytes(tradeID, d, p))
	p.Signature = signature
	return p, err
}

// TimingProof authenticates the one payment-and-confirmation clock. It is
// signed at the verified payout transition that first commits the fully funded
// trade, and binds the coordinator, the exact trade generation, the reviewed
// duration and both timestamps. Recovery, reload and every later execution
// re-verify this proof rather than deriving a deadline from the current time,
// a match stamp or a configuration value.
type TimingProof struct {
	Method    string `json:"method"`
	SendBy    int64  `json:"sendBy,omitempty"`
	Window    int64  `json:"window"`
	ReadyAt   int64  `json:"readyAt"`
	Deadline  int64  `json:"deadline"`
	Signature string `json:"signature"`
}

// The signed bytes bind the coordinator service, the network, the policy, the
// exact trade generation, the reviewed duration and both timestamps: a proof
// from another service, network or policy can never authorize this trade.
func TimingProofBytes(tradeID, generation string, p TimingProof) []byte {
	return []byte("arket.timing.v2|" + Coordinator + "|" + Network + "|" + PolicyID + "|" + tradeID + "|" + generation + "|" +
		strconv.FormatInt(p.Window, 10) + "|" + strconv.FormatInt(p.ReadyAt, 10) + "|" +
		strconv.FormatInt(p.Deadline, 10) + "|" + p.Method + "|" + strconv.FormatInt(p.SendBy, 10))
}

func (a *Authority) SignTiming(ctx context.Context, tradeID, generation string, window, readyAt int64, method string) (TimingProof, error) {
	p := TimingProof{Window: window, ReadyAt: readyAt, Method: method}
	deadline, sendBy, err := ResolvePaymentTiming(p.Method, window, readyAt)
	if err != nil {
		return p, err
	}
	p.Deadline, p.SendBy = deadline, sendBy
	signature, err := a.signMessage(ctx, TimingProofBytes(tradeID, generation, p))
	p.Signature = signature
	return p, err
}

// VerifyTiming accepts only the exact stamped clock: a duration at or above
// the product floor, the proof's own arithmetic, and fields equal to the trade
// summary about to execute. A funded trade without a valid proof is invalid
// state, never permission to execute and never an exemption.
func VerifyTiming(tradeID string, d TradeDetails, authority string) error {
	p := d.TimingProof
	if p == nil || p.Window < MinWindow || p.Window%3600 != 0 || p.ReadyAt <= 0 || p.Method != d.PaymentMethod ||
		p.Window != d.PaymentWindow(d.PaymentMethod) || p.ReadyAt != d.PaymentReadyAt || p.Deadline != d.Deadline {
		return errors.New("the payment window has no valid readiness proof")
	}
	deadline, sendBy, err := ResolvePaymentTiming(p.Method, p.Window, p.ReadyAt)
	if err != nil || p.Deadline != deadline || p.SendBy != sendBy {
		return errors.New("the payment window differs from the accepted rail")
	}
	public, err := Key(authority)
	if err != nil {
		return errors.New("the platform timing key is unavailable")
	}
	raw, err := hex.DecodeString(p.Signature)
	if err != nil {
		return errors.New("the payment window has no valid readiness proof")
	}
	signature, err := schnorr.ParseSignature(raw)
	if err != nil {
		return errors.New("the payment window has no valid readiness proof")
	}
	digest := sha256.Sum256(TimingProofBytes(tradeID, d.Generation, *p))
	if !signature.Verify(digest[:], public) {
		return errors.New("the payment window has no valid readiness proof")
	}
	return nil
}

// VerifyMatch accepts only the exact stamped terms: a complete current-format
// window, the authenticated stamp's own arithmetic, and fields equal to the
// trade summary the caller is about to execute on.
func VerifyMatch(tradeID string, d TradeDetails, authority string) error {
	p := d.MatchProof
	if p == nil || p.Window < MinWindow || p.MatchedAt <= 0 ||
		p.Window != d.Window || p.MatchedAt != d.MatchedAt {
		return errors.New("match terms are missing, inconsistent or below the protocol minimum")
	}
	public, err := Key(authority)
	if err != nil {
		return err
	}
	raw, err := hex.DecodeString(p.Signature)
	if err != nil {
		return err
	}
	signature, err := schnorr.ParseSignature(raw)
	if err != nil {
		return err
	}
	digest := sha256.Sum256(MatchProofBytes(tradeID, d, *p))
	if !signature.Verify(digest[:], public) {
		return errors.New("match proof signature is invalid")
	}
	return nil
}

// The coordinator stamps the first qualifying observation under the trade lock.
// Confirmation may advance that observation without moving its timestamp.
