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
			Authed string `json:"authed"`
			Type   string `json:"type"`
			Event  struct {
				ID     string     `json:"id"`
				Kind   int        `json:"kind"`
				PubKey string     `json:"pubkey"`
				Tags   [][]string `json:"tags"`
			} `json:"event"`
		}
		if json.Unmarshal(in.Bytes(), &request) != nil || request.Type != "new" || len(request.Event.ID) != 64 {
			os.Exit(1)
		}
		action, message := "reject", "blocked: this relay stores Arket backups and gift wraps only"
		// strfry supplies authed after NIP-70 has checked the protected
		// publication. Exclude recipient tags so kind 78 reads stay owner-only.
		backup := request.Event.Kind == 78 && len(request.Authed) == 64 && request.Authed == request.Event.PubKey
		for _, tag := range request.Event.Tags {
			if len(tag) > 0 && tag[0] == "p" {
				backup = false
			}
		}
		if backup || request.Event.Kind == 1059 {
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
