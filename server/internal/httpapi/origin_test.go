package httpapi

import (
	"arket/server/internal/deployment"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestBrowserOriginFollowsHTTPSProxyHostWithoutCrossOriginAccess(t *testing.T) {
	// Mainnet requires a configured HTTPS origin and a matching Host.
	proxyHost := !deployment.Mainnet
	for _, c := range []struct {
		name, host, origin, site, fixed string
		allowed                         bool
	}{
		{"remote HTTPS", "wallet.example.com", "https://wallet.example.com", "same-origin", "", proxyHost},
		{"custom HTTPS port", "wallet.example.com:8195", "https://wallet.example.com:8195", "same-origin", "", proxyHost},
		{"default TLS port", "Wallet.Example.com:443", "https://wallet.example.com", "same-origin", "", proxyHost},
		{"IPv6 HTTPS", "[2001:db8::1]:8195", "https://[2001:db8::1]:8195", "same-origin", "", proxyHost},
		{"LAN", "192.168.100.25:8195", "http://192.168.100.25:8195", "", "", proxyHost},
		{"other website", "wallet.example.com", "https://other.example.com", "same-origin", "", false},
		{"other port", "wallet.example.com:8195", "https://wallet.example.com:8443", "same-origin", "", false},
		{"opaque origin", "wallet.example.com", "null", "", "", false},
		{"origin path", "wallet.example.com", "https://wallet.example.com/path", "", "", false},
		{"origin credentials", "wallet.example.com", "https://user@wallet.example.com", "", "", false},
		{"cross-site metadata", "wallet.example.com", "", "cross-site", "", false},
		{"sibling site metadata", "wallet.example.com", "", "same-site", "", false},
		{"direct request", "wallet.example.com", "", "", "", proxyHost},
		{"configured rewritten host", "127.0.0.1:8195", "https://wallet.example.com", "same-origin", "https://wallet.example.com", proxyHost},
		{"configured HTTPS", "Wallet.Example.com", "https://wallet.example.com", "same-origin", "https://wallet.example.com", true},
		{"configured HTTPS default port", "Wallet.Example.com:443", "https://wallet.example.com", "same-origin", "https://wallet.example.com", true},
		{"configured HTTP DNS", "wallet.example.com", "http://wallet.example.com", "same-origin", "http://wallet.example.com", false},
		{"configured HTTP loopback", "localhost:8195", "http://localhost:8195", "same-origin", "http://localhost:8195", proxyHost},
		{"configured cross-site", "wallet.example.com", "", "cross-site", "https://wallet.example.com", false},
		{"fixed origin mismatch", "wallet.example.com", "https://other.example.com", "same-origin", "https://wallet.example.com", false},
	} {
		for _, path := range []string{"/api/missing", "/service.json", "/relay"} {
			t.Run(c.name+path, func(t *testing.T) {
				handler := (&API{Origin: c.fixed}).Handler(nil)
				request := httptest.NewRequest("GET", "http://127.0.0.1"+path, nil)
				request.Host = c.host
				request.Header.Set("Origin", c.origin)
				request.Header.Set("Sec-Fetch-Site", c.site)
				// Spoofed proxy headers never change which origin is admitted.
				request.Header.Set("X-Forwarded-Host", "other.example.com")
				request.Header.Set("X-Forwarded-Proto", "https")
				reply := httptest.NewRecorder()
				handler.ServeHTTP(reply, request)
				expected := http.StatusForbidden
				if c.allowed {
					expected = http.StatusNotFound
					if path == "/service.json" {
						expected = http.StatusServiceUnavailable
					}
				}
				if reply.Code != expected {
					t.Fatalf("status %d, want %d", reply.Code, expected)
				}
				if reply.Header().Get("Access-Control-Allow-Origin") != "" {
					t.Fatal("cross-origin permission added")
				}
			})
		}
	}
}

const walletOnion = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion"
const alternateOnion = "aibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibejsqd.onion"

func TestWalletOriginsMatchHostAndOriginTogether(t *testing.T) {
	const site, tor = "https://wallet.example", "http://" + walletOnion
	const fixed = site + "," + tor
	app := (&API{Origin: fixed}).Handler(http.NotFoundHandler())
	for _, tc := range []struct {
		host, origin string
		allow        bool
	}{
		{"wallet.example", site, true},
		{"WALLET.EXAMPLE:443", site, true},
		{walletOnion, tor, true},
		{walletOnion + ":80", tor, true},
		{walletOnion, "", true},
		{walletOnion, tor + ":80", false},
		{walletOnion + ":443", tor, false},
		{walletOnion, "https://" + walletOnion, false},
		{walletOnion, site, false},
		{"wallet.example", tor, false},
		{"wallet.example", fixed, false},
		{walletOnion, tor + ".example", false},
		{walletOnion, tor + "/", false},
		{walletOnion, "http://" + alternateOnion, false},
		{alternateOnion, "http://" + alternateOnion, false},
		{alternateOnion, "", false},
		{"127.0.0.1:8195", site, false},
	} {
		for _, path := range []string{"/api/missing", "/service.json", "/relay", "/recovery-relay"} {
			r := httptest.NewRequest("GET", "http://127.0.0.1"+path, nil)
			r.Host = tc.host
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			r.Header.Set("X-Forwarded-Host", walletOnion)
			reply := httptest.NewRecorder()
			app.ServeHTTP(reply, r)
			want := http.StatusForbidden
			if tc.allow {
				want = http.StatusNotFound
				if path == "/service.json" {
					want = http.StatusServiceUnavailable
				}
			}
			if reply.Code != want || reply.Header().Get("Access-Control-Allow-Origin") != "" {
				t.Errorf("%s Host %q Origin %q: got %d, want %d without CORS", path, tc.host, tc.origin, reply.Code, want)
			}
		}
	}
	request := httptest.NewRequest("GET", tor+"/relay", nil)
	request.Header.Add("Origin", tor)
	request.Header.Add("Origin", site)
	reply := httptest.NewRecorder()
	app.ServeHTTP(reply, request)
	if reply.Code != http.StatusForbidden {
		t.Fatal("conflicting Origin headers accepted")
	}
}

func TestOnlyMatchedOnionGetsWebSocketSources(t *testing.T) {
	const site, tor = "https://wallet.example", "http://" + walletOnion + ":8080"
	const localWS, twinWS = "ws://" + walletOnion + ":8080", "ws://" + alternateOnion
	api := &API{
		Origin:             site + "," + tor,
		ServiceOnionRelays: []string{localWS + "/relay", twinWS + "/relay"},
	}
	app := api.Handler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(200) }))
	for _, origin := range []string{site, tor} {
		for _, path := range []string{"/", "/assets/worker-current.js", "/assets/lnurl-payer.worker-current.js"} {
			r := httptest.NewRequest("GET", origin+path, nil)
			reply := httptest.NewRecorder()
			app.ServeHTTP(reply, r)
			csp := reply.Header().Get("Content-Security-Policy")
			allowed := origin == tor && !strings.Contains(path, "lnurl-payer")
			if reply.Code != 200 || strings.Contains(csp, "ws: ") || strings.Contains(csp, "ws://*") ||
				strings.Contains(csp, localWS) != allowed || strings.Contains(csp, twinWS) != allowed {
				t.Errorf("%s%s status %d, unexpected policy %q", origin, path, reply.Code, csp)
			}
		}
	}
	for _, host := range []string{walletOnion, walletOnion + ":80", alternateOnion, "other.example"} {
		r := httptest.NewRequest("GET", "http://127.0.0.1/", nil)
		r.Host = host
		reply := httptest.NewRecorder()
		app.ServeHTTP(reply, r)
		if reply.Code != http.StatusForbidden {
			t.Errorf("unconfigured site %q served the wallet", host)
		}
	}
}
