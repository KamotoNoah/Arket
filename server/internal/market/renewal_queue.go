package market

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"slices"
	"time"

	"arket/server/internal/wire"
	"github.com/arkade-os/arkd/pkg/ark-lib/intent"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcutil/psbt"
)

// RenewalQueue carries only the participant's signatures. Both operations
// cover the exact escrow inputs, excluding any separate fee sponsor.
type RenewalQueue struct {
	ExpiresAt int64  `json:"expiresAt"`
	Inspect   string `json:"inspect"`
	Cancel    string `json:"cancel"`
}

type QueueProof struct {
	Message string
	Proof   string
}

type QueueProofs struct {
	Inspect   QueueProof
	Cancel    QueueProof
	ExpiresAt int64
}

// Allow time for the registration lease, cleanup and a second batch.
const queueMargin = 10 * 60

func (q *RenewalQueue) Expiring(now int64) bool {
	return q != nil && q.ExpiresAt < now+queueMargin
}

// Check the lifetime on admission only. Historical proofs must remain
// verifiable after expiry, including during a delayed settlement.
func (q *RenewalQueue) Covers(now, expiry int64) bool {
	return q != nil && q.ExpiresAt >= max(now, expiry)+queueMargin &&
		q.ExpiresAt <= max(now+45*86400, expiry+48*3600)+queueMargin
}

// queueProofs is called only after verifying the registration's inputs,
// spending leaves, signer and amounts. Do not accept client-supplied messages.
func (q *RenewalQueue) queueProofs(registration *psbt.Packet, actorKey string) (QueueProofs, error) {
	var proofs QueueProofs
	invalid := errors.New("invalid renewal queue authorization")
	if q == nil || q.ExpiresAt <= 0 || len(registration.Inputs) < EscrowLockCount+1 {
		return proofs, invalid
	}
	proofs.ExpiresAt = q.ExpiresAt
	inputs := make([]intent.Input, EscrowLockCount)
	for i := range inputs {
		in := registration.UnsignedTx.TxIn[i+1]
		inputs[i] = intent.Input{OutPoint: &in.PreviousOutPoint, Sequence: in.Sequence, WitnessUtxo: registration.Inputs[i+1].WitnessUtxo}
	}
	proofs.Inspect.Message, _ = (intent.GetIntentMessage{BaseMessage: intent.BaseMessage{Type: intent.IntentMessageTypeGetIntent}, ExpireAt: q.ExpiresAt}).Encode()
	proofs.Cancel.Message, _ = (intent.DeleteMessage{BaseMessage: intent.BaseMessage{Type: intent.IntentMessageTypeDelete}, ExpireAt: q.ExpiresAt}).Encode()
	for _, item := range []struct {
		dst        *QueueProof
		signatures string
	}{{&proofs.Inspect, q.Inspect}, {&proofs.Cancel, q.Cancel}} {
		const size = (EscrowLockCount + 1) * 64
		if len(item.signatures) != base64.StdEncoding.EncodedLen(size) {
			return proofs, invalid
		}
		raw, err := base64.StdEncoding.Strict().DecodeString(item.signatures)
		if err != nil || len(raw) != size {
			return proofs, invalid
		}
		p, err := intent.New(item.dst.Message, inputs, nil)
		if err != nil {
			return proofs, err
		}
		for i := range p.Inputs {
			src := registration.Inputs[i]
			var participant *psbt.TaprootScriptSpendSig
			for _, sig := range src.TaprootScriptSpendSig {
				if hex.EncodeToString(sig.XOnlyPubKey) == actorKey {
					copy := *sig
					copy.Signature = raw[i*64 : (i+1)*64]
					participant = &copy
					break
				}
			}
			if participant == nil {
				return proofs, invalid
			}
			p.Inputs[i] = psbt.PInput{WitnessUtxo: src.WitnessUtxo, SighashType: src.SighashType, TaprootLeafScript: src.TaprootLeafScript, TaprootScriptSpendSig: []*psbt.TaprootScriptSpendSig{participant}, Unknowns: src.Unknowns}
		}
		item.dst.Proof, err = p.B64Encode()
		if err != nil {
			return proofs, err
		}
	}
	return proofs, nil
}

func (p QueueProofs) verify(skip ...*btcec.PublicKey) error {
	for _, op := range []QueueProof{p.Inspect, p.Cancel} {
		if err := intent.Verify(op.Proof, op.Message, skip); err != nil {
			return err
		}
	}
	return nil
}

// SignRenewalQueue authenticates the original registration even if a long
// outage has exhausted the queue grant. In that case either participant may
// supply fresh queue signatures over these same inputs. The registration
// checked by the lookup is always the original one.
func (a *Authority) SignRenewalQueue(ctx context.Context, t wire.Trade, d TradeDetails, actor string, signed DisputeRefresh, replacement *EscrowRenewal) (QueueProofs, error) {
	var proofs QueueProofs
	if d.Arbiter != a.PublicKey || signed.Queue == nil {
		return proofs, errors.New("renewal queue authorization is unavailable")
	}
	if err := validateDisputeRefresh(t, d, d.Locks, actor, signed, d.Arbiter); err != nil {
		return proofs, err
	}
	now := time.Now().Unix()
	if replacement != nil {
		if !signed.Queue.Expiring(now) || replacement.Consent == nil || replacement.Refresh == nil ||
			!replacement.Refresh.Queue.Covers(now, 0) || !slices.Equal(replacement.Locks, d.Locks) {
			return proofs, errors.New("invalid queue replacement")
		}
		signed, actor = *replacement.Refresh, replacement.Consent.Command.Actor
		if err := validateDisputeRefresh(t, d, d.Locks, actor, signed); err != nil {
			return proofs, err
		}
	}
	if signed.Queue.ExpiresAt <= now {
		return proofs, errors.New("renewal queue authorization expired")
	}
	reg, err := ParsePSBT(signed.Proof)
	if err != nil {
		return proofs, err
	}
	proofs, err = signed.Queue.queueProofs(reg, Person(t, d, Role(t, actor)).Key)
	if err != nil {
		return proofs, err
	}
	for _, op := range []*QueueProof{&proofs.Inspect, &proofs.Cancel} {
		op.Proof, err = a.Identity.SignTransaction(ctx, op.Proof, nil)
		if err != nil {
			return QueueProofs{}, err
		}
	}
	operator, err := Key(d.EscrowSigner())
	if err != nil {
		return QueueProofs{}, err
	}
	return proofs, proofs.verify(operator)
}
