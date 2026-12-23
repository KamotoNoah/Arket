package main

import (
	"net/http"
	"slices"
	"strings"
	"testing"
)

func TestServiceRelayAdmission(t *testing.T) {
	for _, routes := range []string{"", "wss://relay.example:", "wss://relay.example/#", "wss://relay.example/a b",
		"wss://relay.example/a//b,wss://relay.example/a/b", "wss://1.example,wss://2.example,wss://3.example,wss://4.example",
		"wss://relay.example,wss://RELAY.example:443/", "ws://127.0.0.1:9101,ws://localhost:9101/", "wss://example.com,", "ws://example.com,wss://example.org"} {
		if validateServiceRelays(strings.Split(routes, ","), "") == nil {
			t.Errorf("accepted %q", routes)
		}
	}
	for _, routes := range []string{"wss://relay.example", "ws://127.0.0.1:9101,ws://127.0.0.1:9102"} {
		if err := validateServiceRelays(strings.Split(routes, ","), ""); err != nil {
			t.Fatal(err)
		}
	}
}

func TestBrowserRelayRoutes(t *testing.T) {
	const app = "https://wallet.example"
	const first = "http://127.0.0.1:8196"
	const second = "http://127.0.0.1:8190"
	const direct = "wss://relay.example"
	const local = "ws://127.0.0.1:8196"
	const two = local + ",ws://127.0.0.1:8190"
	for _, tc := range []struct {
		routes, origin, primary, backup string
		want                            []string
	}{
		{local, "", "", "", []string{local}},
		{direct, app, "", "", []string{direct}},
		{local, app, first, "", []string{"/relay"}},
		{local, "https://localhost:8443", first, "", []string{"/relay"}},
		{"wss://127.0.0.1:8196", app, "", "", nil},
		{"wss://wallet.localhost", app, "", "", nil},
		{local + "," + direct, app, first, "", []string{"/relay", direct}},
		{two, app, first, second, []string{"/relay", "wss://wallet.example/recovery-relay"}},
		{"", app, first, "", nil},
		{local, app, "", "", nil},
		{direct, app, first, "", nil},
		{two, app, first, "", nil},
		{two, "", first, second, nil},
		{two, app, "", second, nil},
		{two, app, first, first, nil},
		{local, app, first, second, nil},
		{local + ",wss://wallet.example/relay", app, first, "", nil},
	} {
		_, got, err := browserRelays(http.NotFoundHandler(), tc.routes, tc.origin, tc.primary, tc.backup)
		if (err != nil) != (tc.want == nil) || !slices.Equal(got, tc.want) {
			t.Errorf("routes %q origin %q proxies %q %q: got %v (%v), want %v", tc.routes, tc.origin, tc.primary, tc.backup, got, err, tc.want)
		}
	}
}

func TestBrowserOnionRelays(t *testing.T) {
	const host = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion"
	const base = "ws://" + host
	const first = base + "/relay"
	const second = base + "/recovery-relay"
	const third = base + ":8180/third"
	routes := []string{"/relay", "wss://second.example", "wss://third.example"}
	for _, raw := range []string{first, first + "," + second, first + "," + second + "," + third} {
		want := strings.Split(raw, ",")
		for n := len(want); n <= len(routes); n++ {
			got, err := browserOnionRelays(raw, routes[:n], true)
			if err != nil || !slices.Equal(got, want) {
				t.Errorf("%d twins for %d stores: got %v, %v", len(want), n, got, err)
			}
		}
	}
	if _, err := browserOnionRelays("", routes, true); err == nil {
		t.Error("dual origins without an onion relay")
	}
	if got, err := browserOnionRelays("", routes, false); err != nil || got != nil {
		t.Errorf("single origin without onion relays: got %v, %v", got, err)
	}
	if _, err := browserOnionRelays(first+","+second, routes[:1], true); err == nil {
		t.Error("accepted more onion twins than stores")
	}
	for _, raw := range []string{
		"ws://example.org", "wss://" + host, "ws://127.0.0.1", "ws://legacy.onion", "ws://" + strings.Repeat("a", 56) + ".onion",
		"ws://[" + host + "]", "ws://user@" + host, "ws://sub." + host, base + ".", base + ":80", base + ":0", base + ":65536",
		first + "?", first + "#", base + "/%2e%2e/relay", first + strings.Repeat("x", 512),
		first + ",", first + "," + first + "/", first + "," + base + "//relay", first + "," + second + "," + third + "," + base,
	} {
		if _, err := browserOnionRelays(raw, routes, false); err == nil {
			t.Errorf("accepted invalid onion routes %q", raw)
		}
	}
	for _, unpaired := range [][]string{nil, {"ws://127.0.0.1"}, {"wss://" + host}, {"/relay", "wss://" + host}} {
		if _, err := browserOnionRelays(first, unpaired, false); err == nil {
			t.Errorf("accepted twin without a matching direct route %v", unpaired)
		}
	}
}
