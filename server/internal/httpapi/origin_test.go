package httpapi

import (
	"arket/server/internal/deployment"
	"net/http"
	"net/http/httptest"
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
		{"configured HTTP", "wallet.example.com", "http://wallet.example.com", "same-origin", "http://wallet.example.com", !deployment.Mainnet},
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
