package store

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func listedSale(t *testing.T) (*Store, wire.Trade, market.TradeDetails, string) {
	t.Helper()
	s, trade, d, saleID := automaticReturnFixture(t, t.Context())
	trade.State, trade.Taker = "listed", nil
	d.Outcome, d.Generation, d.EarlyCancellation, d.Taker = "", trade.Id, nil, nil
	d.PublicUntil, d.LatestMatchAt = time.Now().Unix()+600, time.Now().Unix()+900
	d.OfflinePairing = &market.OfflinePairing{LimitSats: "110000"}
	d.Locks = []market.Lock{{Role: "maker_bond", Txid: d.Locks[1].Txid}}
	market.PutDetails(&trade, d)
	if _, err := s.Pool.Exec(t.Context(), `UPDATE arket_v1.trades SET state='listed',taker=NULL,details=$2 WHERE id=$1`, trade.Id, trade.Details); err != nil {
		t.Fatal(err)
	}
	return s, trade, d, saleID
}

func saleGrant(id string) market.OfflineGrant {
	return market.OfflineGrant{SalePublication: []byte("separate parent"), PendingProof: "private lookup",
		Consent: wire.SignedTradeCommand{Command: wire.TradeCommand{Payload: `{"saleTxid":"` + id + `"}`}}}
}

// The market tests cover the signatures. Exercise the private registration,
// exact replay and winning match against a single locked offer here.
func TestSaleActivationIsPrivateAndOneTime(t *testing.T) {
	ctx := t.Context()
	s, trade, d, saleID := listedSale(t)
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	tx, err := s.Pool.Begin(ctx)
	check(err)
	defer tx.Rollback(ctx)
	check(reserveOfflinePairing(ctx, tx, trade, &WriterPreparation{Command: wire.WriterCommand{OperationId: d.Locks[0].Txid}}))
	check(tx.Commit(ctx))

	listed, pending, err := s.MatchOffer(ctx, trade.Id)
	check(err)
	if !pending.Pending || pending.Txid != "" {
		t.Fatal("dormant listing has an approved sale")
	}
	claim := func(source market.SaleSource, commit bool) (*market.OfflineGrant, error) {
		t.Helper()
		tx, err := s.Pool.Begin(ctx)
		check(err)
		defer tx.Rollback(ctx)
		grant, err := claimOfflinePairing(ctx, tx, listed, d, source)
		if commit && err == nil {
			check(tx.Commit(ctx))
		}
		return grant, err
	}
	if grant, err := claim(pending, false); grant != nil || err != nil {
		t.Fatalf("a dormant sale must still allow a manual match: %v", err)
	}

	grant := saleGrant(saleID)
	payload, err := json.Marshal(map[string]any{"generation": d.Generation, "locks": d.Locks, "offlineGrant": grant})
	check(err)
	cmd := wire.TradeCommand{Actor: listed.Maker, TradeId: listed.Id, ExpectedRevision: listed.Revision,
		Action: "activate_sale", CommandId: trade.Id + "-activate", Payload: string(payload)}
	apply := func(command wire.TradeCommand, code string) Result {
		t.Helper()
		r, err := s.ApplyTrade(ctx, command, listed, nil, time.Time{}, nil)
		check(err)
		if code == "" {
			if r.Status != 200 {
				t.Fatalf("activation failed: %s", r.Body)
			}
		} else {
			var failure wire.Failure
			check(json.Unmarshal(r.Body, &failure))
			if r.Status != 409 || failure.Code != code {
				t.Fatalf("expected %s, got %s", code, r.Body)
			}
		}
		return r
	}
	receipt := apply(cmd, "")
	if bytes.Contains(receipt.Body, []byte(saleID)) || bytes.Contains(receipt.Body, []byte(grant.PendingProof)) {
		t.Fatal("private approval leaked into the receipt")
	}
	conflict := cmd
	conflict.Payload += " "
	apply(conflict, "command_reused")
	conflict.CommandId += "-replacement"
	apply(conflict, "sale_already_approved")
	got, active, err := s.MatchOffer(ctx, trade.Id)
	check(err)
	if got.Revision != listed.Revision || *got.Details != *listed.Details || active.Pending || active.Txid != saleID {
		t.Fatal("activation changed the listing or failed to bind the exact sale")
	}
	var published bool
	check(s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM arket_v1.events WHERE trade_id=$1)
		OR EXISTS (SELECT FROM arket_v1.standing_window_trades WHERE trade_id=$1)`, trade.Id).Scan(&published))
	if published {
		t.Fatal("private approval published a change or opened standing")
	}
	if _, err := claim(pending, false); err != ErrSaleActivated {
		t.Fatalf("match missed activation during observation: %v", err)
	}
	if _, err := claim(market.SaleSource{}, false); err == nil {
		t.Fatal("accepted a snapshot of the publication change for a separate sale")
	}
	claimed, err := claim(active, true)
	check(err)
	if claimed == nil || claimed.PendingProof != grant.PendingProof {
		t.Fatal("winning take lost its exact authorization")
	}
	if replay := apply(cmd, ""); !bytes.Equal(receipt.Body, replay.Body) {
		t.Fatal("command retry lost its receipt after the grant was consumed")
	}
	if _, err := claim(active, false); err == nil {
		t.Fatal("receipt replay recreated a consumed grant")
	}
}

func TestSaleCanReactivateOnlyAfterObservedSiblingSpend(t *testing.T) {
	for _, name := range []string{"separate", "bundled", "shared", "joint return"} {
		t.Run(name, func(t *testing.T) {
			ctx := t.Context()
			s, offer, d, saleID := listedSale(t)
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			exec := func(query string, args ...any) {
				t.Helper()
				_, err := s.Pool.Exec(ctx, query, args...)
				check(err)
			}
			bond := d.Locks[0].Txid
			shared := func(id string) market.OfflineGrant {
				g := saleGrant(id)
				g.Consent.Command.Payload = `{"saleTxid":"` + id + `","shared":{"vout":1,"value":110330,"owner":"` +
					strings.Repeat("4", 64) + `","permit":"` + strings.Repeat("5", 128) + `"}}`
				return g
			}
			old, point := saleGrant(saleID), saleID+":0"
			same := old
			switch name {
			case "bundled":
				old, same, point = saleGrant(""), shared(bond), bond+":1"
				old.SalePublication = nil
			case "shared", "joint return":
				old, same, point = shared(saleID), shared(saleID), saleID+":1"
			}
			tx, err := s.Pool.Begin(ctx)
			check(err)
			defer tx.Rollback(ctx)
			check(reserveOfflinePairing(ctx, tx, offer, &WriterPreparation{Command: wire.WriterCommand{OperationId: bond}, OfflineGrant: &old}))
			check(tx.Commit(ctx))
			listed, source, err := s.MatchOffer(ctx, offer.Id)
			check(err)
			assertStatus := func(spentBy string, expected ...market.OfflineGrant) {
				t.Helper()
				status, err := s.SaleApprovalStatus(ctx, []string{listed.Maker}, listed.Id, bond)
				check(err)
				if status.Pending != (spentBy != "") || status.SpentBy != spentBy || status.Trade.Revision != listed.Revision ||
					(status.SpentConsent != nil) != status.Pending || status.SpentConsent != nil && status.SpentConsent.Command.Payload != expected[0].Consent.Command.Payload {
					t.Fatal("incorrect private reactivation status")
				}
			}
			assertStatus("") // An unobserved spend or personal payment never reopens the grant.
			reserve := func(id, point, op string) {
				exec(`INSERT INTO arket_v1.trades(id,state,maker_role,maker,taker,principal_sats,fiat_currency,fiat_minor,policy_id,fixture)
					VALUES ($1,'matched','seller','other','peer',100000,'USD',10000,$2,true)`, id, market.PolicyID)
				exec(`INSERT INTO arket_v1.trade_bitcoin_inputs VALUES ($1,$2,$2,$3)`, point, id, op)
			}
			observe := func(id, generation, op string, paired bool) {
				var other wire.Trade
				market.PutDetails(&other, market.TradeDetails{Generation: generation, MakerBondPaired: paired,
					OfflinePairing: &market.OfflinePairing{LimitSats: "110000", Operation: op}})
				exec(`UPDATE arket_v1.trades SET details=$2 WHERE id=$1`, id, other.Details)
			}
			next := fmt.Sprintf("%x", sha256.Sum256([]byte(offer.Id+"-replacement")))
			apply := func(id, spentBy string, replacement market.OfflineGrant, want int) {
				t.Helper()
				payload, err := json.Marshal(map[string]any{"generation": d.Generation, "locks": d.Locks, "offlineGrant": replacement, "spentBy": spentBy})
				check(err)
				cmd := wire.TradeCommand{Actor: listed.Maker, TradeId: listed.Id, ExpectedRevision: listed.Revision,
					Action: "activate_sale", CommandId: offer.Id + id, Payload: string(payload)}
				r, err := s.ApplyTrade(ctx, cmd, listed, nil, time.Time{}, nil)
				check(err)
				if bytes.Contains(r.Body, []byte("sale_input_reserved")) != (id == "same" || id == "recycle") {
					t.Fatal("only a confirmed conflicting input permits a different selection")
				}
				if r.Status != want || bytes.Contains(r.Body, []byte("private lookup")) || bytes.Contains(r.Body, []byte(next)) {
					t.Fatalf("activation returned %d, want %d, or exposed private data", r.Status, want)
				}
			}
			sibling, operation := offer.Id+"-other", strings.Repeat("1", 64)
			reserve(sibling, point, operation)
			observe(sibling, sibling, operation, false)
			assertStatus("")
			apply("pending", operation, saleGrant(next), 409)
			observe(sibling, sibling+"-retired", operation, true)
			assertStatus("")
			observe(sibling, sibling, "", true)
			assertStatus("")
			if name == "joint return" {
				returned := func(publication, op string) {
					var other wire.Trade
					cmd := wire.TradeCommand{TradeId: sibling, Action: "match", Payload: `{"operation":"` + op + `"}`}
					market.PutDetails(&other, market.TradeDetails{
						Generation: sibling, Outcome: "withdrawal", Locks: []market.Lock{{Role: "maker_bond", Txid: publication}},
						OfflinePairing: &market.OfflinePairing{Joint: true, LimitSats: "110000"},
						JointReturn:    &market.JointReturn{Take: wire.SignedTradeCommand{Command: cmd}},
					})
					exec(`UPDATE arket_v1.trades SET state='withdrawn',taker=NULL,details=$2 WHERE id=$1`, sibling, other.Details)
				}
				returned(bond, operation)
				assertStatus("")
				returned(saleID, next)
				assertStatus("")
				returned(saleID, operation)
			} else {
				observe(sibling, sibling, operation, true)
			}
			assertStatus(operation, old)
			apply("wrong", next, saleGrant(next), 409)
			apply("same", operation, same, 409)
			_, retained, err := s.MatchOffer(ctx, offer.Id)
			check(err)
			if retained != source {
				t.Fatal("a refused replacement lost the existing grant")
			}
			apply("replacement", operation, saleGrant(next), 200)
			assertStatus("")
			apply("replacement", operation, saleGrant(next), 200) // Lost reply.
			apply("stale", operation, saleGrant(strings.Repeat("3", 64)), 409)
			// After the replacement is itself consumed, even a correct
			// predecessor cannot authorize a return to the first spent grant.
			another, second := offer.Id+"-second", strings.Repeat("6", 64)
			reserve(another, next+":0", second)
			observe(another, another, second, true)
			assertStatus(second, saleGrant(next))
			apply("recycle", second, same, 409)
			tx, err = s.Pool.Begin(ctx)
			check(err)
			defer tx.Rollback(ctx)
			if _, err := claimOfflinePairing(ctx, tx, listed, d, source); err != ErrSaleActivated {
				t.Fatalf("a concurrent match must refresh its stale sale: %v", err)
			}
			check(tx.Rollback(ctx))
			fresh, active, err := s.MatchOffer(ctx, offer.Id)
			check(err)
			if active.Txid != next || *listed.Details != *fresh.Details || listed.Revision != fresh.Revision {
				t.Fatal("replacement changed the listing or lost its private grant")
			}
		})
	}
}
