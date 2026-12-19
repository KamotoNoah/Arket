//go:build !js || !wasm

package bitcoin

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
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

// All exact chain reads and broadcasts use the configured provider, bounded
// responses and the caller's deadline. Never follow redirects to another service.
type Observer struct{ URL string }

var ErrAbsent = errors.New("Bitcoin transaction is absent")

func (o *Observer) chainRequest(ctx context.Context, method, path, content string, body []byte, limit int64) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(o.URL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	if content != "" {
		req.Header.Set("Content-Type", content)
	}
	cl := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := cl.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == 404 && method == "GET" {
		return nil, ErrAbsent
	}
	if resp.StatusCode/100 != 2 || method == http.MethodGet && resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Bitcoin provider returned %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if int64(len(b)) > limit {
		return nil, errors.New("oversized chain reply")
	}
	return b, err
}

func validChainID(id string) bool {
	if len(id) != 64 || strings.ToLower(id) != id {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}

func (o *Observer) Status(ctx context.Context, id string) (TransactionObservation, error) {
	if !validChainID(id) {
		return TransactionObservation{}, errors.New("invalid Bitcoin transaction ID")
	}
	data, err := o.chainRequest(ctx, http.MethodGet, "/tx/"+id+"/status", "", nil, 16<<10)
	if err != nil {
		return TransactionObservation{}, err
	}
	var status struct {
		Confirmed *bool  `json:"confirmed"`
		Height    uint32 `json:"block_height"`
		BlockHash string `json:"block_hash"`
	}
	if json.Unmarshal(data, &status) != nil || status.Confirmed == nil {
		return TransactionObservation{}, errors.New("invalid Bitcoin status")
	}
	if *status.Confirmed && (status.Height == 0 || !validChainID(status.BlockHash)) {
		return TransactionObservation{}, errors.New("Bitcoin confirmation lacks its block")
	}
	return TransactionObservation{Confirmed: *status.Confirmed, Height: status.Height, BlockHash: status.BlockHash}, nil
}

func (o *Observer) Transaction(ctx context.Context, id string) (TransactionObservation, error) {
	if !validChainID(id) {
		return TransactionObservation{}, errors.New("invalid Bitcoin transaction ID")
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	raw, err := o.chainRequest(ctx, http.MethodGet, "/tx/"+id+"/hex", "", nil, 8<<20)
	if err != nil {
		return TransactionObservation{}, err
	}
	status, err := o.Status(ctx, id)
	if err != nil {
		return TransactionObservation{}, err
	}
	status.Raw = strings.TrimSpace(string(raw))
	return status, nil
}
