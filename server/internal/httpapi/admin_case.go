package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"maps"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
)

type caseRequest struct {
	Trade       string             `json:"trade"`
	Revision    string             `json:"revision,omitempty"`
	Generation  string             `json:"generation,omitempty"`
	Ruling      string             `json:"ruling,omitempty"`
	EvidenceIDs []string           `json:"evidenceIDs"`
	ChatHeads   map[string]string  `json:"chatHeads,omitempty"`
	Allocation  *market.Allocation `json:"allocation,omitempty"`
	Approvers   string             `json:"approvers,omitempty"`
	Role        string             `json:"role,omitempty"`
	Package     json.RawMessage    `json:"package,omitempty"`
	Wrap        bool               `json:"wrap,omitempty"`
}

func matchesCaseRuling(req caseRequest, signed wire.SignedTradeCommand) bool {
	var p market.TradePayload
	return json.Unmarshal([]byte(signed.Command.Payload), &p) == nil && signed.Command.ExpectedRevision == req.Revision && p.Generation == req.Generation &&
		p.Approvers == req.Approvers && p.Allocation != nil && req.Allocation != nil && slices.Equal(*p.Allocation, *req.Allocation) && slices.Equal(p.EvidenceIDs, req.EvidenceIDs)
}

func (a *API) adminCase(w http.ResponseWriter, r *http.Request, operation string) {
	if a.TradeAuthority == nil || a.AdminWebDir == "" {
		http.Error(w, "Case signing is unavailable.", 503)
		return
	}
	var req caseRequest
	limit := int64(8192)
	if operation == "delivery" {
		limit = 2 << 20
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	dec.DisallowUnknownFields()
	if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || !market.ValidID(req.Trade) {
		http.Error(w, "Invalid case request.", 400)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	if operation == "case-status" {
		revision, heads, err := a.Store.DisputeStatus(ctx, req.Trade, a.TradeAuthority.PublicKey)
		if err != nil {
			http.Error(w, "Case unavailable.", 404)
			return
		}
		writeJSON(w, 200, map[string]any{"revision": revision, "chatHeads": heads})
		return
	}
	result, failure := a.reviewCase(ctx, req.Trade, operation)
	if failure != nil {
		fail(w, failure.Status, failure.Code, failure.Message)
		return
	}
	var reviewed struct {
		Trade            wire.Trade                `json:"trade"`
		CheckpointScript string                    `json:"checkpointScript"`
		Chat             []wire.SignedTradeCommand `json:"chat"`
		RenewalStatus    string                    `json:"renewalStatus"`
	}
	if json.Unmarshal(result.Body, &reviewed) != nil {
		http.Error(w, "Case unavailable.", 503)
		return
	}
	d, err := market.ReadDetails(reviewed.Trade)
	if err != nil {
		http.Error(w, "Invalid case.", 409)
		return
	}
	if operation == "open-bitcoin" {
		t := reviewed.Trade
		if !a.BitcoinDisputesAcceptance || d.Ruling == nil || d.Generation != req.Generation || d.Ruling.Command.CommandId != req.Ruling {
			http.Error(w, "Review the current unsettled ruling before opening a unilateral exit.", 409)
			return
		}
		id := d.Ruling.Command.CommandId
		if d.BitcoinRecoveryRuling == id {
			writeJSON(w, 200, wire.Receipt{CommandId: "open-bitcoin:" + market.RulingDigest(*d.Ruling), Trade: t})
			return
		}
		if t.State != "disputed" || d.RulingSelection != nil || d.Executor != "" || d.Bitcoin != nil || d.Preparation != nil || d.Released != nil || t.Revision != req.Revision {
			http.Error(w, "Review the current unsettled ruling before opening a unilateral exit.", http.StatusConflict)
			return
		}
		d.BitcoinRecoveryRuling = id
		market.PutDetails(&t, d)
		cmd := d.Ruling.Command
		cmd.Action = "open_bitcoin"
		cmd.CommandId = "open-bitcoin:" + market.RulingDigest(*d.Ruling)
		cmd.ExpectedRevision = t.Revision
		result, err := a.Store.ApplyTrade(ctx, cmd, t, nil, time.Time{}, nil)
		if err != nil {
			http.Error(w, "Could not open the unilateral exit.", 500)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(result.Status)
		w.Write(result.Body)
		return
	}
	var heads map[string]string
	if operation == "review" || operation == "ruling" {
		heads, err = store.CaseChatHeads(ctx, a.Store.Pool, req.Trade, d.Dispute.Command.CommandId)
		if err != nil {
			http.Error(w, "Could not check case messages.", 503)
			return
		}
	}
	if operation == "ruling" {
		if d.Ruling != nil && matchesCaseRuling(req, *d.Ruling) {
			writeJSON(w, 200, wire.Receipt{CommandId: d.Ruling.Command.CommandId, Trade: reviewed.Trade})
			return
		}
		if reviewed.RenewalStatus != "" {
			http.Error(w, reviewed.RenewalStatus, http.StatusConflict)
			return
		}
		if !maps.Equal(req.ChatHeads, heads) {
			http.Error(w, "New case messages arrived. Read them before confirming the ruling.", http.StatusConflict)
			return
		}
		if market.StatementsPending(d, time.Now().Unix()) {
			http.Error(w, "Wait for both statements or the 24-hour deadline before issuing a ruling.", http.StatusConflict)
			return
		}
		if d.Ruling != nil || req.Revision != reviewed.Trade.Revision || req.Generation != d.Generation || req.Allocation == nil || req.EvidenceIDs == nil || !slices.Equal(req.EvidenceIDs, market.EvidenceIDs(d)) {
			http.Error(w, "The case changed. Review the current submissions.", 409)
			return
		}
	}
	if operation == "delivery" && (req.Revision != reviewed.Trade.Revision || d.Ruling == nil || (req.Role != "buyer" && req.Role != "seller")) {
		http.Error(w, "Review the current ruling before delivery.", 409)
		return
	}
	dir, err := filepath.Abs(a.AdminWebDir)
	if err != nil {
		http.Error(w, "Case signer unavailable.", 503)
		return
	}
	helper := filepath.Join(filepath.Dir(dir), "admin-case.cjs")
	cmd := exec.CommandContext(ctx, "node", helper, dir)
	if info, err := os.Stat(helper); err != nil || !info.Mode().IsRegular() || info.Size() == 0 || cmd.Err != nil {
		http.Error(w, "The coordinator's case verification helper is unavailable.", 503)
		return
	}
	secret, err := a.TradeAuthority.Identity.Dump(ctx)
	if err != nil {
		http.Error(w, "Case signer unavailable.", 503)
		return
	}
	input, err := json.Marshal(map[string]any{"operation": operation, "trade": reviewed.Trade, "secret": secret, "request": req, "checkpointScript": reviewed.CheckpointScript, "chat": reviewed.Chat})
	if err != nil {
		http.Error(w, "Case unavailable.", 500)
		return
	}
	defer clear(input)
	cmd.Env = []string{"ARKET_CASE_NETWORK=" + market.Network, "ARKET_CASE_COORDINATOR=" + market.Coordinator}
	cmd.Stdin = bytes.NewReader(input)
	output, err := cmd.Output()
	if err != nil || !json.Valid(output) {
		http.Error(w, "The coordinator could not verify this case operation.", 422)
		return
	}
	switch operation {
	case "review":
		writeJSON(w, 200, map[string]any{"trade": reviewed.Trade, "evidence": json.RawMessage(output), "chatHeads": heads, "renewalStatus": reviewed.RenewalStatus, "renewalPending": reviewed.RenewalStatus == escrowAwaitingArk})
	case "delivery":
		writeJSON(w, 200, json.RawMessage(output))
	case "ruling":
		var signed wire.SignedTradeCommand
		if json.Unmarshal(output, &signed) != nil || signed.Command.TradeId != req.Trade || signed.Command.Action != "ruling" || !matchesCaseRuling(req, signed) {
			http.Error(w, "Invalid ruling.", 409)
			return
		}
		arbiter, authorized := a.tradeAuthorization(authSession{}, signed)
		if !authorized || !arbiter {
			http.Error(w, "Invalid ruling signature.", 403)
			return
		}
		res, failure := a.applyAuthenticatedTrade(ctx, signed, arbiter, heads)
		if failure != nil {
			fail(w, failure.Status, failure.Code, failure.Message)
			return
		}
		writeJSON(w, res.Status, res.Body)
	}
}
