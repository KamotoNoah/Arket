package httpapi

import (
	"arket/server/internal/deployment"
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
	config := WalletNetwork{
		Signer: deployment.Signer, ArkURL: deployment.ArkURL, BitcoinURL: deployment.BitcoinURL,
		BoardingEnabled: !a.Fixture, LightningEnabled: true, Fixture: a.Fixture,
	}
	if !a.Fixture {
		// Recovery uses the same deployment routes as the coordinator. Saved
		// exact attempts keep their original locations until verified replacement.
		relays := a.browserRelayRoutes()
		if len(relays) >= 2 {
			config.RecoveryRelays = &relays
		}
	}
	// Only the isolated test harness supplies a loopback operator. Normal builds
	// keep their deployment pin; no request chooses an upstream or signer.
	if a.Fixture && a.WalletNetwork != nil {
		config = *a.WalletNetwork
	}
	network := wire.DeploymentNetwork(deployment.Network)
	coordinator := deployment.Coordinator
	config.Network, config.Coordinator = &network, &coordinator
	if !a.Fixture && a.IsolatedRecoveryRelays {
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
		limits := market.OfferLimits()
		config.Economics = market.AdvertisedEconomics()
		config.OfferLimits = &limits
		windows := market.WindowPolicies()
		config.PaymentWindows = &windows
		config.FundingWindows = &market.MakerFundingWindows
		reserve := int(market.ConfiguredEscrowReserve())
		config.EscrowReserve = &reserve
		if profiles := market.SWIFTProfiles(); len(profiles) != 0 {
			config.SwiftProfiles = &profiles
		}
	}
	return config
}
