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
	js.Global().Set("arketVerifyExit", js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) != 3 {
			return false
		}
		var roots map[string]string
		if json.Unmarshal([]byte(args[1].String()), &roots) != nil {
			return false
		}
		if args[2].Bool() {
			return bitcoin.VerifyEscrowGraph(args[0].String(), roots) == nil
		}
		return bitcoin.VerifyExitGraph(args[0].String(), roots) == nil
	}))
	select {}
}
