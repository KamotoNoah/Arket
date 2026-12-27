package market

import (
	"encoding/json"
	"os"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"

	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
)

func TestSellerFundingLimit(t *testing.T) {
	draft := TradePayload{
		MakerRole: "seller", Minimum: "100000", Principal: "100000", MinimumFiat: "10000", Fiat: "10000",
		DirectFunding: &wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow, AutoPairSellerMaxSats: "100000"},
	}
	if !validPairingTerms(draft) {
		t.Fatal("seller must be able to reserve the quoted sale")
	}
	for name, change := range map[string]func(*TradePayload){
		"buyer":       func(p *TradePayload) { p.MakerRole = "buyer" },
		"both":        func(p *TradePayload) { p.DirectFunding.AutoPairBuyer = true },
		"fiat range":  func(p *TradePayload) { p.MinimumFiat = "9000" },
		"sat range":   func(p *TradePayload) { p.Minimum = "90000" },
		"above quote": func(p *TradePayload) { p.DirectFunding.AutoPairSellerMaxSats = "100001" },
		"below quote": func(p *TradePayload) { p.DirectFunding.AutoPairSellerMaxSats = "99999" },
		"relisting":   func(p *TradePayload) { p.RenewFrom = "prior" },
	} {
		p, f := draft, *draft.DirectFunding
		p.DirectFunding = &f
		change(&p)
		if validPairingTerms(p) {
			t.Errorf("accepted %s", name)
		}
	}
}

func TestLockedRevisionBindsCommandAndProposal(t *testing.T) {
	current := wire.Trade{Revision: "8", State: "listed"}
	for _, tc := range []struct{ command, proposal, want string }{
		{"8", "8", ""},
		{"7", "8", "revision_changed"},
		{"8", "7", "revision_changed"},
	} {
		next := current
		next.Revision, next.State = tc.proposal, "withdrawing"
		c := wire.TradeCommand{Action: "withdraw", ExpectedRevision: tc.command}
		if f := CheckLockedTrade(current, next, TradeDetails{}, c, false, 0); f.Code != tc.want {
			t.Errorf("command %s, proposal %s: got %q, want %q", tc.command, tc.proposal, f.Code, tc.want)
		}
	}
}

func TestGenericSigningCannotCommitMatch(t *testing.T) {
	current := wire.Trade{Id: "71000000-0000-4000-8000-000000000001", State: "listed"}
	command := wire.TradeCommand{Action: "match", TradeId: current.Id}
	next := current
	next.State = "matched"
	signed := false
	failure, err := CommitLockedTrade(current, TradeDetails{}, command, &next, time.Time{}, nil, 1700000000,
		func(*TradeDetails) error { signed = true; return nil })
	if err != nil || failure.Code != "trade_state" || signed {
		t.Fatalf("match reached a generic signer: %v, %s, %v", signed, failure.Code, err)
	}
}

func TestTradeLifecycleVectors(t *testing.T) {
	data, err := os.ReadFile("../../../api/trade-lifecycle-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Actor                                               string
		MakerRole                                                 wire.TradeMakerRole
		State                                                     wire.TradeState
		Seconds                                                   int64
		Paired, Pending, Pairing, ChangedDeadline, MissingConsent bool
		Secured, Early, MakerTimeout                              bool
	}
	if err := json.Unmarshal(data, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("invalid lifecycle cases: %v", err)
	}
	a, err := NewAuthority("")
	if err != nil {
		t.Fatal(err)
	}
	const id = "9f801546-fa54-460f-bfbe-b2db4c85cbe7"
	const start = 1795346749
	const window = MinFundingWindow
	matched := signedWindow(t, a, id, start)
	for _, c := range cases {
		t.Run(c.Name, func(t *testing.T) {
			taker := "taker"
			trade := wire.Trade{Id: id, State: "matched", Maker: "maker", Taker: &taker, MakerRole: "seller"}
			if c.State != "" {
				trade.State = c.State
			}
			if c.MakerRole != "" {
				trade.MakerRole = c.MakerRole
			}
			d := matched
			d.DirectFunding.FundingWindow = window
			d.FundingDeadline = start + window
			d.Taker = &Participant{Actor: taker}
			d.TakerConsent = &wire.SignedTradeCommand{}
			d.MakerBondPaired = c.Paired
			d.Locks = []Lock{{Role: "maker_bond"}, {Role: "taker_bond"}}
			if c.Pending {
				d.Funding = map[string]Funding{"maker": {}}
			}
			if c.Pairing {
				d.Outcome = "pairing"
			}
			if c.ChangedDeadline {
				d.FundingDeadline++
			}
			if c.MissingConsent {
				d.TakerConsent = nil
			}
			at := start + c.Seconds
			got := [...]bool{FullySecuredMatch(trade, d), CanCancelEarly(trade, d, c.Actor), CanCloseMakerTimeout(trade, d, c.Actor, at)}
			want := [...]bool{c.Secured, c.Early, c.MakerTimeout}
			if got != want {
				t.Fatalf("secured, early, maker timeout: got %v, want %v", got, want)
			}
		})
	}
}

// Details stays an exact JSON string in the signed/recovery formats. Check the
// recorded field names without changing that format or counting transient plans.
func TestRecordedTradeDetailsShape(t *testing.T) {
	walletfixture.RequireNode(t)
	var fields []string
	details := reflect.TypeFor[TradeDetails]()
	for i := 0; i < details.NumField(); i++ {
		name, _, _ := strings.Cut(details.Field(i).Tag.Get("json"), ",")
		fields = append(fields, name)
	}
	encoded, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(t.Context(), "node", "-e", `
		const ts = require('typescript'), fs = require('node:fs'), assert = require('node:assert/strict');
		const path = 'web/src/trade/model.ts';
		const source = ts.createSourceFile(path, fs.readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
		const recorded = source.statements.find(s => ts.isTypeAliasDeclaration(s) && s.name.text === 'RecordedTradeDetails');
		assert.ok(recorded && ts.isTypeLiteralNode(recorded.type));
		assert.deepEqual(recorded.type.members.map(m => m.name.text).sort(), JSON.parse(process.argv[1]).sort());`, string(encoded))
	cmd.Dir = "../../.."
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("recorded details differ between Go and TS: %v\n%s", err, out)
	}
}

func TestRecordedCommandsPreserveConsentAndState(t *testing.T) {
	taker := "taker"
	trade := wire.Trade{State: "funded", Maker: "maker", Taker: &taker, MakerRole: "seller"}
	d := TradeDetails{PaymentReadyAt: 100, Deadline: 200}
	apply := func(action wire.TradeCommandAction, actor string, payload TradePayload) error {
		return ApplyRecordedCommand(&trade, &d, wire.SignedTradeCommand{Command: wire.TradeCommand{Action: action, Actor: actor, CommandId: "command"}}, payload, 300)
	}
	if err := apply("paid", "maker", TradePayload{}); err == nil || trade.State != "funded" {
		t.Fatal("seller reported payment")
	}
	if err := apply("paid", taker, TradePayload{}); err == nil || trade.State != "funded" || d.PaymentReport != nil {
		t.Fatal("reported payment without authenticated payment terms")
	}
	trade.State = "cancelling"
	d.Cancellation = &wire.SignedTradeCommand{Command: wire.TradeCommand{Actor: "maker"}}
	d.CancellationState = "payment_sent"
	d.Payout = &Submission{}
	if err := apply("decline", "maker", TradePayload{}); err == nil || d.Cancellation == nil {
		t.Fatal("author declined their own request")
	}
	if err := apply("decline", taker, TradePayload{}); err != nil || trade.State != "payment_sent" || d.Cancellation != nil || d.Payout == nil {
		t.Fatalf("decline lost the prior payment state: %v", err)
	}
	trade.State = "disputed"
	d.Dispute = &wire.SignedTradeCommand{Command: wire.TradeCommand{CommandId: "open"}}
	d.StatementDeadline = 300 + 86400
	d.DisputeTranscript = []string{"first", "second"}
	p := TradePayload{Dispute: "open", ChatDisclosure: "all", ChatIDs: []string{"second", "first"}, Ciphers: []string{strings.Repeat("x", 80)}}
	if err := apply("evidence", taker, p); err == nil || len(d.Evidence) != 0 {
		t.Fatal("evidence changed the frozen transcript")
	}
	p.ChatIDs = d.DisputeTranscript
	if err := apply("evidence", taker, p); err != nil || d.Evidence[taker].Command.CommandId != "command" {
		t.Fatalf("exact evidence not retained: %v", err)
	}
	if err := apply("evidence", taker, p); err == nil {
		t.Fatal("second statement replaced the first")
	}
}

func TestCommitLockedTradeGuardsInProcess(t *testing.T) {
	taker := "taker"
	current := wire.Trade{Id: "71000000-0000-4000-8000-000000000001", State: "matched", Maker: "maker", Taker: &taker, MakerRole: "seller"}
	currentDetails := TradeDetails{
		Generation:      "71000000-0000-4000-8000-000000000002",
		DirectFunding:   wire.DirectFundingTerms{FundingWindow: MinFundingWindow},
		Locks:           []Lock{{Role: "maker_bond"}, {Role: "taker_bond"}},
		MakerBondPaired: true,
	}
	for _, action := range []wire.TradeCommandAction{"funding", "publish"} {
		c := wire.TradeCommand{Action: action, Actor: "maker"}
		if _, _, err := ProposeContribution(current, currentDetails, c, TradePayload{}, 1700000000); err == nil {
			t.Fatal("matched trade accepted a separate contribution")
		}
		if failure := CheckLockedTrade(current, current, currentDetails, c, false, 1700000000); failure.Code != "trade_state" {
			t.Fatalf("commit admitted a separate contribution: %+v", failure)
		}
	}

	// Publication whose observed expiry cannot cover the minimum public timer pauses the offer.
	pubTrade := wire.Trade{Id: current.Id, State: "listed", Maker: "maker", MakerRole: "seller"}
	pubDetails := TradeDetails{Reserve: EscrowReserve, PublicDuration: 3600, LatestMatchAt: 1700003600, DirectFunding: wire.DirectFundingTerms{FundingWindow: DefaultFundingWindow},
		PaymentMethod: "wise", PaymentOptions: []PaymentOption{{Method: "wise", Class: SpeedInstant, Seconds: MinWindow}}}
	if PublicationDeadline(pubDetails, 1700000000, 1700000000+30*86400) != pubDetails.LatestMatchAt {
		t.Fatal("publication fixture must be eligible with a long-lived deposit")
	}
	PutDetails(&pubTrade, pubDetails)
	failure, err := CommitLockedTrade(pubTrade, pubDetails, wire.TradeCommand{Action: "publish", Actor: "maker"}, &pubTrade, time.Unix(1700000100, 0), nil, 1700000000)
	if err != nil || failure.Code != "" || pubTrade.State != "paused" {
		t.Fatalf("insufficient publication coverage must pause offer: %v %+v %s", err, failure, pubTrade.State)
	}

	// RefreshProof is preserved across evidence and blocks rulings built against stale locks.
	disputed := wire.Trade{Id: current.Id, State: "disputed", Maker: "maker", Taker: &taker, MakerRole: "seller"}
	refreshed := TradeDetails{
		Locks:        []Lock{{Role: "maker_bond", Txid: strings.Repeat("b", 64), Vout: 0, Value: 5000}},
		RefreshProof: &DisputeRefreshProof{CommitmentTxid: strings.Repeat("c", 64), RefreshedAt: 1700000050},
	}
	stale := TradeDetails{
		Locks: []Lock{{Role: "maker_bond", Txid: strings.Repeat("a", 64), Vout: 0, Value: 5000}},
	}
	evidenceNext := disputed
	PutDetails(&evidenceNext, stale)
	failure, err = CommitLockedTrade(disputed, refreshed, wire.TradeCommand{Action: "evidence", Actor: "maker"}, &evidenceNext, time.Time{}, nil, 1700000100)
	if err != nil || failure.Code != "" {
		t.Fatalf("evidence refresh preservation failed: %v %+v", err, failure)
	}
	afterEvidence, _ := ReadDetails(evidenceNext)
	if afterEvidence.RefreshProof == nil || afterEvidence.Locks[0].Txid != refreshed.Locks[0].Txid {
		t.Fatalf("expected refreshed locks to survive evidence")
	}

	rulingNext := disputed
	PutDetails(&rulingNext, stale)
	failure, err = CommitLockedTrade(disputed, refreshed, wire.TradeCommand{Action: "ruling", Actor: "arbiter"}, &rulingNext, time.Time{}, nil, 1700000100)
	if err != nil || failure.Code != "revision_changed" {
		t.Fatalf("expected revision_changed on stale ruling locks, got %v %+v", err, failure)
	}
}

func TestSellerChatRequiresPaymentReadiness(t *testing.T) {
	for _, makerRole := range []wire.TradeMakerRole{"buyer", "seller"} {
		peer := "taker"
		trade := wire.Trade{State: "matched", MakerRole: makerRole, Maker: "maker", Taker: &peer}
		d := TradeDetails{Taker: &Participant{Actor: peer}}
		beforePayment := func() {
			t.Helper()
			for _, actor := range []string{"maker", peer, "outsider"} {
				want := Role(trade, actor) == "buyer"
				command := wire.TradeCommand{Action: "chat", Actor: actor, Payload: "{}"}
				failure := CheckLockedTrade(trade, trade, d, command, true, 1)
				if CanWriteTradeChat(trade, d, actor) != want || (failure.Code == "") != want {
					t.Fatalf("maker=%s actor=%s state=%s locks=%d paired=%t want chat=%t", makerRole, actor, trade.State, len(d.Locks), d.MakerBondPaired, want)
				}
			}
		}
		beforePayment()
		d.Locks = []Lock{{Role: "maker_bond"}, {Role: "taker_bond"}}
		beforePayment()
		d.MakerBondPaired = true
		beforePayment()
		trade.State, d.CancellationState = "cancelling", "matched"
		beforePayment()
	}
}

func TestLockedDisputeFundingDeadline(t *testing.T) {
	const deadline int64 = 1800000000
	for _, state := range []wire.TradeState{"matched", "funded", "payment_sent", "cancelling"} {
		trade := wire.Trade{State: state}
		for _, tc := range []struct {
			at, deadline int64
			allowed      bool
		}{
			{deadline - 1, deadline, false}, {deadline, deadline, true}, {deadline + 1, deadline, true}, {deadline, 0, false},
		} {
			failure := CheckLockedTrade(trade, trade, TradeDetails{FundingDeadline: tc.deadline}, wire.TradeCommand{Action: "dispute"}, false, tc.at)
			if (failure.Code == "") != tc.allowed || (!tc.allowed && failure.Code != "dispute_too_early") {
				t.Fatalf("%s at %d, deadline %d: %v", state, tc.at, tc.deadline, failure)
			}
		}
	}
}

func TestDisputeStatementWindowAtCommit(t *testing.T) {
	const opened int64 = 1800000000
	const deadline = opened + 86400
	taker := "taker"
	current := wire.Trade{State: "funded", Maker: "maker", Taker: &taker, MakerRole: "buyer"}
	next := current
	next.State = "disputed"
	d := TradeDetails{
		Maker: Participant{Actor: current.Maker}, Taker: &Participant{Actor: taker},
		Dispute: &wire.SignedTradeCommand{Command: wire.TradeCommand{Action: "dispute", CommandId: "open"}},
	}
	PutDetails(&next, d)
	if failure, err := CommitLockedTrade(current, TradeDetails{}, d.Dispute.Command, &next, time.Time{}, nil, opened); err != nil || failure.Code != "" {
		t.Fatalf("opening failed: %v %v", failure, err)
	}
	d, err := ReadDetails(next)
	if err != nil || d.StatementDeadline != deadline || !StatementsPending(d, deadline-1) || StatementsPending(d, deadline) {
		t.Fatalf("wrong statement window: %d %v", d.StatementDeadline, err)
	}
	if failure, err := CommitLockedTrade(next, d, d.Dispute.Command, &next, time.Time{}, nil, deadline); err != nil || failure.Code != "trade_state" {
		t.Fatalf("opening could restart the clock: %v %v", failure, err)
	}
	check := func(at int64, command wire.TradeCommand, want string) {
		t.Helper()
		if f := CheckLockedTrade(next, next, d, command, false, at); f.Code != want {
			t.Fatalf("%s at %d with %d statements: %v, want %q", command.Action, at, len(d.Evidence), f, want)
		}
	}
	ruling := func(ids []string, noStatementsAt int64) wire.TradeCommand {
		raw, _ := json.Marshal(map[string]any{"reviewed": true, "evidenceIDs": ids, "noStatementsAt": noStatementsAt})
		return wire.TradeCommand{Action: "ruling", Payload: string(raw)}
	}
	check(deadline-1, ruling([]string{}, deadline), "statements_pending")
	check(deadline, ruling([]string{}, deadline), "")
	check(deadline, ruling(nil, deadline), "trade_state")
	check(deadline, ruling([]string{}, deadline-1), "trade_state")
	check(deadline, ruling([]string{}, 0), "trade_state")
	check(deadline, ruling([]string{"invented"}, 0), "trade_state")
	if RulingStatementsValid(d, TradePayload{EvidenceIDs: []string{}, NoStatementsAt: deadline}, deadline) {
		t.Fatal("accepted an unreviewed timeout")
	}
	statement := wire.SignedTradeCommand{Command: wire.TradeCommand{Action: "evidence", CommandId: "first", Actor: "maker"}}
	p := TradePayload{Dispute: "open", ChatDisclosure: "none", Ciphers: []string{strings.Repeat("a", 100)}}
	d.StatementDeadline = 0
	check(deadline, statement.Command, "statement_closed")
	if ApplyRecordedCommand(&next, &d, statement, p, opened) == nil {
		t.Fatal("admitted a statement without a deadline")
	}
	for _, ids := range [][]string{{}, {"first"}, {"first", "second"}} {
		if validStatementRecord(d, TradePayload{Reviewed: true, EvidenceIDs: ids}, deadline) {
			t.Fatal("accepted review without a deadline")
		}
	}
	d.StatementDeadline = deadline
	for _, ids := range [][]string{{""}, {"first", "first"}, {"second", "first"}, {"first", "second", "third"}} {
		if validStatementRecord(d, TradePayload{Reviewed: true, EvidenceIDs: ids}, deadline) {
			t.Fatal("accepted invalid checkpoint evidence IDs")
		}
	}
	check(deadline-1, statement.Command, "")
	check(deadline, statement.Command, "statement_closed")
	if ApplyRecordedCommand(&next, &d, statement, p, deadline) == nil || len(d.Evidence) != 0 {
		t.Fatal("late evidence was admitted")
	}
	if err := ApplyRecordedCommand(&next, &d, statement, p, deadline-1); err != nil {
		t.Fatal(err)
	}
	check(deadline-1, ruling([]string{"first"}, 0), "statements_pending")
	check(deadline, ruling([]string{}, deadline), "trade_state")
	check(deadline, ruling([]string{"first"}, deadline), "trade_state")
	check(deadline, ruling([]string{"first"}, 0), "")
	statement.Command.Actor, statement.Command.CommandId = "outsider", "second"
	if ApplyRecordedCommand(&next, &d, statement, p, deadline-1) == nil {
		t.Fatal("outsider submitted a statement")
	}
	statement.Command.Actor = taker
	if err := ApplyRecordedCommand(&next, &d, statement, p, deadline-1); err != nil {
		t.Fatal(err)
	}
	check(deadline-1, ruling([]string{"first", "second"}, 0), "")
	check(deadline-1, ruling([]string{"second", "first"}, 0), "trade_state")
	check(deadline, ruling([]string{"first"}, 0), "trade_state")
}
