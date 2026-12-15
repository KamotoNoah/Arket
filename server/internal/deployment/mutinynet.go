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

// Previous signing keys, most recently retired first. Never active pins.
var retiredSigners = [...]string{
	"03fa73c6e4876ffb2dfc961d763cca9abc73d4b88efcb8f5e7ff92dc55e9aa553d",
	"03f823b9b2febc81f4af967e77aed2f541cbd3397c6d8f5a72e32eb7b471af889a",
}
