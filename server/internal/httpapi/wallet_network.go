package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
)

type WalletNetwork = wire.WalletNetwork

func (a *API) browserRelayRoutes() []string {
	if len(a.ServiceBrowserRelays) > 0 {
		return a.ServiceBrowserRelays
	}
	if a.Service != nil {
		return a.Service.Connection.Relays
	}
	return nil
}

func (a *API) walletNetworkCall() WalletNetwork {
	// SDK-owned durable RFQ attempts need Ark/solver availability, not a
	// marketplace executor or synchronous recovery replicas.
	config := WalletNetwork{Signer: "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a", ArkURL: "https://mutinynet.arkade.sh", BitcoinURL: "https://mempool.mutinynet.arkade.sh/api", BoardingEnabled: !a.Fixture, LightningEnabled: true, Fixture: a.Fixture}
	if !a.Fixture {
		// Recovery uses the same deployment routes as the coordinator. Saved
		// exact attempts keep their original locations until verified replacement.
		relays := a.browserRelayRoutes()
		if len(relays) >= 2 {
			config.RecoveryRelays = &relays
		}
	}
	// Only the isolated test harness supplies a loopback operator. Normal builds
	// keep the fixed Mutinynet pin; no request can choose an upstream or signer.
	if a.Fixture && a.WalletNetwork != nil {
		config = *a.WalletNetwork
	}
	if !a.Fixture && a.BitcoinDisputesAcceptance {
		// Dedicated live acceptance uses its isolated service relays for recovery;
		// never publish private test packages to the normal public defaults.
		relays := []string{}
		if a.Service != nil {
			relays = a.Service.Connection.Relays
		}
		config.RecoveryRelays = &relays
	}
	if a.BitcoinDisputesAcceptance {
		enabled := true
		config.BitcoinDisputesAcceptance = &enabled
	}
	if a.TradeAuthority != nil {
		_, fee := a.financialConfig()
		config.Arbiter = &a.TradeAuthority.PublicKey
		config.FeeAddress = &fee
	}
	if a.Standing != nil {
		keys := a.Standing.PublicJWKs()
		config.StandingKeys = &keys
	}
	{
		// Bridge the market policy into the generated wire shape.
		var windows []struct {
			Ceil    int                                   `json:"ceil"`
			Class   wire.WalletNetworkPaymentWindowsClass `json:"class"`
			Default int                                   `json:"default"`
		}
		for _, policy := range market.WindowPolicies() {
			windows = append(windows, struct {
				Ceil    int                                   `json:"ceil"`
				Class   wire.WalletNetworkPaymentWindowsClass `json:"class"`
				Default int                                   `json:"default"`
			}{int(policy.Ceil), wire.WalletNetworkPaymentWindowsClass(policy.Class), int(policy.Default)})
		}
		config.PaymentWindows = &windows
	}
	return config
}
