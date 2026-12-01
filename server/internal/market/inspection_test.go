package market

import (
	"arket/server/internal/wire"
	"encoding/json"
	"os/exec"
	"strings"
	"testing"
)

func TestInspectTradeProjectsExactSDKRecordsWithoutPrivatePayloads(t *testing.T) {
	cmd := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", `import {tradeCryptoFixture} from './web/test/trade-fixture.ts';const f=await tradeCryptoFixture('seller');try{f.data.maker.appearance='ab'.repeat(32);f.trade.details=JSON.stringify(f.data);process.stdout.write(JSON.stringify(f.trade));}finally{f.close();}`)
	cmd.Dir = "../../.."
	raw, err := cmd.Output()
	if err != nil {
		t.Fatal("SDK fixture failed")
	}
	var trade wire.Trade
	if err = json.Unmarshal(raw, &trade); err != nil {
		t.Fatal(err)
	}
	d, err := ReadDetails(trade)
	if err != nil {
		t.Fatal(err)
	}
	original, _ := ParsePSBT(d.Payout.SignedArkTx)
	d.Bitcoin = &BitcoinSettlement{Parent: "private-bitcoin-payload"}
	d.Preparation = &PayoutPreparation{Response: json.RawMessage(`{"secret":"private-provider-payload"}`)}
	d.Maker.Chat = "private-chat-key"
	evidence := *d.ReleaseConsent
	evidence.Command.Payload = `{"ciphers":["private-evidence-cipher"]}`
	d.Evidence = map[string]wire.SignedTradeCommand{evidence.Command.Actor: evidence}
	d.Funding = map[string]Funding{d.Maker.Actor: {Operation: strings.Repeat("f", 64), Locks: []Lock{{Role: "maker_bond", Txid: strings.Repeat("e", 64), Value: 5000}}}}
	PutDetails(&trade, d)
	projection := InspectTrade(trade)
	encoded, _ := json.Marshal(projection)
	for _, secret := range []string{"private-bitcoin-payload", "private-provider-payload", "private-chat-key", "private-evidence-cipher", d.Payout.SignedArkTx} {
		if strings.Contains(string(encoded), secret) {
			t.Fatal("private or executable payload leaked into inspector")
		}
	}
	if !projection.CurrentPolicy || !projection.DetailsAvailable || len(projection.Participants) != 4 || projection.Participants[0].Role != "seller" || projection.Participants[0].Appearance == nil {
		t.Fatal("participant role/appearance missing")
	}
	if len(projection.Escrows) != 4 || projection.Escrows[3].Recorded || projection.Escrows[2].ValueSats != "100000" {
		t.Fatal("proposed/recorded funds conflated")
	}
	if projection.MakerBondSats == nil || *projection.MakerBondSats != "5000" {
		t.Fatal("current bond terms missing")
	}
	if len(projection.Transactions) != 2 || projection.Transactions[1].Txid != original.UnsignedTx.TxHash().String() || !projection.Transactions[1].Decoded || projection.Transactions[1].SignatureFields == 0 {
		t.Fatal("SDK transaction/signature references missing")
	}
	if len(projection.Signatures) != 2 || !projection.Signatures[0].Verified || projection.Signatures[1].Verified {
		t.Fatal("changed signed command must remain visible and unverified")
	}
	// Inspection of unsupported records does not apply current fees or authorize
	// their execution. Their actual recorded amounts stay intact.
	trade.PolicyId = "retained-unsupported-policy"
	d.Locks[0].Value = 10000
	PutDetails(&trade, d)
	retained := InspectTrade(trade)
	if retained.CurrentPolicy || retained.MakerBondSats != nil || retained.MakerFeeSats != nil || retained.Escrows[0].ValueSats != "10000" {
		t.Fatal("retained signed funds were repriced")
	}
	malformed := "not-json"
	trade.Details = &malformed
	if InspectTrade(trade).DetailsAvailable {
		t.Fatal("malformed records must remain unknown")
	}
}
