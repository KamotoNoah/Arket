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
	"strconv"
	"strings"
	"time"
)

var ErrAbsent = errors.New("Bitcoin transaction is absent")

func (o *Observer) chainRequest(ctx context.Context, method, path, content string, body []byte) ([]byte, error) {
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
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("Bitcoin provider returned %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 65537))
	if len(b) > 65536 {
		return nil, errors.New("oversized chain reply")
	}
	return b, err
}
func (o *Observer) Status(ctx context.Context, id string) (TransactionObservation, error) {
	var s TransactionObservation
	b, e := o.chainRequest(ctx, "GET", "/tx/"+id+"/status", "", nil)
	if e != nil {
		return s, e
	}
	var v struct {
		Confirmed *bool `json:"confirmed"`
	}
	if json.Unmarshal(b, &v) != nil || v.Confirmed == nil {
		return s, errors.New("invalid Bitcoin status")
	}
	if err := json.Unmarshal(b, &s); err != nil {
		return s, err
	}
	if s.Confirmed {
		hash, err := hex.DecodeString(s.BlockHash)
		if err != nil || len(hash) != 32 || s.Height == 0 {
			return s, errors.New("Bitcoin confirmation lacks its block")
		}
	}
	return s, nil
}
func (o *Observer) Mature(ctx context.Context, height uint32, delay int64) (bool, error) {
	if height < 1 {
		return false, errors.New("unknown Bitcoin height")
	}
	mtp := func(path string) (int64, error) {
		hash, err := o.chainRequest(ctx, "GET", path, "", nil)
		if err != nil {
			return 0, err
		}
		id := strings.TrimSpace(string(hash))
		decoded, e := hex.DecodeString(id)
		if e != nil || len(decoded) != 32 {
			return 0, errors.New("invalid block hash")
		}
		b, e := o.chainRequest(ctx, "GET", "/block/"+id, "", nil)
		if e != nil {
			return 0, e
		}
		var block struct {
			ID         string
			Mediantime int64
		}
		if json.Unmarshal(b, &block) != nil || block.ID != id || block.Mediantime <= 0 {
			return 0, errors.New("invalid Bitcoin median time")
		}
		return block.Mediantime, nil
	}
	start, e := mtp("/block-height/" + strconv.FormatUint(uint64(height-1), 10))
	if e != nil {
		return false, e
	}
	tip, e := mtp("/blocks/tip/hash")
	return tip >= start+delay, e
}
func (o *Observer) Submit(ctx context.Context, txs []string) error {
	if len(txs) == 1 {
		_, e := o.chainRequest(ctx, "POST", "/tx", "text/plain", []byte(txs[0]))
		return e
	}
	if len(txs) != 2 {
		return errors.New("invalid Bitcoin package")
	}
	b, _ := json.Marshal(txs)
	result, e := o.chainRequest(ctx, "POST", "/txs/package", "application/json", b)
	if e != nil {
		return e
	}
	var r struct {
		Message string `json:"package_msg"`
	}
	if json.Unmarshal(result, &r) != nil || r.Message != "success" {
		return errors.New("Bitcoin package admission uncertain")
	}
	return nil
}

func (o *Observer) FeeRate(ctx context.Context) (float64, error) {
	data, err := o.chainRequest(ctx, "GET", "/fee-estimates", "", nil)
	key := "1"
	if errors.Is(err, ErrAbsent) {
		data, err = o.chainRequest(ctx, "GET", "/v1/fees/recommended", "", nil)
		key = "fastestFee"
	}
	if err != nil {
		return 0, err
	}
	var rates map[string]float64
	if json.Unmarshal(data, &rates) != nil || rates[key] <= 0 || rates[key] > 1000 {
		return 0, errors.New("Bitcoin fee rate unavailable")
	}
	return rates[key], nil
}

type Outspend struct {
	Spent *bool  `json:"spent"`
	Txid  string `json:"txid"`
}

func (o *Observer) Outspends(ctx context.Context, id string) ([]Outspend, error) {
	data, err := o.chainRequest(ctx, "GET", "/tx/"+id+"/outspends", "", nil)
	if err != nil {
		return nil, err
	}
	var spends []Outspend
	if err = json.Unmarshal(data, &spends); err != nil {
		return nil, err
	}
	return spends, nil
}
