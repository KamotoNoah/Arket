package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fiatjaf.com/nostr"
	"io"
	"slices"
	"strings"
	"time"
)

// The envelope is a transport capability, never financial authorization.
// Exact actor commands, recovery receipts and execution stay in their owners.
func decodeService(payload string, out any) *applicationError {
	d := json.NewDecoder(strings.NewReader(payload))
	d.DisallowUnknownFields()
	if len(payload) > serviceInputBytes || d.Decode(out) != nil || d.Decode(new(any)) != io.EOF {
		return &applicationError{400, "invalid_input", "Invalid service input."}
	}
	return nil
}
func serviceDigest(value string) string { return serviceDigestBytes([]byte(value)) }
func serviceDigestBytes(value []byte) string {
	h := sha256.Sum256(value)
	return hex.EncodeToString(h[:])
}
func serviceRequestDigest(in wire.ServiceRequestHeader) string {
	session := ""
	if in.Session != nil {
		session = *in.Session
	}
	encoded, _ := json.Marshal([]any{in.Protocol, in.Network, in.Service, in.Id, in.Operation, in.Digest, in.Reply, in.Expires, serviceDigest(session)})
	return serviceDigestBytes(encoded)
}
func channelSessionBytes(nonce, actor, channel string) []byte {
	b, _ := json.Marshal([]string{"arket.session-channel.v1", market.Network, market.Coordinator, nonce, actor, channel})
	return b
}
func validServiceHeader(in wire.ServiceRequestHeader, author, service nostr.PubKey) bool {
	now := time.Now().Unix()
	if in.Protocol != "arket.service.v1" || in.Network != market.Network || in.Service != service.Hex() || in.Reply != author.Hex() ||
		!market.ValidID(in.Id) || !market.ValidKey(in.Digest) || in.Expires < now || in.Expires > now+120 {
		return false
	}
	switch in.Operation {
	case "notices":
		return in.Session == nil
	case "configuration", "rates", "challenge", "authenticate", "authorize", "snapshot", "listing", "trade", "command", "take", "receipt", "writer", "execute", "chat", "case_chat", "changes", "telegram", "web_push", "admin", "arbiter":
	default:
		return false
	}
	return true
}

func requiresObserverSession(op wire.ServiceRequestHeaderOperation) bool {
	switch op {
	case "configuration", "rates", "challenge", "authenticate", "writer", "execute", "arbiter", "admin", "receipt", "notices":
		return false
	default:
		return true
	}
}

func (a *API) serviceCall(ctx context.Context, in wire.ServiceRequestHeader, input serviceInput, author nostr.PubKey, service nostr.PubKey) (out wire.ServiceResponse) {
	out = wire.ServiceResponse{Protocol: "arket.service.v1", Network: market.Network, Service: service.Hex(), Id: in.Id, Operation: string(in.Operation), Digest: serviceRequestDigest(in), Status: 400, Payload: `{"code":"invalid_envelope","message":"Invalid service request."}`}
	if !validServiceHeader(in, author, service) {
		return
	}
	var session authSession
	var failure *applicationError
	started := time.Now()
	metadata := &requestMetadata{}
	defer func() {
		if failure != nil {
			metadata.code = failure.Code
		}
		a.requestLogs.addEntry(string(in.Operation), "NOSTR", out.Status, started, metadata)
	}()
	respond := func(v any) {
		raw, e := json.Marshal(v)
		if e != nil {
			failure = internalError(e)
			return
		}
		out.Status = 200
		out.Payload = string(raw)
	}
	result := func(r applicationResult, e *applicationError) {
		failure = e
		out.Status = r.Status
		out.Payload = string(r.Body)
		if r.Recovery.Signature != "" {
			out.Recovery = &r.Recovery.Signature
		}
		if r.Timing != nil {
			out.Timing = &r.Timing
		}
		if r.TimingReceipt != "" {
			out.TimingReceipt = &r.TimingReceipt
		}
		if r.Replayed {
			out.Replayed = &r.Replayed
		}
		if r.UnknownTiming {
			out.UnknownTiming = &r.UnknownTiming
		}
	}
	// A session token is bound to this sealed author, not a public claimed key.
	if requiresObserverSession(in.Operation) {
		token := ""
		if in.Session != nil {
			token = *in.Session
		}
		session, failure = a.sessionCall(ctx, token+author.Hex())
	}
	if failure == nil {
		metadata.actor = session.Actor
		if ctx.Err() != nil || in.Expires < time.Now().Unix() {
			return
		}
		payload, ok := input.open(in.Digest)
		if !ok {
			return
		}
		switch in.Operation {
		case "configuration":
			respond(a.walletNetworkCall())
		case "rates":
			var p struct {
				Currency string `json:"currency"`
			}
			if failure = decodeService(payload, &p); failure == nil {
				v, e := a.exchangeRateCall(ctx, p.Currency)
				failure = e
				if e == nil {
					respond(v)
				}
			}
		case "challenge":
			v, e := a.challengeCall(ctx)
			failure = e
			if e == nil {
				respond(v)
			}
		case "authenticate":
			var proof wire.SessionProof
			if failure = decodeService(payload, &proof); failure != nil {
				break
			}
			v, e := a.openSessionCall(ctx, proof, author.Hex())
			failure = e
			if e == nil {
				respond(v)
			}
		case "web_push":
			v, e := a.webPushCall(ctx, in.Service, author.Hex(), session.Actor, payload)
			failure = e
			if e == nil {
				respond(v)
			}
		case "telegram":
			v, e := a.telegramCall(ctx, in.Service, author.Hex(), session.Actor, payload)
			failure = e
			if e == nil {
				respond(v)
			}
		case "authorize":
			var proof wire.SessionProof
			if failure = decodeService(payload, &proof); failure == nil {
				failure = a.authorizeActorCall(ctx, session, proof)
				if failure == nil {
					out.Status = 204
					out.Payload = "null"
				}
			}
		case "snapshot":
			var p snapshotInput
			if failure = decodeService(payload, &p); failure == nil {
				v, e := a.snapshotCall(ctx, session, p)
				failure = e
				if e == nil {
					respond(v)
				}
			}
		case "case_chat":
			v, e := a.caseChatCall(ctx, session, payload)
			failure = e
			if e == nil {
				respond(v)
			}
		case "listing", "trade", "chat":
			var p struct {
				wire.TradeDetailRequest
				After         string                         `json:"after"`
				All           bool                           `json:"all"`
				StandingActor string                         `json:"standing_actor"`
				Standing      *market.StandingWindowEnvelope `json:"standing_window"`
			}
			if failure = decodeService(payload, &p); failure != nil {
				break
			}
			if p.SaleBond != nil {
				if in.Operation != "trade" || p.Summary != nil || p.MatchReceipts != nil || p.RenewalProgress != nil || p.WithdrawalProgress != nil ||
					p.StandingActor != "" || p.Standing != nil || p.After != "" || p.All {
					failure = &applicationError{400, "invalid_input", "Request sale approval status separately."}
					break
				}
				v, e := a.saleApprovalCall(ctx, session, p.Id, *p.SaleBond)
				failure = e
				if e == nil {
					respond(v)
				}
				break
			}
			switch in.Operation {
			case "listing":
				v, e := a.listingCall(ctx, p.Id)
				failure = e
				if e == nil {
					respond(v)
				}
			case "trade":
				if p.StandingActor != "" {
					if a.Service == nil || p.Standing == nil || !slices.Contains(session.Actors, p.StandingActor) {
						failure = &applicationError{403, "trade_participant", "Reputation is private to the authorized trade persona."}
						break
					}
					proof, err := market.OpenStandingWindowProof(*p.Standing, a.Service.secret, p.Id, p.StandingActor)
					if err != nil || proof.Purpose != "join" {
						failure = &applicationError{403, "standing_admission", "The private reputation proof is invalid."}
						break
					}
					v, err := a.Store.StandingStatus(ctx, p.Id, p.StandingActor, proof.Key)
					if err != nil {
						failure = internalError(err)
					} else {
						respond(v)
					}
					break
				}
				summary := p.Summary != nil && *p.Summary
				progress := p.WithdrawalProgress != nil && *p.WithdrawalProgress
				renewal := p.RenewalProgress != nil && *p.RenewalProgress
				v, e := a.tradeCall(ctx, session, p.Id, summary && !progress && !renewal)
				failure = e
				if e == nil && progress && (v.State == "withdrawing" || v.State == "refunding") {
					d, err := market.ReadDetails(v)
					if err == nil {
						v, err = a.advanceSavedReturn(ctx, v, d, session.Actors)
					}
					if err != nil {
						failure = internalError(err)
					}
				}
				if failure == nil && renewal {
					d, err := market.ReadDetails(v)
					quiet := market.QuietEscrow(v, d)
					if err == nil && (d.Dispute != nil || quiet) {
						if approval, ok := market.CurrentEscrowRenewal(d); ok &&
							(quiet || v.State == "disputed" && d.Executor == "" || market.AcceptedRulingRenewal(v, d, approval.Consent.Command.Actor)) {
							if slices.Contains(session.Actors, approval.Consent.Command.Actor) {
								v, _, err = a.reviewEscrowFunding(ctx, v, d)
							} else if approval.Refresh.FeeSats > 0 {
								// The peer can replace a stopped approval without access to
								// the sponsor's private receipt or starting its registration.
								var attempt *store.RefreshAttempt
								attempt, err = a.Store.DisputeRefreshAttempt(ctx, v, d)
								if err == nil && attempt != nil && attempt.Stopped {
									failure = &applicationError{409, "renewal_fee_changed", sponsoredRenewalStopped}
								}
							}
						}
					}
					if err != nil {
						failure = internalError(err)
					}
				}
				if failure == nil && summary && progress {
					d, err := market.ReadDetails(v)
					if err == nil {
						v, err = market.TradeSummary(v, d)
					}
					if err != nil {
						failure = internalError(err)
					}
				}
				if failure == nil {
					respond(v)
					if out.Status == 200 && v.Details != nil && p.MatchReceipts != nil && len(*p.MatchReceipts) > 0 {
						out.MatchReceipt = a.tradeDetailMatchReceipt(ctx, session, v, *p.MatchReceipts)
					}
				}
			case "chat":
				v, e := a.tradeChatCall(ctx, session, p.Id, p.All, p.After)
				failure = e
				if e == nil {
					respond(v)
				}
			}
		case "command":
			var p wire.SignedTradeCommand
			if failure = decodeService(payload, &p); failure == nil {
				if input.expanded != 0 && !compressedTradeAction(p.Command.Action) {
					return
				}
				r, e := a.applyTradeCall(ctx, session, p)
				if e == nil || e.Code != "trade_signature" {
					metadata.actor = p.Command.Actor
					metadata.trade = p.Command.TradeId
					metadata.action = string(p.Command.Action)
				}
				result(r, e)
			}
		case "take":
			var p wire.TakeRequest
			if failure = decodeService(payload, &p); failure == nil {
				if input.expanded != 0 && (p.Signed.Command.Action != "match" || p.Phase != "prepare" && p.Phase != "return") {
					return
				}
				v, e := a.directTakeCall(ctx, session, p)
				failure = e
				if e == nil {
					respond(v)
				}
			}
		case "receipt":
			var p wire.SignedTradeCommand
			if failure = decodeService(payload, &p); failure != nil {
				break
			}
			if _, ok := a.tradeAuthorization(authSession{}, p); !ok {
				token := ""
				if in.Session != nil {
					token = *in.Session
				}
				session, failure = a.sessionCall(ctx, token+author.Hex())
				if failure != nil {
					break
				}
			}
			r, e := a.commandReceiptCall(ctx, session, p)
			result(r, e)
		case "writer":
			var p wire.SignedWriterCommand
			if failure = decodeService(payload, &p); failure == nil {
				r, e := a.writerCall(ctx, p)
				if e == nil {
					metadata.actor = p.Command.Key
					metadata.action = string(p.Command.Action)
					if p.Command.Scope != nil {
						metadata.trade = p.Command.Scope.TradeId
					}
				}
				result(r, e)
			}
		case "execute":
			var p wire.WriterExecution
			if failure = decodeService(payload, &p); failure == nil {
				r, e := a.executeWriterCall(ctx, p)
				if e == nil {
					metadata.actor = p.Authorization.Command.Key
					metadata.action = string(p.Authorization.Command.Action)
					if p.Authorization.Command.Scope != nil {
						metadata.trade = p.Authorization.Command.Scope.TradeId
					}
				}
				result(r, e)
			}
		case "arbiter":
			var p wire.SignedTradeCommand
			if failure = decodeService(payload, &p); failure == nil {
				r, e := a.arbiterCall(ctx, p)
				if e == nil || e.Code != "arbiter_signature" && e.Code != "trade_signature" {
					metadata.actor = p.Command.Actor
					metadata.trade = p.Command.TradeId
					metadata.action = string(p.Command.Action)
				}
				result(r, e)
			}
		case "admin":
			var p wire.SignedTradeCommand
			if failure = decodeService(payload, &p); failure == nil {
				v, e := a.adminCall(ctx, p)
				if e == nil || e.Code != "admin_signature" {
					metadata.actor = p.Command.Actor
					metadata.action = "admin"
				}
				failure = e
				if e == nil {
					respond(v)
				}
			}
		case "notices":
			v, e := a.noticeCall(ctx, service.Hex(), author.Hex(), payload)
			failure = e
			if e == nil {
				respond(v)
			}
		case "changes":
			var p struct {
				After   string   `json:"after"`
				History bool     `json:"history"`
				Before  string   `json:"before"`
				Heads   []string `json:"heads"`
			}
			if failure = decodeService(payload, &p); failure != nil {
				break
			}
			if p.History || len(p.Heads) != 0 {
				var before int64
				var err error
				if p.Before != "" {
					before, err = market.Decimal(p.Before)
				}
				valid := err == nil && p.After == "" && len(p.Heads) <= 4 &&
					(p.History && len(p.Heads) == 0 || !p.History && p.Before == "")
				for _, id := range p.Heads {
					valid = valid && market.ValidID(id)
				}
				if !valid {
					failure = &applicationError{400, "invalid_cursor", "Invalid trade updates page."}
					break
				}
				page, err := a.Store.TradeUpdates(ctx, session.Hash, before, p.Heads)
				if err != nil {
					failure = internalError(err)
					break
				}
				respond(page)
				break
			}
			after, e := market.Decimal(p.After)
			if e != nil {
				failure = &applicationError{400, "invalid_cursor", "Invalid event cursor."}
				break
			}
			latest, e := a.Store.Cursor(ctx)
			if e != nil {
				failure = internalError(e)
				break
			}
			if after > latest {
				failure = &applicationError{409, "cursor_reset", "Reload the market snapshot."}
				break
			}
			page, e := a.Store.Events(ctx, session.Hash, after, latest)
			if e != nil {
				failure = internalError(e)
				break
			}
			out.MatchReceipt = a.includeTradeDetail(ctx, session, page.Events)
			respond(page)
		default:
			failure = &applicationError{400, "operation", "Unsupported service operation."}
		}
	}
	if failure != nil {
		out.Status = failure.Status
		raw, _ := json.Marshal(wire.Failure{Code: failure.Code, Message: failure.Message})
		out.Payload = string(raw)
	}
	return
}

// The common live page is one private change, sometimes followed by the
// removal of its public listing. Command authors normally have their
// own receipt, except when the coordinator commits a funded match or
// completes a pairing. Send the taker's exact saved result only once.
// Use the same participant projection as a detail read. An intervening commit
// must never move the event past its captured cursor.
func (a *API) includeTradeDetail(ctx context.Context, session authSession, events []store.Event) *wire.Receipt {
	if len(events) != 1 && !(len(events) == 2 && events[1].Change.Kind == wire.ListingRemoved && events[1].Change.TradeId == events[0].Change.TradeId) {
		return nil
	}
	change := &events[0].Change
	update := change.Update
	if change.Kind != wire.TradeChanged || update == nil {
		return nil
	}
	win := update.Source == "you" && update.Action == "match" && (update.State == "matched" || update.State == "funded")
	if !win && update.Source != "peer" && !(update.Action == "complete" && update.State == "matched") {
		return nil
	}
	trade, failure := a.tradeCall(ctx, session, change.TradeId, false)
	if failure != nil || trade.Revision != change.Revision || trade.EventSeq == nil || *trade.EventSeq != events[0].Seq ||
		trade.Details == nil || len(*trade.Details) > 256<<10 {
		return nil
	}
	if !win {
		change.Detail = &trade
		return nil
	}
	receipt := a.tradeDetailMatchReceipt(ctx, session, trade, nil)
	if receipt == nil || receipt.Trade.Id != trade.Id || receipt.Trade.State != trade.State || string(trade.State) != update.State ||
		receipt.Trade.Revision != trade.Revision || receipt.Trade.EventSeq == nil || *receipt.Trade.EventSeq != events[0].Seq {
		return nil
	}
	return receipt
}

// The service channel shares the session table. Its token hash also binds the
// transport author, so copying a token to another reply key grants no access.
