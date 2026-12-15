package market

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
)

const caseChatDomain = "arket.case-chat.v1"

var ErrCaseMessage = errors.New("invalid case message")

// A case thread belongs to one trade persona. Its identity survives an
// escrow renewal and is independent of both the trade revision and chat.
type CaseThread struct {
	Trade       string `json:"trade"`
	Dispute     string `json:"dispute"`
	Participant string `json:"participant"`
	Arbiter     string `json:"-"`
}

type CaseMessage struct {
	ID        string    `json:"id"`
	Author    string    `json:"author"`
	Cipher    string    `json:"cipher"`
	Signature string    `json:"signature"`
	CreatedAt time.Time `json:"createdAt"`
}

type casePlaintext struct {
	Domain string `json:"domain"`
	CaseThread
	Author string `json:"author"`
	ID     string `json:"id"`
	Text   string `json:"text"`
}

func validCaseText(text string) bool {
	return len(text) <= 2000 && utf8.ValidString(text) &&
		strings.ContainsFunc(text, func(r rune) bool { return !unicode.IsSpace(r) && r != '\ufeff' }) &&
		!strings.ContainsFunc(text, func(r rune) bool {
			return unicode.IsControl(r) && r != '\n' && r != '\r' && r != '\t'
		})
}

func (c CaseThread) MessageBytes(message CaseMessage) []byte {
	return []byte(strings.Join([]string{caseChatDomain, Network, Coordinator, c.Trade, c.Dispute,
		c.Participant, c.Arbiter, message.Author, message.ID, message.Cipher}, "\n"))
}

func (c CaseThread) authentic(message CaseMessage) bool {
	if !ValidID(message.ID) || !hexSignature.MatchString(message.Signature) ||
		len(message.Cipher) < 132 || len(message.Cipher) > 8192 || strings.ContainsAny(message.Cipher, "\r\n") {
		return false
	}
	switch message.Author {
	case "trader":
		return Verify(c.Participant, message.Signature, c.MessageBytes(message))
	case "arbiter":
		pub, err := Key(c.Arbiter)
		if err != nil {
			return false
		}
		raw, _ := hex.DecodeString(message.Signature)
		sig, err := schnorr.ParseSignature(raw)
		digest := sha256.Sum256(c.MessageBytes(message))
		return err == nil && sig.Verify(digest[:], pub)
	}
	return false
}

// Only the pinned authority and the participant's per-trade chat key
// can derive this conversation key. Disclosure of trade chat is unrelated.
func (a *Authority) CaseChatKey(ctx context.Context, chat string) ([32]byte, error) {
	peer, err := nostr.PubKeyFromHex(chat)
	if err != nil {
		return [32]byte{}, ErrCaseMessage
	}
	raw, err := a.Identity.Dump(ctx)
	if err != nil {
		return [32]byte{}, err
	}
	secret, err := nostr.SecretKeyFromHex(raw)
	defer clear(secret[:])
	if err != nil || secret.Public().Hex() != a.PublicKey {
		return [32]byte{}, errors.New("case authority unavailable")
	}
	return nip44.GenerateConversationKey(peer, secret)
}

func (c CaseThread) OpenMessage(key [32]byte, message CaseMessage) (string, error) {
	if !c.authentic(message) {
		return "", ErrCaseMessage
	}
	raw, err := nip44.Decrypt(message.Cipher, key)
	var p map[string]string
	if err != nil || !utf8.ValidString(raw) || json.Unmarshal([]byte(raw), &p) != nil ||
		len(p) != 7 || p["domain"] != caseChatDomain || p["trade"] != c.Trade || p["dispute"] != c.Dispute || p["participant"] != c.Participant ||
		p["author"] != message.Author || p["id"] != message.ID || !validCaseText(p["text"]) {
		return "", ErrCaseMessage
	}
	return p["text"], nil
}

func (a *Authority) SealCaseReply(ctx context.Context, c CaseThread, key [32]byte, id, text string) (CaseMessage, error) {
	if !ValidID(id) || a.PublicKey != c.Arbiter || !validCaseText(text) {
		return CaseMessage{}, ErrCaseMessage
	}
	m := CaseMessage{ID: id, Author: "arbiter"}
	var plain bytes.Buffer
	encoder := json.NewEncoder(&plain)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(casePlaintext{caseChatDomain, c, m.Author, id, text}); err != nil {
		return CaseMessage{}, err
	}
	defer clear(plain.Bytes())
	cipher, err := nip44.Encrypt(plain.String(), key)
	if err != nil {
		return CaseMessage{}, err
	}
	if len(cipher) > 8192 {
		return CaseMessage{}, ErrCaseMessage
	}
	m.Cipher = cipher
	m.Signature, err = a.signMessage(ctx, c.MessageBytes(m))
	return m, err
}
