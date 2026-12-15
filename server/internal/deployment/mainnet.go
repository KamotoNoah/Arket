//go:build arket_mainnet

package deployment

const (
	Network        = "mainnet"
	Coordinator    = "arket-mainnet-v1"
	SDKNetwork     = "bitcoin"
	ArkHRP         = "ark"
	ArkURL         = "https://arkade.computer"
	BitcoinURL     = "https://mempool.arkade.sh/api"
	Signer         = "038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c"
	ExitDelay      = 605184
	ForfeitScript  = "0014109a20d315ac590cac5d5a543eeaf6e454a27b34"
	BoardingDelay  = 7776256
	Checkpoint     = "039e0440b27520b43a8363118c084a04d4f6a50ebfa58e81957f8cceceb2aee0ab64c9fd2d9977ac"
	ForfeitAddress = "bc1qzzdzp5c443vsetzatf2ra6hku322y7e5aq50rs"
)

// Previous signing keys, most recently retired first. Never active pins.
var retiredSigners = [...]string{
	"022b74c2011af089c849383ee527c72325de52df6a788428b68d49e9174053aaba",
	"0239c196415da47b26456a101daaa12ba9e445bfe153197f1e2b750bf40e52092e",
}
