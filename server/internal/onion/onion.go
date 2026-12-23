// Package onion validates the host identity shared by Tor v3 HTTP and WebSocket routes.
package onion

import (
	"crypto/sha3"
	"encoding/base32"
	"strings"
)

var encoding = base32.NewEncoding("abcdefghijklmnopqrstuvwxyz234567").WithPadding(base32.NoPadding)

// ValidHost requires a canonical v3 service name. Its label encodes the
// service public key, two checksum bytes and the version. Tor authenticates
// the key on connection, so HTTP over that onion has host authentication
// that plain HTTP to a DNS name does not provide.
func ValidHost(host string) bool {
	label, ok := strings.CutSuffix(host, ".onion")
	if !ok || len(label) != 56 {
		return false
	}
	raw, err := encoding.DecodeString(label)
	if err != nil || len(raw) != 35 || raw[34] != 3 {
		return false
	}
	h := sha3.New256()
	h.Write([]byte(".onion checksum"))
	h.Write(raw[:32])
	h.Write(raw[34:])
	sum := h.Sum(nil)
	return raw[32] == sum[0] && raw[33] == sum[1]
}
