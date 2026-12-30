package httpapi

import (
	"arket/server/internal/wire"
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"io"
	"unicode/utf8"
)

const (
	serviceHeaderBytes = 1024
	serviceInputBytes  = 8 << 20
	serviceExpansion   = 32
)

type serviceInput struct {
	body     []byte
	expanded int // zero for plain UTF-8
}

// Inspect only the bounded header and framing on the relay reader. The signed
// group covers both the header (including the session) and the exact wire body.
func parseServiceRequest(raw []byte, expires int64) (wire.ServiceRequestHeader, serviceInput, bool) {
	var header wire.ServiceRequestHeader
	end := bytes.IndexByte(raw[:min(len(raw), serviceHeaderBytes+1)], '\n')
	if end <= 0 || !utf8.Valid(raw[:end]) || decodeService(string(raw[:end]), &header) != nil || header.Expires != expires {
		return header, serviceInput{}, false
	}
	body := raw[end+1:]
	if len(body) == 0 || len(body) > serviceInputBytes {
		return header, serviceInput{}, false
	}
	// A JSON document cannot start with 0x1f. Only accept the single-member
	// gzip format emitted by the wallet, without optional header fields.
	if body[0] != 0x1f {
		return header, serviceInput{body: body}, true
	}
	switch header.Operation {
	case "command", "take", "execute":
	default:
		return header, serviceInput{}, false
	}
	if len(body) < 18 || body[1] != 0x8b || body[2] != 8 || body[3] != 0 {
		return header, serviceInput{}, false
	}
	size := int(binary.LittleEndian.Uint32(body[len(body)-4:]))
	if size < 4096 || size > serviceInputBytes || size <= len(body) || size > len(body)*serviceExpansion {
		return header, serviceInput{}, false
	}
	return header, serviceInput{body: body, expanded: size}, true
}

// Called once by the admitted worker, after any required observer login.
func (input serviceInput) open(digest string) (string, bool) {
	body := input.body
	if input.expanded != 0 {
		source := bytes.NewReader(body)
		reader, err := gzip.NewReader(source)
		if err != nil {
			return "", false
		}
		defer reader.Close()
		reader.Multistream(false)
		body = make([]byte, input.expanded)
		if _, err := io.ReadFull(reader, body); err != nil {
			return "", false
		}
		// Require a verified checksum and EOF at exactly the advertised size.
		// bytes.Reader implements io.ByteReader, so trailing bytes remain visible.
		var extra [1]byte
		if n, err := reader.Read(extra[:]); n != 0 || err != io.EOF || source.Len() != 0 {
			return "", false
		}
	}
	if !utf8.Valid(body) || serviceDigestBytes(body) != digest {
		return "", false
	}
	return string(body), true
}

func compressedTradeAction(action wire.TradeCommandAction) bool {
	switch action {
	case "funding", "publish", "activate_sale", "pair_bond", "payout", "release":
		return true
	}
	return false
}
