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
	verify := func(args []js.Value, network string) bool {
		if args[0].Type() != js.TypeString || args[1].Type() != js.TypeString || args[2].Type() != js.TypeBoolean {
			return false
		}
		var roots map[string]string
		if json.Unmarshal([]byte(args[1].String()), &roots) != nil {
			return false
		}
		return bitcoin.VerifyGraphForNetwork(args[0].String(), roots, args[2].Bool(), network) == nil
	}
	// Retained Mutinynet sessions may still use the previous bundle.
	js.Global().Set("arketVerifyExit", js.FuncOf(func(_ js.Value, args []js.Value) any {
		return len(args) == 3 && verify(args, "mutinynet")
	}))
	js.Global().Set("arketVerifyExitForNetwork", js.FuncOf(func(_ js.Value, args []js.Value) any {
		return len(args) == 4 && args[3].Type() == js.TypeString && verify(args, args[3].String())
	}))
	select {}
}
