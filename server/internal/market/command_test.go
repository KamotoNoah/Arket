package market

import (
	"arket/server/internal/wire"
	"encoding/json"
	"os"
	"testing"
)

func TestSignedTradePayloadShape(t *testing.T) {
	for _, valid := range []string{`{}`, `{"count":1,"blinded":"a"}`, ` {"directFunding":{"fundingWindow":10800}} `} {
		if _, err := DecodeTradePayload(valid); err != nil {
			t.Fatalf("rejected payload %s", valid)
		}
	}
	for _, invalid := range []string{`null`, `{} {}`, `{}?`, `[]`, `{"extra":true}`, `{"directFunding":{"fundingWindow":10800,"extra":false}}`, `{"locks":[{"extra":1}]}`} {
		if _, err := DecodeTradePayload(invalid); err == nil {
			t.Fatalf("accepted payload %s", invalid)
		}
	}
}

func TestOfferResumeAtExpiry(t *testing.T) {
	const generation = "aaaaaaaa-0000-4000-8000-000000000000"
	trade := wire.Trade{Id: "offer", Maker: "maker", State: "paused", Revision: "2"}
	details := TradeDetails{Generation: generation, PublicUntil: 100, Locks: []Lock{{Role: "maker_bond"}}}
	command := wire.TradeCommand{TradeId: trade.Id, Actor: trade.Maker, ExpectedRevision: trade.Revision, Action: "resume"}
	if next, ok := OfferAvailability(trade, details, command, generation, 99); !ok || next != "listed" {
		t.Fatal("current paused offer could not resume before expiry")
	}
	if _, ok := OfferAvailability(trade, details, command, generation, 100); ok {
		t.Fatal("offer could resume at its expiry")
	}
}

func TestDiscardDraftRetainsDeposits(t *testing.T) {
	trade := wire.Trade{Maker: "maker", State: "draft"}
	details := TradeDetails{Generation: "current"}
	command := wire.TradeCommand{Actor: trade.Maker, Action: "discard"}
	if !CanDiscardDraft(trade, details, command, details.Generation) || CanDiscardDraft(trade, details, command, "stale") {
		t.Fatal("discard did not bind the current draft generation")
	}
	details.DiscardedAt = 1
	if CanDiscardDraft(trade, details, command, details.Generation) {
		t.Fatal("already discarded draft could be discarded again")
	}
	details.DiscardedAt = 0
	details.Locks = []Lock{{Role: "maker_bond"}}
	if CanDiscardDraft(trade, details, command, details.Generation) {
		t.Fatal("funded draft could be discarded")
	}
}

func TestSharedVector(t *testing.T) {
	var v struct {
		Command      wire.TradeCommand
		UTF8         string
		SHA256       string
		Signature    string
		CommandText  struct{ Payload, SHA256 string }                        `json:"command_text"`
		SessionActor struct{ Nonce, Session, Actor, UTF8, Signature string } `json:"session_actor"`
		Writer       struct {
			Command               wire.WriterCommand
			UTF8                  string
			CoordinationSignature string `json:"coordination_signature"`
			DeviceSignature       string `json:"device_signature"`
			ActorSignature        string `json:"actor_signature"`
		} `json:"writer"`
	}
	b, err := os.ReadFile("../../../api/vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	textCommand := v.Command
	textCommand.Payload = v.CommandText.Payload
	if TradeDigest(textCommand) != v.CommandText.SHA256 {
		t.Fatal("command text encoding differs")
	}
	if string(v.Command.Network) != Network {
		if ValidateTradeCommand(v.Command) || ValidateWriter(v.Writer.Command) == nil {
			t.Fatal("accepted the shared vector from another deployment")
		}
		g := v.SessionActor
		if Verify(g.Actor, g.Signature, SessionActorBytes(g.Nonce, g.Session, g.Actor)) {
			t.Fatal("accepted a session proof from another deployment")
		}
		return
	}
	if !ValidateTradeCommand(v.Command) {
		t.Fatal("invalid current trade command")
	}
	if string(TradeCommandBytes(v.Command)) != v.UTF8 || TradeDigest(v.Command) != v.SHA256 {
		t.Fatal("canonical bytes differ across languages")
	}
	if !Verify(v.Command.Actor, v.Signature, TradeCommandBytes(v.Command)) {
		t.Fatal("signature does not verify")
	}
	g := v.SessionActor
	if string(SessionActorBytes(g.Nonce, g.Session, g.Actor)) != g.UTF8 || !Verify(g.Actor, g.Signature, SessionActorBytes(g.Nonce, g.Session, g.Actor)) || Verify(g.Actor, g.Signature, SessionActorBytes(g.Nonce, "changed", g.Actor)) {
		t.Fatal("session grant does not bind its browser in shared canonical bytes")
	}
	v.Command.Payload = `{ "changed": true }`
	w := v.Writer
	if ValidateWriter(w.Command) != nil || string(WriterBytes(w.Command)) != w.UTF8 || !Verify(w.Command.Key, w.CoordinationSignature, WriterBytes(w.Command)) || !Verify(w.Command.Device, w.DeviceSignature, WriterBytes(w.Command)) ||
		w.Command.Scope == nil || !Verify(w.Command.Scope.Actor, w.ActorSignature, WriterBytes(w.Command)) {
		t.Fatal("shared writer bytes differ")
	}
	generation := w.Command.Scope.Generation
	w.Command.Scope.Generation = "00000001-0000-4000-8000-000000000004"
	if Verify(w.Command.Scope.Actor, w.ActorSignature, WriterBytes(w.Command)) {
		t.Fatal("writer signature accepted another generation")
	}
	w.Command.Scope.Generation = generation
	w.Command.ExpectedFence = "18"
	if Verify(w.Command.Device, w.DeviceSignature, WriterBytes(w.Command)) {
		t.Fatal("writer signature accepted another fence")
	}
	if Verify(v.Command.Actor, v.Signature, TradeCommandBytes(v.Command)) {
		t.Fatal("altered intent verified")
	}
}
func TestMoney(t *testing.T) {
	for _, value := range []string{"-1", "01", "1.0", "1e3", "9223372036854775808", "9000000000000000000"} {
		if _, err := Decimal(value); err == nil {
			t.Fatalf("accepted %s", value)
		}
	}
	for _, sats := range []int64{-1, 0, 14_999, 5_000_001, 1 << 62} {
		if _, _, err := Fees(sats); err == nil {
			t.Fatalf("accepted principal %d", sats)
		}
	}
	m, k, err := Fees(100_001)
	if err != nil || m != 501 || k != 1001 {
		t.Fatal("fees must round up in integer sats", m, k, err)
	}
	if m, k, err := Fees(MinPrincipal); err != nil || m+k != 330 {
		t.Fatal("the minimum principal keeps the coordinator output at dust", m, k, err)
	}
	if _, _, err := Fees(MinPrincipal - 1); err == nil {
		t.Fatal("a principal whose fee output would be sub-dust is refused")
	}
}

// Regression: the completion payout pays the coordinator one output of
// maker + taker fee. The Ark provider refused a 16,881-sat trade's settlement
// with AMOUNT_TOO_LOW (254 < 330), stranding it in `releasing`. No accepted
// principal may produce a sub-dust coordinator output.
func TestCoordinatorFeeOutputNeverFallsBelowDust(t *testing.T) {
	const dust = int64(330)
	if _, _, err := Fees(MinPrincipal - 1); err == nil {
		t.Fatal("a principal whose coordinator output would be sub-dust is accepted")
	}
	for sats := MinPrincipal; sats <= 5_000_000; sats += 1_977 {
		maker, taker, err := Fees(sats)
		if err != nil || maker <= 0 || taker <= 0 || maker+taker < dust {
			t.Fatalf("principal %d: maker %d taker %d err %v", sats, maker, taker, err)
		}
	}
}
