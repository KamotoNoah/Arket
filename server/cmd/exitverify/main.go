//go:build js && wasm

package main

import (
	"arket/server/internal/bitcoin"
	"encoding/json"
	"syscall/js"
)

// The public SDK prepares exits but exposes no full script verifier. Reuse
// btcd in the wallet worker: no new crypto, VM, or graph upload to a server.
func main() {
	js.Global().Set("arketVerifyExitForNetwork", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) != 4 || args[0].Type() != js.TypeString || args[1].Type() != js.TypeString ||
			args[2].Type() != js.TypeBoolean || args[3].Type() != js.TypeString {
			return false
		}
		var roots map[string]string
		if json.Unmarshal([]byte(args[1].String()), &roots) != nil {
			return false
		}
		return bitcoin.VerifyGraphForNetwork(args[0].String(), roots, args[2].Bool(), args[3].String()) == nil
	}))
	select {}
}
