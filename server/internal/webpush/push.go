// Package webpush sends a payload-free browser wake-up. No account identifier,
// wallet data, trade reference or encrypted application content crosses this API.
package webpush

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"net"
	"net/http"
	"net/mail"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"syscall"
	"time"
)

type Sender struct {
	PublicKey string
	key       *ecdsa.PrivateKey
	contact   string
	client    *http.Client
	mu        sync.Mutex
	tokens    map[string]credential
}

type credential struct {
	header  string
	refresh time.Time
}

func New(raw []byte, contact string) (*Sender, error) {
	address, ok := strings.CutPrefix(contact, "mailto:")
	parsed, err := mail.ParseAddress(address)
	if !ok || len(contact) > 254 || err != nil || parsed.Address != address || strings.ContainsAny(address, "?#%") {
		return nil, errors.New("Web Push contact must be a mailto address")
	}
	invalid := errors.New("Web Push requires a PKCS#8 P-256 private key")
	block, rest := pem.Decode(raw)
	if block == nil || block.Type != "PRIVATE KEY" || len(bytes.TrimSpace(rest)) != 0 {
		return nil, invalid
	}
	defer clear(block.Bytes)
	value, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, ok := value.(*ecdsa.PrivateKey)
	if err != nil || !ok || key.Curve != elliptic.P256() {
		return nil, invalid
	}
	public, err := key.PublicKey.Bytes()
	if err != nil {
		return nil, invalid
	}
	// Validate the actual resolved peer before connect. Never use a proxy or
	// follow a provider redirect with a capability URL or VAPID credential.
	dialer := net.Dialer{Timeout: 5 * time.Second, ControlContext: func(_ context.Context, _, address string, _ syscall.RawConn) error {
		if !publicPeer(address) {
			return errors.New("Web Push requires a public network destination")
		}
		return nil
	}}
	return &Sender{
		key: key, PublicKey: base64.RawURLEncoding.EncodeToString(public), contact: contact, tokens: make(map[string]credential),
		client: &http.Client{
			Timeout:       8 * time.Second,
			Transport:     &http.Transport{DialContext: dialer.DialContext, ForceAttemptHTTP2: true, IdleConnTimeout: 30 * time.Second, MaxResponseHeaderBytes: 16 << 10},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}, nil
}

var carrierGradeNAT = netip.MustParsePrefix("100.64.0.0/10")

func publicPeer(address string) bool {
	peer, err := netip.ParseAddrPort(address)
	ip := peer.Addr().Unmap()
	return err == nil && peer.Port() == 443 && ip.IsGlobalUnicast() && !ip.IsPrivate() && !carrierGradeNAT.Contains(ip)
}

// Endpoint URLs are untrusted capabilities even when signed by a wallet.
// Restrict hosts, ports and paths before registration and again at delivery.
func ValidEndpoint(raw string) bool {
	if len(raw) > 2048 || strings.ContainsAny(raw, "#\\ \t\r\n") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Host != u.Hostname() || u.ForceQuery || u.String() != raw || u.RawPath != "" || strings.Contains(u.Path, "..") {
		return false
	}
	if zone, ok := strings.CutSuffix(u.Host, ".notify.windows.com"); ok {
		return strings.HasPrefix(zone, "wns") && !strings.Contains(zone, ".") && u.Path == "/w/" &&
			strings.HasPrefix(u.RawQuery, "token=") && !strings.Contains(u.RawQuery, "&") && u.Query().Get("token") != ""
	}
	if u.RawQuery != "" {
		return false
	}
	token := func(prefix string) bool {
		s, ok := strings.CutPrefix(u.Path, prefix)
		return ok && s != "" && !strings.ContainsAny(s, "/\\")
	}
	switch u.Host {
	case "fcm.googleapis.com":
		return token("/fcm/send/") || token("/wp/")
	case "updates.push.services.mozilla.com":
		return token("/wpush/v2/") || token("/push/v1/")
	case "web.push.apple.com":
		return token("/")
	}
	return false
}

// RFC 8292. ES256 uses fixed-width R || S, and the audience is the provider
// origin only. No endpoint token belongs in the signed claims.
func (s *Sender) authorization(origin string) (string, error) {
	// Safari requires reusing the JWT for at least an hour. Cache by origin,
	// never by endpoint, and bound the number of regional Windows hosts.
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if v := s.tokens[origin]; now.Before(v.refresh) {
		return v.header, nil
	}
	encode := base64.RawURLEncoding.EncodeToString
	claims, _ := json.Marshal(map[string]any{"aud": origin, "sub": s.contact, "exp": now.Add(2 * time.Hour).Unix()})
	token := encode([]byte(`{"typ":"JWT","alg":"ES256"}`)) + "." + encode(claims)
	digest := sha256.Sum256([]byte(token))
	r, t, err := ecdsa.Sign(rand.Reader, s.key, digest[:])
	if err != nil {
		return "", err
	}
	var sig [64]byte
	r.FillBytes(sig[:32])
	t.FillBytes(sig[32:])
	header := "vapid t=" + token + "." + encode(sig[:]) + ", k=" + s.PublicKey
	if len(s.tokens) < 32 || !strings.HasSuffix(origin, ".notify.windows.com") {
		s.tokens[origin] = credential{header: header, refresh: now.Add(time.Hour)}
	}
	return header, nil
}

// Return status only. Transport errors and provider responses can contain the
// endpoint itself. A zero status indicates a transient transport failure.
func (s *Sender) Send(ctx context.Context, endpoint string) int {
	if !ValidEndpoint(endpoint) {
		return http.StatusGone
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return http.StatusGone
	}
	auth, err := s.authorization("https://" + req.URL.Host)
	if err != nil {
		return 0
	}
	req.Header.Set("Authorization", auth)
	req.Header.Set("TTL", "300")
	req.Header.Set("Topic", "updates")
	resp, err := s.client.Do(req)
	if err != nil {
		return 0
	}
	resp.Body.Close()
	return resp.StatusCode
}
