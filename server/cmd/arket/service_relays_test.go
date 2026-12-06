package main

import "testing"

func TestServiceRelayAdmission(t *testing.T) {
	for _, routes := range []string{"", "wss://1.example,wss://2.example,wss://3.example,wss://4.example", "wss://relay.example,wss://RELAY.example:443/", "ws://127.0.0.1:9101,ws://localhost:9101/", "wss://example.com,", "ws://example.com,wss://example.org"} {
		if validateServiceRelays(routes) == nil {
			t.Errorf("accepted %q", routes)
		}
	}
	for _, routes := range []string{"wss://relay.example", "ws://127.0.0.1:9101,ws://127.0.0.1:9102"} {
		if err := validateServiceRelays(routes); err != nil {
			t.Fatal(err)
		}
	}
}
