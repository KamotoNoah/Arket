//go:build !js || !wasm

package bitcoin

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
)

const maxChainReply = 64 << 10

func (o *Observer) Mature(ctx context.Context, height uint32, delay int64) (bool, error) {
	if height < 1 || delay < 0 {
		return false, errors.New("invalid Bitcoin height or delay")
	}
	mtp := func(path string) (int64, error) {
		hash, err := o.chainRequest(ctx, "GET", path, "", nil, maxChainReply)
		if err != nil {
			return 0, err
		}
		id := strings.TrimSpace(string(hash))
		if !validChainID(id) {
			return 0, errors.New("invalid block hash")
		}
		b, e := o.chainRequest(ctx, "GET", "/block/"+id, "", nil, maxChainReply)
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
	return e == nil && tip-start >= delay, e
}

func (o *Observer) Submit(ctx context.Context, txs []string) error {
	if len(txs) == 1 {
		result, err := o.chainRequest(ctx, "POST", "/tx", "text/plain", []byte(txs[0]), maxChainReply)
		if err == nil && !validChainID(strings.TrimSpace(string(result))) {
			return errors.New("Bitcoin transaction admission uncertain")
		}
		return err
	}
	if len(txs) != 2 {
		return errors.New("invalid Bitcoin package")
	}
	b, _ := json.Marshal(txs)
	result, e := o.chainRequest(ctx, "POST", "/txs/package", "application/json", b, maxChainReply)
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
	data, err := o.chainRequest(ctx, "GET", "/fee-estimates", "", nil, maxChainReply)
	key := "1"
	if errors.Is(err, ErrAbsent) {
		data, err = o.chainRequest(ctx, "GET", "/v1/fees/recommended", "", nil, maxChainReply)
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
	if !validChainID(id) {
		return nil, errors.New("invalid Bitcoin transaction ID")
	}
	data, err := o.chainRequest(ctx, "GET", "/tx/"+id+"/outspends", "", nil, maxChainReply)
	if err != nil {
		return nil, err
	}
	var spends []Outspend
	if err = json.Unmarshal(data, &spends); err != nil {
		return nil, err
	}
	return spends, nil
}
