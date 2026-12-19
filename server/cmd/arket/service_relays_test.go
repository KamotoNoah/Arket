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
