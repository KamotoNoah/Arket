package deployment

import "github.com/btcsuite/btcd/chaincfg"

const Mainnet = Network == "mainnet"

// BitcoinNetwork takes the Arket deployment name, independently of the SDK
// network string that appears in serialized exit packages.
func BitcoinNetwork(network string) (*chaincfg.Params, string) {
	switch network {
	case "mainnet":
		return &chaincfg.MainNetParams, "bitcoin"
	case "mutinynet":
		return &chaincfg.SigNetParams, "mutinynet"
	default:
		return nil, ""
	}
}
