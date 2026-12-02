// Test double for Arti's published listener address. The fixture owns the listener.
package main

import (
	"encoding/json"
	"os"
	"strings"
	"time"
)

func main() {
	for _, arg := range os.Args {
		if quoted, ok := strings.CutPrefix(arg, "storage.port_info_file="); ok {
			var path string
			if err := json.Unmarshal([]byte(quoted), &path); err != nil {
				panic(err)
			}
			err := os.WriteFile(path, []byte(`{"ports":[{"protocol":"socks","address":"inet:127.0.0.1:19651"}]}`), 0600)
			if err != nil {
				panic(err)
			}
			for {
				time.Sleep(time.Hour)
			}
		}
	}
	os.Exit(1)
}
