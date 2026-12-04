package market

import (
	"arket/server/internal/keyfile"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"os"
	"strings"

	"arket/server/internal/wire"
	"github.com/cloudflare/circl/blindsign/blindrsa"
)

// Standing is the rolling reputation pass. A pass is one RSABSSA blind
// signature (RFC 9474, SHA384-PSS-Randomized) over a fresh random serial,
// issued by the key at index count-1. The count is proven by WHICH key
// signed, never by trusted blinded content; a serial is redeemed once at
// joining a trade and each terminal trade yields exactly one replacement.
const (
	StandingKeyCount = 10
	standingBits     = 2048
)

// Tier names a coarse standing band. Tiers are display signals only: they
// never reduce collateral or alter dispute exposure.
func StandingTier(count int) string {
	switch {
	case count >= StandingKeyCount:
		return "Veteran"
	case count >= 3:
		return "Established"
	default:
		return "New"
	}
}

type StandingAuthority struct {
	keys     []*rsa.PrivateKey
	signers  []blindrsa.Signer
	verifier func(count int, serial, signature []byte) error
}

// LoadStandingAuthority reads the per-count issuer keys from a private
// (0600) PEM file, generating the full set once on first start. The message
// under a pass signature is exactly the pass serial; both sides apply the
// RFC's own domain separation.
func LoadStandingAuthority(path string) (*StandingAuthority, error) {
	return loadStandingAuthority(path, true)
}

func LoadExistingStandingAuthority(path string) (*StandingAuthority, error) {
	return loadStandingAuthority(path, false)
}

func loadStandingAuthority(path string, create bool) (*StandingAuthority, error) {
	if path == "" {
		return nil, errors.New("standing keys need a path")
	}
	var blocks []*pem.Block
	if raw, err := os.ReadFile(path); err == nil {
		info, statErr := os.Stat(path)
		if statErr != nil || info.Mode().Perm()&0077 != 0 {
			return nil, errors.New("standing key file must be private")
		}
		for rest := raw; len(rest) > 0; {
			var block *pem.Block
			block, rest = pem.Decode(rest)
			if block == nil {
				break
			}
			blocks = append(blocks, block)
		}
		if len(blocks) != StandingKeyCount {
			return nil, errors.New("standing key file must hold one key per count")
		}
	} else if !create || !os.IsNotExist(err) {
		return nil, err
	} else {
		// First start: mint the issuer set once, beside the arbiter key.
		keys := make([]*rsa.PrivateKey, StandingKeyCount)
		for i := range keys {
			key, err := rsa.GenerateKey(rand.Reader, standingBits)
			if err != nil {
				return nil, err
			}
			keys[i] = key
		}
		var encoded []byte
		for _, key := range keys {
			encoded = append(encoded, pem.EncodeToMemory(&pem.Block{
				Type:  "RSA PRIVATE KEY",
				Bytes: x509.MarshalPKCS1PrivateKey(key),
			})...)
		}
		defer clear(encoded)
		if err := keyfile.Create(path, encoded); err != nil {
			return nil, err
		}
		return standingFromKeys(keys)
	}
	keys := make([]*rsa.PrivateKey, len(blocks))
	for i, block := range blocks {
		key, err := x509.ParsePKCS1PrivateKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		keys[i] = key
	}
	return standingFromKeys(keys)
}

// SingleStandingAuthority serves fixture coordinators: one key stands in for
// every count so ephemeral test servers pay one keygen, not ten. The
// production file format stays one key per count.
func SingleStandingAuthority() (*StandingAuthority, error) {
	key, err := rsa.GenerateKey(rand.Reader, standingBits)
	if err != nil {
		return nil, err
	}
	keys := make([]*rsa.PrivateKey, StandingKeyCount)
	for i := range keys {
		keys[i] = key
	}
	return standingFromKeys(keys)
}

func standingFromKeys(keys []*rsa.PrivateKey) (*StandingAuthority, error) {
	if len(keys) != StandingKeyCount {
		return nil, errors.New("standing keys must cover every count")
	}
	for _, key := range keys {
		if err := key.Validate(); err != nil {
			return nil, err
		}
	}
	signers := make([]blindrsa.Signer, StandingKeyCount)
	for i, key := range keys {
		signers[i] = blindrsa.NewSigner(key)
	}
	return &StandingAuthority{
		keys:    keys,
		signers: signers,
		verifier: func(count int, serial, signature []byte) error {
			if count < 1 || count > StandingKeyCount {
				return errors.New("standing count is outside the issuer range")
			}
			verifier, err := blindrsa.NewVerifier(blindrsa.SHA384PSSRandomized, &keys[count-1].PublicKey)
			if err != nil {
				return err
			}
			return verifier.Verify(serial, signature)
		},
	}, nil
}

// VerifyPass checks a presented pass under its count's issuer key. The
// message is the client's full prepared message: its own random prefix
// followed by the serial, presented together at redemption time.
func (a *StandingAuthority) VerifyPass(count int, messageHex, signatureHex string) error {
	message, err := hex.DecodeString(messageHex)
	if err != nil || len(message) == 0 || len(message) > 128 {
		return errors.New("standing message differs")
	}
	signature, err := hex.DecodeString(signatureHex)
	if err != nil || len(signature) == 0 || len(signature) > 1024 {
		return errors.New("standing signature differs")
	}
	return a.verifier(count, message, signature)
}

// BlindSign returns the blind signature for a replacement pass at count.
// The issuer never sees the serial inside the blinded request.
func (a *StandingAuthority) BlindSign(count int, blinded []byte) ([]byte, error) {
	if count < 1 || count > StandingKeyCount {
		return nil, errors.New("standing count is outside the issuer range")
	}
	return a.signers[count-1].BlindSign(blinded)
}

// PublicJWKs exports the issuer set for clients: index count-1 proves that
// count. Keys are identical for every user; a personalized key set would be
// a tracking tag and clients reject it.
func (a *StandingAuthority) PublicJWKs() []map[string]any {
	out := make([]map[string]any, StandingKeyCount)
	for i, key := range a.keys {
		out[i] = map[string]any{
			"kty": "RSA",
			"use": "sig",
			"alg": "PS384",
			"n":   base64url(key.N),
			"e":   base64url(big.NewInt(int64(key.E))),
		}
	}
	return out
}

func base64url(value *big.Int) string {
	return base64.RawURLEncoding.EncodeToString(value.Bytes())
}

// StandingPresentation is the mandatory admission declaration every
// marketplace participant signs into a publish or match command. Either the
// participant presents their rolling pass — whose serial is spent
// permanently by the redemption, even if the trade later dies — or a first
// participant declares the explicit New state under the same protocol. There
// is no third possibility: a missing declaration is refused admission.
type StandingPresentation struct {
	New       bool                    `json:"new,omitempty"`
	Count     int                     `json:"count,omitempty"`
	Serial    string                  `json:"serial,omitempty"`
	Signature string                  `json:"signature,omitempty"`
	Window    *StandingWindowEnvelope `json:"window,omitempty"`
}

func (p *StandingPresentation) Valid() bool {
	return p != nil && p.Count >= 1 && p.Count <= StandingKeyCount &&
		len(p.Serial) >= 2 && len(p.Serial) <= 256 &&
		strings.Trim(p.Serial, "0123456789abcdef") == "" &&
		strings.Trim(p.Signature, "0123456789abcdef") == "" && len(p.Signature) > 0 && len(p.Signature) <= 2048
}

// DeclaresNew is the explicit first-participation state: it carries no pass
// fields and is admitted under the same rules as a pass presentation.
func (p *StandingPresentation) DeclaresNew() bool {
	return p != nil && p.New && p.Count == 0 && p.Serial == "" && p.Signature == ""
}

// PresentsPass is the only declaration that spends a serial.
func (p *StandingPresentation) PresentsPass() bool {
	return p != nil && !p.New && p.Valid()
}

// ReadStanding extracts the admission declaration from a signed command
// payload. The persona signature over the whole payload binds the
// declaration to this exact join.
func ReadStanding(payload string) *StandingPresentation {
	var p struct {
		Standing *StandingPresentation `json:"standing"`
	}
	if json.Unmarshal([]byte(payload), &p) != nil {
		return nil
	}
	return p.Standing
}

// StandingDisputeLoss reports whether a dispute ruling ended this persona's
// standing history: the ruling allocated them none of the pool while the
// other trader took a share. A split or arbiter-heavy outcome preserves it.
func StandingDisputeLoss(t wire.Trade, d TradeDetails, actor string) bool {
	if d.Allocation == nil || t.State != "resolved" {
		return false
	}
	role := Role(t, actor)
	if role == "" {
		return false
	}
	shares, err := AllocateContributions(d.Locks, *d.Allocation)
	if err != nil {
		return false
	}
	var own, peer int64
	if role == "buyer" {
		own, peer = shares[0], shares[1]
	} else {
		own, peer = shares[1], shares[0]
	}
	return own == 0 && peer > 0
}
