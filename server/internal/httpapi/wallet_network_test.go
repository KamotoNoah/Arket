package httpapi

import (
	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
)

func TestLiveDisputeAcceptanceKeepsPinnedProvidersAndLocalRecovery(t *testing.T) {
	api := &API{BitcoinDisputesAcceptance: true, Service: &ServiceChannel{Connection: wire.ServiceConnection{Relays: []string{"ws://127.0.0.1:8296", "ws://127.0.0.1:8297"}}}}
	config := api.walletNetworkCall()
	if config.Fixture || config.BitcoinDisputesAcceptance == nil || !*config.BitcoinDisputesAcceptance || config.ArkURL != deployment.ArkURL || config.BitcoinURL != deployment.BitcoinURL ||
		config.RecoveryRelays == nil || !reflect.DeepEqual(*config.RecoveryRelays, api.Service.Connection.Relays) {
		t.Fatal("live acceptance changed providers or selected public recovery")
	}
	api.BitcoinDisputesAcceptance = false
	if api.walletNetworkCall().BitcoinDisputesAcceptance != nil {
		t.Fatal("ordinary service enabled Bitcoin dispute execution")
	}
}

func TestSDKLightningIsIndependentOfMarketTransport(t *testing.T) {
	api := &API{Offchain: &executionTransport{}}
	config := api.walletNetworkCall()
	if !config.LightningEnabled {
		t.Fatal("SDK Lightning must not depend on the marketplace transport")
	}
}

func TestRecoveryDefaultsShareCoordinatorRoutesAndKeepFixturesIsolated(t *testing.T) {
	routes := []string{"ws://127.0.0.1:8196", "wss://relay.primal.net", "wss://relay.ditto.pub"}
	browser := []string{"/relay", routes[1], routes[2]}
	api := &API{Service: &ServiceChannel{Connection: wire.ServiceConnection{Relays: routes}}}
	if got := api.walletNetworkCall().RecoveryRelays; got == nil || !reflect.DeepEqual(*got, routes) {
		t.Fatal("recovery omitted configured routes")
	}
	api.ServiceBrowserRelays = browser
	if got := api.walletNetworkCall().RecoveryRelays; got == nil || !reflect.DeepEqual(*got, browser) {
		t.Fatal("recovery omitted the same-origin relay proxy")
	}
	api.Fixture = true
	if api.walletNetworkCall().RecoveryRelays != nil {
		t.Fatal("fixture selected a public replica")
	}
	api.Fixture = false
	api.ServiceBrowserRelays = nil
	api.Service.Connection.Relays = routes[:1]
	if api.walletNetworkCall().RecoveryRelays != nil {
		t.Fatal("one route is insufficient for redundant recovery defaults")
	}
}

func TestOnionTwinsShareServiceIdentityAndNeverAddRecoveryStores(t *testing.T) {
	const origin = "https://market.example"
	const tor = "http://" + walletOnion
	const first = "ws://" + walletOnion + "/relay"
	const second = "ws://" + alternateOnion + "/relay"
	const local = "ws://127.0.0.1:9010"
	const east = "wss://east.example"
	const west = "wss://west.example"
	for _, tc := range []struct{ sockets, public, twins []string }{
		{[]string{local}, []string{"/relay"}, []string{first}},
		{[]string{local, "ws://127.0.0.1:9011"}, []string{"/relay", "wss://market.example/recovery-relay"}, []string{first, second}},
		{[]string{local, east, west}, []string{"/relay", east, west}, []string{first}},
	} {
		upstream := wire.ServiceConnection{Network: deployment.Network, Coordinator: deployment.Coordinator, Service: strings.Repeat("ab", 32), Relays: tc.sockets, ExpirationRelays: &tc.sockets}
		api := &API{Origin: origin + "," + tor, Service: &ServiceChannel{Connection: upstream}, ServiceBrowserRelays: tc.public, ServiceOnionRelays: tc.twins}
		handler := api.Handler(nil)
		for _, site := range []string{origin, tor} {
			r := httptest.NewRequest("GET", site+"/service.json", nil)
			r.Header.Set("Origin", site)
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			var got wire.ServiceConnection
			if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &got) != nil || got.Network != upstream.Network || got.Service != upstream.Service || got.Coordinator != upstream.Coordinator ||
				!reflect.DeepEqual(got.Relays, tc.public) || got.OnionRelays == nil || !reflect.DeepEqual(*got.OnionRelays, tc.twins) ||
				got.ExpirationRelays == nil || !reflect.DeepEqual(*got.ExpirationRelays, tc.public) {
				t.Fatalf("unexpected descriptor from %s: %d %s", site, w.Code, w.Body)
			}
		}
		stores := api.walletNetworkCall().RecoveryRelays
		if count := len(tc.public); count == 1 && stores != nil || count > 1 && (stores == nil || !reflect.DeepEqual(*stores, tc.public)) {
			t.Fatalf("twins changed recovery defaults for %d relays: %v", count, stores)
		}
		if !reflect.DeepEqual(api.Service.Connection.Relays, tc.sockets) || api.Service.Connection.OnionRelays != nil {
			t.Fatal("published routes changed coordinator sockets")
		}
	}
}
