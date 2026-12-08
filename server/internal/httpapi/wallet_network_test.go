package httpapi

import (
	"arket/server/internal/deployment"
	"arket/server/internal/wire"
	"reflect"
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
