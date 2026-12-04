//go:build !arket_mainnet

package deployment

const (
	Network        = "mutinynet"
	Coordinator    = "arket-local-v1"
	SDKNetwork     = "mutinynet"
	ArkHRP         = "tark"
	ArkURL         = "https://mutinynet.arkade.sh"
	BitcoinURL     = "https://mempool.mutinynet.arkade.sh/api"
	Signer         = "03301078808e4f7bc0dadfe29e34b1df8eaf0108ef06b1722274075ebc107a127a"
	ExitDelay      = 2048
	ForfeitScript  = "001415048e41633084bfcae91d03b3c2bb7f6ac78440"
	BoardingDelay  = 0
	Checkpoint     = ""
	ForfeitAddress = ""
)
