package main

import (
	"arket/server/internal/deployment"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const torWallet = "http://aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion"

func TestDisputeAcceptanceIsExplicitlyIsolated(t *testing.T) {
	for _, c := range []struct {
		addr, origin, key, relays string
		fixture, valid            bool
	}{
		{"127.0.0.1:8295", "http://127.0.0.1:8295", "isolated.key", "ws://127.0.0.1:8296,ws://127.0.0.1:8297", false, true},
		{"[::1]:8295", "http://[::1]:8295", "isolated.key", "ws://[::1]:8296,ws://[::1]:8297", false, true},
		{"0.0.0.0:8295", "http://127.0.0.1:8295", "isolated.key", "ws://127.0.0.1:8296", false, false},
		{"127.0.0.1:8195", "http://127.0.0.1:8195", "isolated.key", "ws://127.0.0.1:8296", false, false},
		{"127.0.0.1:08195", "http://127.0.0.1:08195", "isolated.key", "ws://127.0.0.1:8296", false, false},
		{"127.0.0.1:8295", "https://example.org", "isolated.key", "ws://127.0.0.1:8296", false, false},
		{"127.0.0.1:8295", "", "isolated.key", "ws://127.0.0.1:8296", false, false},
		{"127.0.0.1:8295", "http://127.0.0.1:8295", "", "ws://127.0.0.1:8296", false, false},
		{"127.0.0.1:8295", "http://127.0.0.1:8295", "isolated.key", "wss://public.example", false, false},
		{"127.0.0.1:8295", "http://127.0.0.1:8295", "isolated.key", "", false, false},
		{"127.0.0.1:8295", "http://127.0.0.1:8295", "isolated.key", "ws://127.0.0.1:8296", true, false},
	} {
		if err := validateIsolatedAcceptance(c.addr, c.origin, c.key, c.relays, c.fixture); (err == nil) != c.valid {
			t.Fatalf("acceptance %q / %q: %v", c.addr, c.origin, err)
		}
	}
}

func TestListenerAndBrowserOriginRemainSeparate(t *testing.T) {
	web := t.TempDir()
	for _, name := range []string{"index.html", "exit-verify.wasm", "wasm_exec.js"} {
		if err := os.WriteFile(filepath.Join(web, name), []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range []struct {
		addr, origin string
		valid        bool
	}{
		{"127.0.0.1:8086", "http://127.0.0.1:8086", true},
		{"[::1]:8086", "http://[::1]:8086", true},
		{"127.0.0.1:8086", "http://localhost:5186", true},
		{"0.0.0.0:8195", "http://127.0.0.1:8195", false},
		{"0.0.0.0:8195", "http://0.0.0.0:8195", false},
		{"127.0.0.1:0", "http://127.0.0.1:8086", false},
		{"127.0.0.1:8086", "https://example.com", true},
		{"127.0.0.1:8086", "https://example.com:8443", true},
		{"127.0.0.1:8086", "https://example.com," + torWallet, true},
		{"127.0.0.1:8086", "https://example.com:8443," + torWallet + ":8080", true},
		{"127.0.0.1:8086", torWallet, true},
		{"127.0.0.1:8086", "http://example.com", false},
		{"127.0.0.1:8086", "http://localhost," + torWallet, false},
		{"127.0.0.1:8086", "https://*.example.com", false},
		{"127.0.0.1:8086", "https://example.com,", false},
		{"127.0.0.1:8086", "https://example.com,https://other.example", false},
		{"127.0.0.1:8086", "https://example.com,http://other.example", false},
		{"127.0.0.1:8086", "https://example.com," + torWallet + "," + torWallet, false},
		{"127.0.0.1:8086", "https://example.com," + torWallet + ":80", false},
		{"127.0.0.1:8086", "https://example.com," + torWallet + "/", false},
		{"127.0.0.1:8086", "https://example.com," + torWallet + ".example", false},
		{"127.0.0.1:8086", strings.Replace(torWallet, "aea37ead", "aea37fad", 1), false},
		{"127.0.0.1:8086", strings.Replace(torWallet, "http:", "https:", 1), false},
		{"127.0.0.1:8086", "https://Example.com", false},
		{"127.0.0.1:8086", "https://bücher.example", false},
		{"127.0.0.1:8086", "https://xn--bcher-kva.example", true},
		{"127.0.0.1:8086", "https://example.com:443:8443", false},
		{"127.0.0.1:8086", "https://example.com:443", false},
		{"127.0.0.1:8086", "http://localhost:80", false},
		{"127.0.0.1:8086", "https://example.com:08080", false},
		{"127.0.0.1:8086", "https://[0:0:0:0:0:0:0:1]", false},
		{"127.0.0.1:8086", "http://[::1]", true},
		{"127.0.0.1:08086", "", false},
		{"127.0.0.1:+8086", "", false},
		{"0.0.0.0:8195", "", false},
		{"0.0.0.0:8195", "https://wallet.example.com:8443", false},
		{"127.0.0.1:8086", "file:///wallet", false},
		{"127.0.0.1:8086", "http://user@localhost", false},
		{"127.0.0.1:8086", "http://localhost/path", false},
		{"127.0.0.1:8086", "http://localhost?origin=test", false},
		{"127.0.0.1:8086", "http://localhost#fragment", false},
		{"127.0.0.1:8086", "http://localhost:65536", false},
		{"127.0.0.1:8086", "http://localhost:", false},
		{"127.0.0.1:8086", "http://localhost?", false},
	} {
		if err := validateLocal(c.addr, c.origin, web); (err == nil) != c.valid {
			t.Fatalf("configuration %q / %q: %v", c.addr, c.origin, err)
		}
	}
	if err := os.Remove(filepath.Join(web, "exit-verify.wasm")); err != nil {
		t.Fatal(err)
	}
	if err := validateLocal("127.0.0.1:8086", "http://localhost:5186", web); err == nil {
		t.Fatal("missing recovery verifier was accepted")
	}
}

func TestHTTPDefaults(t *testing.T) {
	wallet, admin := defaultAddresses()
	wantWallet, wantAdmin := "127.0.0.1:8195", "127.0.0.1:8193"
	if deployment.Mainnet {
		wantWallet, wantAdmin = "127.0.0.1:8194", "127.0.0.1:8192"
	}
	if wallet != wantWallet || admin != wantAdmin || labAddress != "127.0.0.1:8197" {
		t.Fatal("wrong listener defaults", wallet, admin, labAddress)
	}
	for _, c := range []struct{ addr, origin, want string }{
		{admin, "", "http://" + admin},
		{admin, "https://dashboard.example", "https://dashboard.example"},
		{admin, "http://dashboard.example", ""},
		{admin, "https://dashboard.example/path", ""},
		{admin, "https://wallet.example", ""},
		{admin, "https://wallet.example:443", ""},
		{admin, "https://DASHBOARD.example", ""},
		{admin, "https://dashboard.example:8443", "https://dashboard.example:8443"},
		{"127.0.0.1:80", "", "http://127.0.0.1"},
		{"[::1]:80", "", "http://[::1]"},
		{"0.0.0.0:8192", "", ""},
		{"192.168.0.1:8192", "", ""},
		{wallet, "https://dashboard.example", ""},
	} {
		got, err := dashboardOrigin(c.addr, c.origin, wallet, "https://wallet.example")
		if (err == nil) != (c.want != "") || got != c.want {
			t.Fatalf("dashboard %q %q got %q %v", c.addr, c.origin, got, err)
		}
	}
	if _, err := dashboardOrigin(admin, "https://wallet.example", wallet, "https://wallet.example,"+torWallet); err == nil {
		t.Fatal("dashboard accepted a wallet origin from the configured set")
	}
}

func TestPackageRequiresFixedHTTPSExceptForMutinynetProxy(t *testing.T) {
	pin := packageIdentity{Network: deployment.Network, Coordinator: deployment.Coordinator, Service: strings.Repeat("34", 32)}
	if pin.valid() {
		t.Fatal("ordinary package accepted without a pinned origin")
	}
	pin.ProxyPreview = true
	if pin.valid() == deployment.Mainnet {
		t.Fatal("proxy previews must use Mutinynet")
	}
	pin.Origin = "https://wallet.example"
	if pin.valid() {
		t.Fatal("ambiguous proxy and fixed origins")
	}
	pin.ProxyPreview = false
	if !pin.valid() {
		t.Fatal("fixed web package rejected")
	}
	pin.OnionOrigin = torWallet
	if !pin.valid() || pin.origins() != pin.Origin+","+torWallet {
		t.Fatal("dual origin web package rejected")
	}
	for _, bad := range []string{"http://other.example", "http://localhost", "https://wallet.example", "http://invalid.onion", torWallet + "/", torWallet + "," + torWallet} {
		pin.OnionOrigin = bad
		if pin.valid() {
			t.Errorf("invalid secondary origin accepted %q", bad)
		}
	}
	pin.OnionOrigin = torWallet
	pin.Origin = ""
	if pin.valid() {
		t.Fatal("package requires a primary HTTPS origin")
	}
	pin.ProxyPreview = true
	if pin.valid() {
		t.Fatal("proxy preview accepted fixed onion origin")
	}
	pin.ProxyPreview = false
	pin.Origin = "https://wallet.example"
	pin.Coordinator = "other"
	if pin.valid() {
		t.Fatal("foreign coordinator accepted")
	}
}
