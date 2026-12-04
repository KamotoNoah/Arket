package market

import (
	"strings"
	"testing"

	"arket/server/internal/wire"
)

// This vector is intentionally language-neutral: JSON.stringify of the same
// command arrays and raw hex signature bytes must produce this root in the
// browser implementation too.
func TestDisputeTranscriptDigestVector(t *testing.T) {
	commands := []wire.SignedTradeCommand{
		{
			Command: wire.TradeCommand{
				Network:          Network,
				Coordinator:      Coordinator,
				Action:           wire.TradeCommandAction("chat"),
				CommandId:        "11111111-1111-4111-8111-111111111111",
				Actor:            strings.Repeat("00", 32),
				TradeId:          "22222222-2222-4222-8222-222222222222",
				ExpectedRevision: "7",
				Payload:          `{"cipher":"abc","commitment":"1111111111111111111111111111111111111111111111111111111111111111"}`,
			},
			Signature: ascendingHex(64),
		},
		{
			Command: wire.TradeCommand{
				Network:          Network,
				Coordinator:      Coordinator,
				Action:           wire.TradeCommandAction("chat"),
				CommandId:        "33333333-3333-4333-8333-333333333333",
				Actor:            strings.Repeat("ff", 32),
				TradeId:          "22222222-2222-4222-8222-222222222222",
				ExpectedRevision: "7",
				Payload:          `{"cipher":"xyz","commitment":"2222222222222222222222222222222222222222222222222222222222222222"}`,
			},
			Signature: strings.Repeat("a5", 64),
		},
	}
	digest, err := DisputeTranscriptDigest(commands)
	if err != nil {
		t.Fatal(err)
	}
	want := "8377440f0294773310c943420bcc20865b36a0611d4f2f6b545d9d815985031d"
	if Network == "mainnet" {
		want = "d16d1473b65270ee5f0dd229142d64ad25e4e40de17a55be62548f6cbe5c9c27"
	}
	if digest != want {
		t.Fatalf("digest = %s, want %s", digest, want)
	}
	empty, err := DisputeTranscriptDigest([]wire.SignedTradeCommand{})
	if err != nil {
		t.Fatal(err)
	}
	if want := "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"; empty != want {
		t.Fatalf("empty digest = %s, want %s", empty, want)
	}
	commands[0].Signature = "not-hex"
	if _, err := DisputeTranscriptDigest(commands); err == nil {
		t.Fatal("malformed signature was accepted")
	}
}

func ascendingHex(length int) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 0, length*2)
	for i := 0; i < length; i++ {
		out = append(out, digits[byte(i)>>4], digits[byte(i)&15])
	}
	return string(out)
}
