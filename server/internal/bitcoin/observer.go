//go:build !js || !wasm

package bitcoin

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

type TransactionObservation struct {
	Raw       string `json:"-"`
	Confirmed bool   `json:"confirmed"`
	Height    uint32 `json:"block_height"`
	BlockHash string `json:"block_hash"`
}

// The pinned public Go explorer uses http.Get without context or timeout and
// exposes no client option. This narrow read adapter bounds exactly /tx/:id/hex
// and /tx/:id/status; it has no scans, subscriptions or financial methods.
type Observer struct{ URL string }

func (o *Observer) Transaction(ctx context.Context, id string) (TransactionObservation, error) {
	var result TransactionObservation
	decoded, err := hex.DecodeString(id)
	if err != nil || len(decoded) != 32 || strings.ToLower(id) != id {
		return result, errors.New("invalid Bitcoin transaction ID")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	read := func(suffix string, limit int64) ([]byte, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(o.URL, "/")+"/tx/"+id+suffix, nil)
		if err != nil {
			return nil, err
		}
		response, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return nil, errors.New("Bitcoin transaction provider is unavailable")
		}
		value, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
		if err != nil || int64(len(value)) > limit {
			return nil, errors.New("Bitcoin transaction response exceeds its bound")
		}
		return value, nil
	}
	raw, err := read("/hex", 8*1024*1024)
	if err != nil {
		return result, err
	}
	status, err := read("/status", 16*1024)
	if err != nil {
		return result, err
	}
	if err = json.Unmarshal(status, &result); err != nil {
		return result, err
	}
	result.Raw = strings.TrimSpace(string(raw))
	return result, nil
}
