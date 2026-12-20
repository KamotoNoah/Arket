package market

import (
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"encoding/json"
	"strings"
	"testing"
)

func TestInspectTradeProjectsExactSDKRecordsWithoutPrivatePayloads(t *testing.T) {
	walletfixture.RequireNode(t)
	cmd := walletfixture.Command(t.Context(), `import {paidTradeFixture} from './web/test/trade-fixture.ts';const f=await paidTradeFixture('seller');try{f.data.maker.appearance='ab'.repeat(32);f.trade.details=JSON.stringify(f.data);process.stdout.write(JSON.stringify(f.trade));}finally{f.close();}`)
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
	if !projection.DetailsAvailable || len(projection.Participants) != 4 || projection.Participants[0].Role != "seller" || projection.Participants[0].Appearance == nil {
		t.Fatal("participant role/appearance missing")
	}
	if len(projection.Escrows) != 3 || projection.Escrows[2].Recorded || projection.Escrows[0].ValueSats != "105000" {
		t.Fatal("proposed/recorded funds conflated")
	}
	if projection.MakerBondSats == nil || *projection.MakerBondSats != "5000" {
		t.Fatal("current bond terms missing")
	}
	if len(projection.Transactions) != 2 || projection.Transactions[1].Txid != original.UnsignedTx.TxHash().String() || !projection.Transactions[1].Decoded || projection.Transactions[1].SignatureFields == 0 {
		t.Fatal("SDK transaction/signature references missing")
	}
	if len(projection.Signatures) != 3 || projection.Signatures[0].Action != "paid" || !projection.Signatures[0].Verified ||
		!projection.Signatures[1].Verified || projection.Signatures[2].Verified {
		t.Fatal("changed signed command must remain visible and unverified")
	}
	trade.PolicyId = "unknown"
	if other := InspectTrade(trade); other.DetailsAvailable || len(other.Escrows) != 0 || other.MakerFeeSats != nil {
		t.Fatal("decoded a trade outside the signed policy")
	}
	trade.PolicyId = PolicyID
	malformed := "not-json"
	trade.Details = &malformed
	if InspectTrade(trade).DetailsAvailable {
		t.Fatal("malformed records must remain unknown")
	}
}
