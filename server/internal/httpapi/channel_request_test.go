package httpapi

import (
	"arket/server/internal/wire"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"encoding/json"
	"strings"
	"testing"
)

func gzipInput(t *testing.T, payload []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := gzip.NewWriter(&buf)
	if _, err := w.Write(payload); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestServiceRequestFramingAndExpansionLimits(t *testing.T) {
	var block strings.Builder
	for range 32 {
		block.WriteString(randomToken())
	}
	plain := []byte("{\n\"payload\":\"日本語" + strings.Repeat(block.String(), 8) + "\"\n}")
	packed := gzipInput(t, plain)
	header := wire.ServiceRequestHeader{Operation: "execute", Expires: 123, Digest: serviceDigestBytes(plain)}
	frame := func(h wire.ServiceRequestHeader, body []byte) []byte {
		line, _ := json.Marshal(h)
		return append(append(line, '\n'), body...)
	}
	accept := func(raw []byte, expires int64) bool {
		h, input, ok := parseServiceRequest(raw, expires)
		if !ok {
			return false
		}
		_, ok = input.open(h.Digest)
		return ok
	}
	for _, body := range [][]byte{plain, packed} {
		h, input, ok := parseServiceRequest(frame(header, body), header.Expires)
		if !ok {
			t.Fatal("valid frame rejected")
		}
		if text, ok := input.open(h.Digest); !ok || text != string(plain) {
			t.Fatal("input bytes changed")
		}
		if _, ok := input.open(randomToken()); ok {
			t.Fatal("input digest substitution")
		}
	}
	size := func(n int) []byte {
		b := bytes.Clone(packed)
		binary.LittleEndian.PutUint32(b[len(b)-4:], uint32(n))
		return b
	}
	flip := func(pos int) []byte {
		b := bytes.Clone(packed)
		b[pos] ^= 1
		return b
	}
	for name, body := range map[string][]byte{
		"empty": nil, "truncated": packed[:12], "magic": flip(1), "method": flip(2), "flags": flip(3),
		"damaged": flip(14), "checksum": flip(len(packed) - 8),
		"short trailer": size(len(plain) - 1), "long trailer": size(len(plain) + 1),
		"missing footer": packed[:len(packed)-8], "trailing": append(bytes.Clone(packed), packed[len(packed)-4:]...),
		"multiple members": bytes.Repeat(packed, 2), "inflated limit": size(serviceInputBytes + 1),
		"excessive ratio": size(serviceExpansion*len(packed) + 1), "no savings": size(len(packed)),
		"oversized plain": make([]byte, serviceInputBytes+1),
	} {
		t.Run(name, func(t *testing.T) {
			if accept(frame(header, body), header.Expires) {
				t.Fatal("invalid input accepted")
			}
		})
	}
	// Valid digests must not hide malformed UTF-8, small inputs or a real
	// expansion beyond the allowed ratio.
	invalid := bytes.Clone(plain)
	invalid[10] = 0xff
	for _, body := range [][]byte{invalid, plain[:4095], bytes.Repeat([]byte("x"), 100000)} {
		h := header
		h.Digest = serviceDigestBytes(body)
		if accept(frame(h, gzipInput(t, body)), h.Expires) {
			t.Fatal("disallowed compressed input")
		}
	}
	h := header
	h.Digest = serviceDigestBytes(invalid)
	if accept(frame(h, invalid), h.Expires) {
		t.Fatal("invalid UTF-8")
	}
	for _, op := range []wire.ServiceRequestHeaderOperation{"authenticate", "authorize", "writer", "receipt", "chat", "case_chat", "arbiter", "telegram", "web_push", "admin", "configuration", "unknown"} {
		h := header
		h.Operation = op
		if _, _, ok := parseServiceRequest(frame(h, packed), h.Expires); ok {
			t.Fatalf("gzip accepted for %s", op)
		}
	}
	old, _ := json.Marshal(struct {
		wire.ServiceRequestHeader
		Payload string `json:"payload"`
	}{header, string(plain)})
	for _, raw := range [][]byte{old, append(append(old, '\n'), plain...), append(bytes.Repeat([]byte(" "), serviceHeaderBytes), frame(header, plain)...)} {
		if _, _, ok := parseServiceRequest(raw, header.Expires); ok {
			t.Fatal("invalid header admitted")
		}
	}
	if _, _, ok := parseServiceRequest(frame(header, plain), header.Expires+1); ok {
		t.Fatal("part expiry substitution")
	}
}
