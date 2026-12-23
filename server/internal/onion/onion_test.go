package onion

import (
	"strings"
	"testing"
)

func TestValidHost(t *testing.T) {
	const host = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion"
	if !ValidHost(host) {
		t.Fatal("valid v3 address rejected")
	}
	for _, invalid := range []string{
		"example.com", "aaaaaaaaaaaaaaaa.onion", strings.Repeat("a", 56) + ".onion",
		"relay." + host, host + ".", host + ".example", host + ":80",
		strings.ToUpper(host), "A" + host[1:], "1" + host[1:], "b" + host[1:],
		host[:55] + "a.onion", host[:54] + "bd.onion",
	} {
		if ValidHost(invalid) {
			t.Errorf("invalid onion host accepted %q", invalid)
		}
	}
}
