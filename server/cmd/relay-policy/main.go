// strfry's supported write-policy protocol. Signatures, limits and durable
// acknowledgements remain entirely in stock strfry.
package main

import (
	"bufio"
	"encoding/json"
	"os"
)

func main() {
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 4096), 256<<10)
	out := json.NewEncoder(os.Stdout)
	for in.Scan() {
		var request struct {
			Type  string `json:"type"`
			Event struct {
				ID   string `json:"id"`
				Kind int    `json:"kind"`
			} `json:"event"`
		}
		if json.Unmarshal(in.Bytes(), &request) != nil || request.Type != "new" || len(request.Event.ID) != 64 {
			os.Exit(1)
		}
		action, message := "reject", "blocked: this relay stores Arket backups and gift wraps only"
		if request.Event.Kind == 8724 || request.Event.Kind == 1059 {
			action, message = "accept", ""
		}
		if out.Encode(struct {
			ID      string `json:"id"`
			Action  string `json:"action"`
			Message string `json:"msg"`
		}{request.Event.ID, action, message}) != nil {
			os.Exit(1)
		}
	}
	if in.Err() != nil {
		os.Exit(1)
	}
}
