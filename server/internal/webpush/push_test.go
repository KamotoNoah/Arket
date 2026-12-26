package webpush

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"math/big"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestWebPushEndpoints(t *testing.T) {
	for _, endpoint := range []string{
		"https://fcm.googleapis.com/fcm/send/test:device",
		"https://fcm.googleapis.com/wp/client",
		"https://updates.push.services.mozilla.com/wpush/v2/test",
		"https://updates.push.services.mozilla.com/push/v1/test",
		"https://web.push.apple.com/opaque-id",
		"https://wns2-test.notify.windows.com/w/?token=device%2B7",
	} {
		if !ValidEndpoint(endpoint) {
			t.Errorf("refused provider %s", endpoint)
		}
	}
	for _, endpoint := range []string{
		"http://web.push.apple.com/a", "https://web.push.apple.com", "https://web.push.apple.com:123/a",
		"https://web.push.apple.com/one/two", "https://web.push.apple.com/t#fragment", "https://web.push.apple.com/%2Ftwo",
		"https://web.push.apple.com.evil.test/key", "https://web.push.apple.com@127.0.0.1/a", "https://user@web.push.apple.com/a",
		"https://updates.push.services.mozilla.com.wrong/wpush/v2/key", "https://updates.push.services.mozilla.com/wpush/v2/..",
		"https://wns.foo.notify.windows.com/w/?token=key", "https://wns.notnotify.windows.com/w/?token=key",
		"https://fcm.googleapis.com/fcm/send/", "https://fcm.googleapis.com/fcm/send/key?target=host", "https://fcm.googleapis.com/other/key",
		"https://web.push.apple.com/" + strings.Repeat("z", 2048), "https://127.0.0.1/key", "https://[::1]/key", "https://169.254.169.254/a",
	} {
		if ValidEndpoint(endpoint) {
			t.Errorf("accepted untrusted endpoint %s", endpoint)
		}
	}
	for _, peer := range []string{"127.0.0.1:443", "[::ffff:127.0.0.1]:443", "10.0.0.1:443", "100.64.0.1:443", "169.254.169.254:443", "[::1]:443", "[fd00::1]:443", "[fe80::1]:443", "8.8.8.8:80", "bad"} {
		if publicPeer(peer) {
			t.Errorf("accepted %s", peer)
		}
	}
	if !publicPeer("8.8.8.8:443") || !publicPeer("[2001:4860:4860::8888]:443") {
		t.Fatal("refused public peer")
	}
}

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestWebPushAuthenticatedEmptyPost(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	data, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	raw := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: data})
	const contact = "mailto:push@example.org"
	sender, err := New(raw, contact)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := New(raw, "wrong"); err == nil {
		t.Fatal("invalid contact")
	}
	const endpoint = "https://web.push.apple.com/secret-capability"
	expected, err := sender.authorization("https://web.push.apple.com")
	if err != nil {
		t.Fatal(err)
	}
	var sent int
	sender.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		sent++
		if r.URL.String() != endpoint || r.Method != "POST" || r.ContentLength != 0 || r.Body != nil && r.Body != http.NoBody || r.Header.Get("TTL") != "300" || r.Header.Get("Topic") != "updates" {
			t.Fatal("unexpected request body or metadata")
		}
		decode := func(raw string) []byte {
			b, err := base64.RawURLEncoding.DecodeString(raw)
			if err != nil {
				t.Fatal(err)
			}
			return b
		}
		if r.Header.Get("Authorization") != expected {
			t.Fatal("did not reuse JWT for the same provider")
		}
		token, public, ok := strings.Cut(strings.TrimPrefix(r.Header.Get("Authorization"), "vapid t="), ", k=")
		parts := strings.Split(token, ".")
		if !ok || len(parts) != 3 || public != sender.PublicKey || string(decode(parts[0])) != `{"typ":"JWT","alg":"ES256"}` {
			t.Fatal("bad VAPID header")
		}
		pub, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), decode(public))
		if err != nil || !key.PublicKey.Equal(pub) {
			t.Fatal("wrong application key")
		}
		var claims map[string]any
		if json.Unmarshal(decode(parts[1]), &claims) != nil || len(claims) != 3 || claims["aud"] != "https://web.push.apple.com" || claims["sub"] != contact {
			t.Fatal("wrong VAPID claims")
		}
		if exp := int64(claims["exp"].(float64)); exp <= time.Now().Unix() || exp > time.Now().Add(2*time.Hour).Unix() {
			t.Fatal("bad expiry")
		}
		sig := decode(parts[2])
		h := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
		if len(sig) != 64 || !ecdsa.Verify(pub, h[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
			t.Fatal("invalid signature")
		}
		return &http.Response{StatusCode: 307, Header: http.Header{"Location": {"https://internal.invalid/"}}, Body: http.NoBody}, nil
	})
	if sender.Send(t.Context(), "https://127.0.0.1/") != http.StatusGone || sent != 0 {
		t.Fatal("delivery did not revalidate endpoints")
	}
	if sender.Send(t.Context(), endpoint) != http.StatusTemporaryRedirect || sent != 1 {
		t.Fatal("redirect followed")
	}
}
