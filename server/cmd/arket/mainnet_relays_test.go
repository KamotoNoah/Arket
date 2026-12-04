package main

import "testing"

func TestMainnetRelayAdmission(t *testing.T) {
	for _, routes := range []string{"", "wss://relay.example", "wss://relay.example,wss://RELAY.example:443/", "ws://127.0.0.1:9101,ws://localhost:9101/", "wss://example.com,", "ws://example.com,wss://example.org"} {
		if validateMainnetRelays(routes, true) == nil {
			t.Errorf("accepted %q", routes)
		}
	}
	if err := validateMainnetRelays("ws://127.0.0.1:9101,ws://127.0.0.1:9102", true); err != nil {
		t.Fatal(err)
	}
}
