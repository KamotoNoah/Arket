package httpapi

import (
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"arket/server/test/walletfixture"
	"bufio"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
	"fmt"
	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// Collect the production frame stream only for envelope interoperability tests.
func wrapServiceReply(value wire.ServiceResponse, secret nostr.SecretKey, recipient nostr.PubKey) ([]nostr.Event, error) {
	message, err := newServiceMessage(value, time.Now().Unix()+120)
	if err != nil {
		return nil, err
	}
	key, err := nip44.GenerateConversationKey(recipient, secret)
	if err != nil {
		return nil, err
	}
	events := make([]nostr.Event, 0, message.count())
	for index := 0; index < message.count(); index++ {
		frame, err := message.frame(secret, recipient, key, index, true)
		if err != nil {
			return nil, err
		}
		var envelope []json.RawMessage
		if err = json.Unmarshal(frame, &envelope); err != nil {
			return nil, err
		}
		var event nostr.Event
		if err = json.Unmarshal(envelope[1], &event); err != nil {
			return nil, err
		}
		events = append(events, event)
	}
	return events, nil
}

func serviceTestHeader(service, author nostr.PubKey, op wire.ServiceRequestHeaderOperation, body []byte) wire.ServiceRequestHeader {
	return wire.ServiceRequestHeader{
		Protocol: "arket.service.v1", Network: market.Network, Service: service.Hex(),
		Id: "00000001-0000-4000-8000-000000000001", Operation: op, Digest: serviceDigestBytes(body),
		Reply: author.Hex(), Expires: time.Now().Unix() + 60,
	}
}

func TestServiceEnvelopeInteropWithPinnedNostrTools(t *testing.T) {
	sender, recipient := nostr.Generate(), nostr.Generate()
	script := `import {sealServiceRequest,serviceAttemptEvents,openService,ServiceAssembly} from './web/src/service.ts';
const sk=Uint8Array.from(Buffer.from(process.argv[1],'hex'));
const input=JSON.parse((await import("node:fs")).readFileSync(0,"utf8"));
if(input.events){
 const a=new ServiceAssembly();let value;
 for(const e of input.events){
  const r=openService(e,sk,input.author);if(!r)throw Error('auth');
  value=a.add(r.author,r.part)??value;
 }
 console.log(JSON.stringify(value));
}else{
 const attempt=sealServiceRequest(input.header,input.payload,sk);
 const route={service:input.header.service};
 console.log(JSON.stringify(Array.from(serviceAttemptEvents({...attempt,route},sk))));
}`
	run := func(key nostr.SecretKey, value any, out any) {
		t.Helper()
		data, _ := json.Marshal(value)
		cmd := exec.Command("node", "--import", "tsx", "--input-type=module", "-e", script, key.Hex())
		cmd.Dir = "../../.."
		cmd.Stdin = strings.NewReader(string(data))
		result, err := cmd.CombinedOutput()
		if err != nil || json.Unmarshal(result, out) != nil {
			t.Fatalf("TS envelope exchange failed: %v", err)
		}
	}
	// Repeated high-entropy fields keep the compact input multipart. Verify
	// exact non-ASCII bytes after out-of-order delivery, including a duplicate.
	var block strings.Builder
	for range 380 {
		block.WriteString(randomToken())
	}
	session := randomToken()
	payload := map[string]any{"command": map[string]string{"action": "funding", "payload": "café 日本語\n" + strings.Repeat(block.String(), 3)}}
	raw, _ := json.Marshal(payload)
	header := serviceTestHeader(recipient.Public(), sender.Public(), "command", raw)
	header.Session = &session
	var events []nostr.Event
	run(sender, map[string]any{"header": header, "payload": payload}, &events)
	if len(events) < 2 {
		t.Fatal("expected multiple sealed request parts")
	}
	var assembly serviceAssembly
	var decoded []byte
	for i := len(events) - 1; i >= 0; i-- {
		author, p, err := openService(events[i], recipient, "request")
		if err != nil || author != sender.Public() || p.Expires != header.Expires {
			t.Fatal("Go could not authenticate TS wrap", err)
		}
		if i == len(events)-1 {
			if value, err := assembly.add(author, p); err != nil || value != nil {
				t.Fatal("incomplete request admitted", err)
			}
		}
		decoded, err = assembly.add(author, p)
		if err != nil || (decoded != nil) != (i == 0) {
			t.Fatal("request assembly failed", err)
		}
	}
	got, input, ok := parseServiceRequest(decoded, header.Expires)
	if !ok || !validServiceHeader(got, sender.Public(), recipient.Public()) || serviceRequestDigest(got) != serviceRequestDigest(header) || input.expanded != len(raw) || len(decoded) >= len(raw) {
		t.Fatal("compact request envelope changed")
	}
	if text, ok := input.open(got.Digest); !ok || text != string(raw) {
		t.Fatal("cross-language request changed")
	}
	if _, _, err := openService(events[0], nostr.Generate(), "request"); err == nil {
		t.Fatal("wrong recipient accepted")
	}
	for _, operation := range []string{"chat", "trade"} {
		reply := wire.ServiceResponse{Operation: operation, Status: 200, Id: header.Id, Payload: strings.Repeat("café 日本語", 5000)}
		wraps, err := wrapServiceReply(reply, sender, recipient.Public())
		if err != nil || (len(wraps) == 1) != (operation == "trade") {
			t.Fatalf("%s reply: got %d parts, %v", operation, len(wraps), err)
		}
		var received wire.ServiceResponse
		run(recipient, map[string]any{"events": wraps, "author": sender.Public().Hex()}, &received)
		if received != reply {
			t.Fatal("reply changed in transit")
		}
	}
}

func TestTradeReplyCompressionScope(t *testing.T) {
	reply := wire.ServiceResponse{Status: 200, Id: "test", Payload: strings.Repeat("x", 32000)}
	for _, operation := range []string{"authenticate", "authorize", "snapshot", "chat", "case_chat", "writer", "telegram", "admin", "arbiter"} {
		reply.Operation = operation
		message, err := newServiceMessage(reply, time.Now().Unix()+60)
		if err != nil || message.count() < 2 {
			t.Fatalf("unexpected compression for %s: %v", operation, err)
		}
	}
	reply.Operation = "trade"
	reply.Payload = strings.Repeat("x", serviceMessageChars*3/4)
	if _, err := newServiceMessage(reply, time.Now().Unix()+60); err == nil {
		t.Fatal("compressed reply bypassed the uncompressed size limit")
	}
}
func TestServiceSessionBindsActorToReplyKey(t *testing.T) {
	db, _ := setup(t)
	api := &API{Store: db, Hub: &Hub{}, Fixture: true}
	service, client := nostr.Generate(), nostr.Generate()
	_, key, _ := ed25519.GenerateKey(nil)
	actor := hex.EncodeToString(key.Public().(ed25519.PublicKey))
	call := func(operation string, payload any, token string, author nostr.PubKey) wire.ServiceResponse {
		raw, _ := json.Marshal(payload)
		in := serviceTestHeader(service.Public(), author, wire.ServiceRequestHeaderOperation(operation), raw)
		if token != "" {
			in.Session = &token
		}
		return api.serviceCall(context.Background(), in, serviceInput{body: raw}, author, service.Public())
	}
	challenge := call("challenge", struct{}{}, "", client.Public())
	var c wire.Challenge
	_ = json.Unmarshal([]byte(challenge.Payload), &c)
	proof := wire.SessionProof{Nonce: c.Nonce, PublicKey: actor, Signature: hex.EncodeToString(ed25519.Sign(key, channelSessionBytes(c.Nonce, actor, client.Public().Hex())))}
	response := call("authenticate", proof, "", client.Public())
	if response.Status != 200 {
		t.Fatal(response.Payload)
	}
	var session sessionResult
	if json.Unmarshal([]byte(response.Payload), &session) != nil || session.Token == "" {
		t.Fatal("missing session")
	}
	if out := call("snapshot", snapshotInput{Listed: true}, session.Token, client.Public()); out.Status != 200 {
		t.Fatal(out.Payload)
	}
	if out := call("snapshot", snapshotInput{Listed: true}, session.Token, nostr.Generate().Public()); out.Status != 401 {
		t.Fatal("substituted reply key admitted", out.Status)
	}
	// The outer operation alone cannot authorize compression of a chat
	// command or a status read. A missing session must fail before inflation.
	for _, op := range []wire.ServiceRequestHeaderOperation{"command", "take"} {
		signed := wire.SignedTradeCommand{Command: wire.TradeCommand{Action: "chat", Payload: strings.Repeat(randomToken()+randomToken()+randomToken()+randomToken(), 20)}}
		var value any = signed
		if op == "take" {
			signed.Command.Action = "match"
			value = wire.TakeRequest{Phase: "status", Signed: signed}
		}
		raw, _ := json.Marshal(value)
		header := serviceTestHeader(service.Public(), client.Public(), op, raw)
		header.Session = &session.Token
		line, _ := json.Marshal(header)
		h, input, ok := parseServiceRequest(append(append(line, '\n'), gzipInput(t, raw)...), header.Expires)
		if !ok || input.expanded == 0 {
			t.Fatal("expected compact input")
		}
		if out := api.serviceCall(context.Background(), h, input, client.Public(), service.Public()); out.Status != 400 || !strings.Contains(out.Payload, "invalid_envelope") {
			t.Fatal("compressed non-financial input reached the application", out.Status)
		}
		h.Session = nil
		input.body[len(input.body)-8] ^= 1
		if out := api.serviceCall(context.Background(), h, input, client.Public(), service.Public()); out.Status != 401 {
			t.Fatal("input opened before session verification", out.Status)
		}
	}
}

func TestOriginalReceiptSurvivesReplyLossAndApplicationRestart(t *testing.T) {
	f := fundedCancellation(t, "buyer", "funded")
	signed := tradeSigned(f.buyer, f.trade, "paid", paymentApproval(t, f.trade))
	api := f.buyer.api
	auth := authSession{Actor: f.buyer.actor, Actors: []string{f.buyer.actor}}
	if _, err := api.commandReceiptCall(context.Background(), auth, signed); err == nil || err.Code != "receipt_pending" {
		t.Fatal("receipt lookup executed an absent command", err)
	}
	result, err := api.applyTradeCall(context.Background(), auth, signed)
	if err != nil || result.Status != 200 {
		t.Fatal("payment report failed", err)
	}
	cursor, _ := f.db.Cursor(context.Background())
	// Nothing from the old request/response owner survives. The same committed
	// SQL command is the receipt authority, with no repeat transition.
	next := &API{Store: f.db, Hub: &Hub{}, Fixture: true, TradeAuthority: f.authority}
	receipt, err := next.commandReceiptCall(context.Background(), auth, signed)
	if err != nil || receipt.Status != result.Status || string(receipt.Body) != string(result.Body) {
		t.Fatal("original receipt changed", err)
	}
	after, _ := f.db.Cursor(context.Background())
	if cursor != after {
		t.Fatal("read-only receipt repeated a financial effect")
	}
	changed := signed
	changed.Command.Payload = `{"changed":true}`
	if _, err = next.commandReceiptCall(context.Background(), auth, changed); err == nil {
		t.Fatal("changed command retained old authority")
	}
}

func TestServiceRejectsEnvelopeSubstitutionBeforeApplicationWork(t *testing.T) {
	service, client := nostr.Generate(), nostr.Generate()
	api := &API{} // Invalid frames must never reach SQL or another business owner.
	raw := "{}"
	base := serviceTestHeader(service.Public(), client.Public(), "configuration", []byte(raw))
	cases := []func(*wire.ServiceRequestHeader){
		func(r *wire.ServiceRequestHeader) { r.Protocol = "other" },
		func(r *wire.ServiceRequestHeader) { r.Operation = "not-a-service-operation" },
		func(r *wire.ServiceRequestHeader) { r.Network = "bitcoin" },
		func(r *wire.ServiceRequestHeader) { r.Service = nostr.Generate().Public().Hex() },
		func(r *wire.ServiceRequestHeader) { r.Reply = nostr.Generate().Public().Hex() },
		func(r *wire.ServiceRequestHeader) { r.Digest = strings.Repeat("0", 64) },
		func(r *wire.ServiceRequestHeader) { r.Expires = time.Now().Unix() - 1 },
		func(r *wire.ServiceRequestHeader) { r.Expires = time.Now().Unix() + 121 },
	}
	for i, change := range cases {
		request := base
		change(&request)
		if result := api.serviceCall(context.Background(), request, serviceInput{body: []byte(raw)}, client.Public(), service.Public()); result.Status != 400 {
			t.Fatalf("case %d admitted", i)
		}
	}
}

// A read-only measurement fixture around the same current application call.
// This installs no product HTTP command route or alternate financial executor.
func TestServiceConfigurationTransportObservations(t *testing.T) {
	relay := os.Getenv("ARKET_SERVICE_RELAYS")
	if relay == "" {
		t.Skip("isolated service relay required")
	}
	db, _ := setup(t)
	api := &API{Store: db, Hub: &Hub{}, Fixture: true}
	ctx, stop := context.WithCancel(context.Background())
	defer stop()
	channel, err := api.StartServiceChannel(ctx, "", strings.Split(relay, ","))
	if err != nil {
		t.Fatal(err)
	}
	direct := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { json.NewEncoder(w).Encode(api.walletNetworkCall()) }))
	defer direct.Close()
	script := `const input=JSON.parse((await import('node:fs')).readFileSync(0,'utf8'));let counting=false,sentAt=0,replyAt=0,ackAt=0;const timeline=[],mark=phase=>{if(timeline.length<128)timeline.push([Math.round(performance.now()),phase]);};const counts={sent:{},received:{},sentBytes:0,receivedBytes:0};const Native=globalThis.WebSocket;globalThis.WebSocket=class extends Native{constructor(...args){super(...args);this.addEventListener('message',event=>{const value=String(event.data),kind=JSON.parse(value)[0];mark('receive_'+kind);if(!counting)return;if(kind==='EVENT')replyAt=performance.now();if(kind==='OK')ackAt=performance.now();counts.received[kind]=(counts.received[kind]??0)+1;counts.receivedBytes+=Buffer.byteLength(value);});}send(value){mark('send_'+JSON.parse(String(value))[0]);if(counting){const kind=JSON.parse(String(value))[0];if(kind==='EVENT')sentAt=performance.now();counts.sent[kind]=(counts.sent[kind]??0)+1;counts.sentBytes+=Buffer.byteLength(String(value));}return super.send(value);}};const {CoordinatorChannel}=await import('./web/src/service.ts');const channel=new CoordinatorChannel(input.connection);try{mark('channel_created');const http=async()=>{const response=await fetch(input.url);if(!response.ok)throw Error('read');return response.json();};const check=(a,b)=>{if(JSON.stringify(a)!==JSON.stringify(b))throw Error('different application results');};check(await http(),await channel.call('configuration'));mark('warmup_complete');const samples={http:[],nostr:[]};for(let i=0;i<5;i++){let a,b;for(const transport of i%2?['nostr','http']:['http','nostr']){const start=performance.now();const value=transport==='http'?await http():await channel.call('configuration');samples[transport].push(performance.now()-start);if(transport==='http')a=value;else b=value;}check(a,b);}await new Promise(resolve=>setTimeout(resolve,50));const heapBefore=process.memoryUsage().heapUsed;const {timings}=await import('./web/src/wallet/timings.ts');const before={...timings};counting=true;await channel.call('configuration');await new Promise(resolve=>setTimeout(resolve,50));counting=false;console.log(JSON.stringify({fixture:'same current public configuration handler',pairs:5,samplesMs:samples,trafficPass:counts,sendToAuthenticatedReplyFrameMs:replyAt-sentAt,relayAckMs:ackAt-sentAt,transportMs:Object.fromEntries(['serviceWrapMs','serviceVerifyMs','serviceWriteMs','serviceReplyReads','serviceCursorReads'].map(k=>[k,timings[k]-before[k]])),sampledHeapBefore:heapBefore,sampledHeapAfter:process.memoryUsage().heapUsed,peakHeapMeasured:false,settlementMeasured:false}));}catch(error){console.error(JSON.stringify({fixture:'configuration failure phases',error:error.name,timeline}));throw error;}finally{channel.close();}`
	input, _ := json.Marshal(map[string]any{"connection": channel.Connection, "url": direct.URL})
	command := walletfixture.ServiceCommand(ctx, channel.Connection, script)
	command.Stdin = strings.NewReader(string(input))
	result, err := command.CombinedOutput()
	if err != nil {
		t.Fatal("transport observation failed", err, string(result))
	}
	t.Log(strings.TrimSpace(string(result)))
	t.Logf("Go transport totals verified=%d executions=%d duplicates=%d verify_us=%d application_us=%d wrap_us=%d socket_us=%d socket_writes=%d notify_recipients=%d notify_pages=%d notify_sql_us=%d", channel.metrics.verified.Load(), channel.metrics.executions.Load(), channel.metrics.duplicates.Load(), channel.metrics.verificationMicros.Load(), channel.metrics.applicationMicros.Load(), channel.metrics.wrappingMicros.Load(), channel.metrics.socketMicros.Load(), channel.metrics.socketWrites.Load(), channel.metrics.notifyRecipients.Load(), channel.metrics.notifyPages.Load(), channel.metrics.notifySQLMicros.Load())
}

func TestServiceRequestCoalescingBindsExactAuthenticatedContent(t *testing.T) {
	channel := &ServiceChannel{requests: make(map[serviceRequestKey]*serviceRequestResult)}
	author := nostr.Generate().Public()
	request := wire.ServiceRequestHeader{Id: "00000001-0000-4000-8000-000000000001", Expires: time.Now().Unix() + 60}
	fingerprint := serviceDigest(`{"session":"bound","operation":"authenticate"}`)
	const workers = 12
	var owners atomic.Int32
	var group sync.WaitGroup
	for range workers {
		group.Go(func() {
			entry, owner, err := channel.admit(request, author, fingerprint)
			if err != nil {
				t.Error(err)
			}
			if owner {
				owners.Add(1)
				if entry == nil {
					t.Error("missing owner")
				}
			}
		})
	}
	group.Wait()
	if owners.Load() != 1 {
		t.Fatal("duplicate one-use operation", owners.Load())
	}
	channel.mu.Lock()
	original := channel.requests[serviceRequestKey{author, request.Id}]
	original.response, _ = newServiceMessage(wire.ServiceResponse{Status: 200, Payload: "same login"}, request.Expires)
	original.running = false
	channel.mu.Unlock()
	replay, owner, err := channel.admit(request, author, fingerprint)
	if err != nil || owner || replay != original {
		t.Fatal("exact retry lost its original reply", err)
	}
	if _, _, err = channel.admit(request, author, serviceDigest(`{"session":"changed","operation":"authenticate"}`)); err == nil {
		t.Fatal("changed request reused a response")
	}
	other, owner, err := channel.admit(request, nostr.Generate().Public(), fingerprint)
	if err != nil || !owner || other == original {
		t.Fatal("authors share a request identity", err)
	}
}

func TestServiceResponseRetentionBoundsAndExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		channel := &ServiceChannel{requests: make(map[serviceRequestKey]*serviceRequestResult)}
		author := nostr.Generate().Public()
		for i := range serviceResultBytes / serviceMessageChars {
			request := wire.ServiceRequestHeader{Id: strconv.Itoa(i), Expires: time.Now().Unix() + 60}
			if _, owner, err := channel.admit(request, author, serviceDigest(request.Id)); err != nil || !owner {
				t.Fatal("capacity refused", err)
			}
		}
		request := wire.ServiceRequestHeader{Id: "overflow", Expires: time.Now().Unix() + 60}
		if _, _, err := channel.admit(request, author, serviceDigest("overflow")); err == nil {
			t.Fatal("unbounded in-flight response capacity")
		}
		for _, entry := range channel.requests {
			entry.running = false
		}
		time.Sleep(61 * time.Second)
		request.Expires = time.Now().Unix() + 60
		if _, owner, err := channel.admit(request, author, serviceDigest("overflow")); err != nil || !owner {
			t.Fatal("expired result capacity not reclaimed", err)
		}
		if len(channel.requests) != 1 || channel.resultBytes != serviceMessageChars {
			t.Fatal("expired result retained memory")
		}
	})
}

func TestSingleFrameRequestNeedsNoMultipartCapacity(t *testing.T) {
	author := nostr.Generate().Public()
	var assembly serviceAssembly
	assembly.reserved = serviceBufferChars
	p := servicePart{Count: 1, Text: "e30=", Expires: time.Now().Unix() + 60}
	p.Group = serviceDigest(p.Text)
	decoded, err := assembly.add(author, p)
	if err != nil || string(decoded) != "{}" || assembly.reserved != serviceBufferChars || len(assembly.groups) != 0 {
		t.Fatal("single frame consumed multipart capacity", err)
	}
	p.Text = "AAAA"
	if _, err := assembly.add(author, p); err == nil {
		t.Fatal("accepted a mismatched single frame digest")
	}
}

func TestServiceKeepsActiveRecipientsFreshAtCapacity(t *testing.T) {
	author := nostr.Generate().Public()
	now := time.Now()
	channel := &ServiceChannel{requests: make(map[serviceRequestKey]*serviceRequestResult), seen: make(map[string]time.Time)}
	for i := range 1023 {
		channel.seen[strconv.Itoa(i)] = now
	}
	channel.seen[author.Hex()] = now.Add(-11 * time.Minute)
	request := wire.ServiceRequestHeader{Id: "active", Expires: now.Unix() + 60}
	if _, owner, err := channel.admit(request, author, serviceDigest(request.Id)); !owner || err != nil {
		t.Fatal("active request refused", err)
	}
	if len(channel.seen) != 1024 || channel.seen[author.Hex()].Before(now) {
		t.Fatal("active channel would miss public changes")
	}
}

func TestNotificationPagesKeepPrivateAudiencesAndDistinctSessions(t *testing.T) {
	db, _ := setup(t)
	channel := &ServiceChannel{api: &API{Store: db}}
	ctx := t.Context()
	// Each transport has two live sessions. Only the second grants the
	// additional actor, including on both sides of the page boundary.
	_, err := db.Pool.Exec(ctx, `
		INSERT INTO arket_v1.sessions(token_hash, actor, transport_key, expires_at)
		SELECT i::text || '-' || j, 'owner', lpad(i::text, 3, '0'),
			now() + CASE WHEN i = 36 THEN interval '-1 hour' ELSE j * interval '1 hour' END
		FROM generate_series(1,36) i, generate_series(1,2) j;
		INSERT INTO arket_v1.session_actors SELECT token_hash, actor FROM arket_v1.sessions;
		INSERT INTO arket_v1.session_actors SELECT token_hash, 'participant' FROM arket_v1.sessions
		WHERE token_hash LIKE '%-2' AND transport_key <> '002';`)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		audience []string
		skip     int
	}{{nil, 0}, {[]string{"participant"}, 2}, {[]string{"owner", "participant"}, 0}} {
		after := ""
		want := 1
		for page := 0; page < 2; page++ {
			rows, err := channel.notificationPage(ctx, after, tc.audience)
			if err != nil {
				t.Fatal(err)
			}
			if page == 0 && len(rows) != notificationPageSize {
				t.Fatalf("first page has %d recipients", len(rows))
			}
			for _, r := range rows {
				if want == tc.skip {
					want++
				}
				if r.key != fmt.Sprintf("%03d", want) || time.Until(r.expires) < 90*time.Minute {
					t.Fatalf("audience %v expected latest session for %d, got %v", tc.audience, want, r)
				}
				after = r.key
				want++
			}
		}
		if want != 36 {
			t.Fatalf("audience %v ended at %d", tc.audience, want)
		}
	}
	if rows, err := channel.notificationPage(ctx, "", []string{"unrelated"}); err != nil || len(rows) != 0 {
		t.Fatalf("unexpected private recipients %v, %v", rows, err)
	}
}

func TestNotifyFanoutAndOccupiedEffectsKeepControlReadsUsable(t *testing.T) {
	relay := os.Getenv("ARKET_SERVICE_RELAYS")
	if relay == "" {
		t.Skip("isolated service relay required")
	}
	db, _ := setup(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	// Closed channels retain their SQL session until expiry. Both active and
	// recently closed unexpired sessions receive a hint; expired rows do not.
	secrets := make([]string, 40)
	for i := range 40 {
		secret := nostr.Generate()
		secrets[i] = secret.Hex()
		expires := time.Now().Add(time.Hour)
		if i >= 32 {
			expires = time.Now().Add(-time.Hour)
		}
		_, err := db.Pool.Exec(ctx, `INSERT INTO arket_v1.sessions(token_hash,actor,expires_at,transport_key) VALUES($1,$2,$3,$4)`, fmt.Sprintf("session-%d", i), strings.Repeat("a", 64), expires, secret.Public().Hex())
		if err != nil {
			t.Fatal(err)
		}
	}
	api := &API{Store: db, Hub: &Hub{}, Fixture: true}
	channel, err := api.StartServiceChannel(ctx, "", strings.Split(relay, ","))
	if err != nil {
		t.Fatal(err)
	}
	for range cap(channel.active) {
		channel.active <- struct{}{}
	}
	started := time.Now()
	// Keep attribution in this test owner: bounded count/timing snapshots, no
	// request bodies, identities or awaited production diagnostic persistence.
	stopSamples, sampled := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(sampled)
		ticker := time.NewTicker(50 * time.Millisecond)
		defer ticker.Stop()
		var samples [][9]int64
		last := [9]int64{}
		for {
			select {
			case <-stopSamples:
				encoded, _ := json.Marshal(samples)
				t.Logf("control_attribution_us [elapsed,verified,executions,application,wrap,socket,writes,notify_sql,pool_acquire_wait]=%s", encoded)
				return
			case <-ticker.C:
				snapshot := [9]int64{0, channel.metrics.verified.Load(), channel.metrics.executions.Load(), channel.metrics.applicationMicros.Load(), channel.metrics.wrappingMicros.Load(), channel.metrics.socketMicros.Load(), channel.metrics.socketWrites.Load(), channel.metrics.notifySQLMicros.Load(), db.Pool.Stat().EmptyAcquireWaitTime().Microseconds()}
				if snapshot != last && len(samples) < 100 {
					last = snapshot
					snapshot[0] = time.Since(started).Microseconds()
					samples = append(samples, snapshot)
				}
			}
		}
	}()
	defer func() { close(stopSamples); <-sampled }()
	script := `
const timeline=[],mark=(phase)=>{if(timeline.length<256)timeline.push([Math.round(performance.now()),phase]);};
const Native=globalThis.WebSocket;globalThis.WebSocket=class extends Native{
 constructor(...args){super(...args);this.addEventListener('open',()=>mark('socket_open'));this.addEventListener('message',event=>{const frame=JSON.parse(String(event.data));mark('receive_'+frame[0]+(frame[0]==='EVENT'&&frame[2].tags.some(t=>t[0]==='e')?'_reply':''));});}
 send(value){mark('send_'+JSON.parse(String(value))[0]);return super.send(value);}
};
const {monitorEventLoopDelay}=await import('node:perf_hooks');const delay=monitorEventLoopDelay({resolution:20});delay.enable();
const {CoordinatorChannel,openService,ServiceAssembly}=await import('./web/src/service.ts');
const {timings}=await import('./web/src/wallet/timings.ts');
const {SimplePool}=await import('nostr-tools/pool');
const {getPublicKey}=await import('nostr-tools/pure');
const input=JSON.parse((await import('node:fs')).readFileSync(0,'utf8'));
const keys=input.secrets.map(value=>Uint8Array.from(Buffer.from(value,'hex')));
const active=new Map(keys.slice(0,16).map(key=>[getPublicKey(key),key]));
const pool=new SimplePool({enablePing:false,enableReconnect:false});
const closed=new SimplePool({enablePing:false,enableReconnect:false});
const received=new Set(),assembly=new ServiceAssembly();
let subscription;
try{
 await closed.ensureRelay(input.connection.relays[0]);closed.destroy();
 const delivered=new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('active session hints missing')),4000);
  subscription=pool.subscribeMany(input.connection.relays,{kinds:[1059],'#p':[...active.keys()],limit:64},{onevent:event=>{
   const recipient=event.tags.find(tag=>tag[0]==='p')?.[1],key=active.get(recipient);
   if(!key)return;
   const opened=openService(event,key,input.connection.service);
   if(!opened)return;
   const hint=assembly.add(opened.author,opened.part);
   if(hint?.operation==='hint')received.add(recipient);
   if(received.size===16){clearTimeout(timer);resolve();}
  }});
 });
 const channel=new CoordinatorChannel(input.connection);
 try{
  mark('configuration_start');
  const config=await channel.call('configuration',{},AbortSignal.timeout(3000));
  mark('configuration_complete');
  if(!config.fixture)throw Error('config');
  await delivered;
 }finally{channel.close();}
 console.log(JSON.stringify({activeRecipients:received.size,closedRecipients:16,expiredRecipients:8}));
}finally{subscription?.close();pool.destroy();closed.destroy();for(const key of keys)key.fill(0);delay.disable();console.log(JSON.stringify({timeline,eventLoopMaxMs:delay.max/1e6,wrapMs:timings.serviceWrapMs,verifyMs:timings.serviceVerifyMs,writeMs:timings.serviceWriteMs}));}
`
	input, _ := json.Marshal(map[string]any{"connection": channel.Connection, "secrets": secrets})
	command := walletfixture.ServiceCommand(ctx, channel.Connection, script)
	command.Stdin = strings.NewReader(string(input))
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatal("control read blocked by occupied effects", err, string(output))
	} else {
		t.Log(strings.TrimSpace(string(output)))
	}
	for channel.metrics.notifyRecipients.Load() < 32 && time.Since(started) < 5*time.Second {
		time.Sleep(10 * time.Millisecond)
	}
	if channel.metrics.notifyRecipients.Load() != 32 {
		t.Fatal("notification traversal omitted or included expired sessions", channel.metrics.notifyRecipients.Load())
	}
	if _, err := db.Pool.Exec(ctx, "SELECT 1"); err != nil {
		t.Fatal(err)
	}
	t.Logf("fixture active=16 closed_unexpired=16 expired=8 occupied_effects=4 recipients=%d sql_pages=%d sql_us=%d elapsed_ms=%d", channel.metrics.notifyRecipients.Load(), channel.metrics.notifyPages.Load(), channel.metrics.notifySQLMicros.Load(), time.Since(started).Milliseconds())
}

func TestServiceStablePartialFramesAndMaximumMessage(t *testing.T) {
	secret, recipient := nostr.Generate(), nostr.Generate()
	response := wire.ServiceResponse{Id: "00000001-0000-4000-8000-000000000001", Payload: strings.Repeat("x", 8<<20)}
	message, err := newServiceMessage(response, time.Now().Unix()+60)
	if err != nil {
		t.Fatal(err)
	}
	key, err := nip44.GenerateConversationKey(recipient.Public(), secret)
	if err != nil {
		t.Fatal(err)
	}
	var assembly serviceAssembly
	var decoded []byte
	var total int
	for index := message.count() - 1; index >= 0; index-- {
		frame, err := message.frame(secret, recipient.Public(), key, index, true)
		if err != nil {
			t.Fatal(err)
		}
		total += len(frame)
		var envelope []json.RawMessage
		var event nostr.Event
		_ = json.Unmarshal(frame, &envelope)
		_ = json.Unmarshal(envelope[1], &event)
		if index == 0 {
			if _, _, err := openService(event, recipient, "request"); err == nil {
				t.Fatal("accepted a service reply as a request")
			}
		}
		author, part, err := openService(event, recipient, "reply")
		if err != nil || part.Expires != message.expires || part.Group != message.group {
			t.Fatal("unstable logical frame", err)
		}
		value, err := assembly.add(author, part)
		if err != nil {
			t.Fatal(err)
		}
		if value != nil {
			decoded = value
		}
	}
	var got wire.ServiceResponse
	if json.Unmarshal(decoded, &got) != nil || got.Payload != response.Payload {
		t.Fatal("maximum message changed")
	}
	t.Logf("fixture encoded_result_bytes=%d wire_bytes=%d parts=%d max_frame_bytes=%d assembly_bytes_after=%d", len(message.text), total, message.count(), serviceEventBytes, assembly.reserved)
}

func TestServiceStalledWritesRetainBoundedWorkWithoutBlockingHealthyAdmission(t *testing.T) {
	t.Run("deterministic relay", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		// Reuse the existing relay fixture in its own process; the native relay's
		// disk throughput and upstream dispatcher races are separate from this owner.
		fixture := exec.CommandContext(ctx, "node", "--import", "tsx", "--input-type=module", "-e", `const {relayFixture}=await import('./web/test/relay-fixture.ts');const relay=await relayFixture();console.log(relay.url);process.stdin.resume();`)
		fixture.Dir = "../../.."
		stdout, err := fixture.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err = fixture.Start(); err != nil {
			t.Fatal(err)
		}
		defer func() { _ = fixture.Process.Kill(); _ = fixture.Wait() }()
		scanner := bufio.NewScanner(stdout)
		if !scanner.Scan() {
			t.Fatal("relay fixture unavailable")
		}
		healthy := scanner.Text()

		testServiceStalledWrites(t, healthy)
	})
	if relays := os.Getenv("ARKET_SERVICE_RELAYS"); relays != "" {
		t.Run("native relay", func(t *testing.T) { testServiceStalledWrites(t, strings.Split(relays, ",")[0]) })
	}
}

func testServiceStalledWrites(t *testing.T, healthy string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stalled := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer connection.CloseNow()
		<-ctx.Done() // Complete the upgrade, then never read a frame.
	}))
	defer stalled.Close()
	defer cancel()
	db, _ := setup(t)
	api := &API{Store: db, Hub: &Hub{}, Fixture: true}
	channel, err := api.StartServiceChannel(ctx, "", []string{healthy, "ws" + strings.TrimPrefix(stalled.URL, "http")})
	if err != nil {
		t.Fatal(err)
	}
	until := func(check func() bool) {
		t.Helper()
		limit := time.Now().Add(4 * time.Second)
		for !check() && time.Now().Before(limit) {
			time.Sleep(10 * time.Millisecond)
		}
		if !check() {
			t.Fatal("transport did not converge")
		}
	}
	until(func() bool {
		channel.mu.Lock()
		defer channel.mu.Unlock()
		for _, route := range channel.routes {
			if route.relay == nil || !route.relay.IsConnected() {
				return false
			}
		}
		return true
	})
	// Retain actual completed results and start actual writes, rather than only
	// occupying an execution semaphore. All publication references share these bytes.
	author := nostr.Generate().Public()
	for index := range 4 {
		request := wire.ServiceRequestHeader{Id: fmt.Sprintf("00000001-0000-4000-8000-%012d", index), Expires: time.Now().Unix() + 60}
		entry, _, err := channel.admit(request, author, serviceDigest(request.Id))
		if err != nil {
			t.Fatal(err)
		}
		message, err := newServiceMessage(wire.ServiceResponse{Id: request.Id, Payload: strings.Repeat("x", 2<<20)}, request.Expires)
		if err != nil {
			t.Fatal(err)
		}
		channel.mu.Lock()
		channel.resultBytes += len(message.text) - entry.bytes
		entry.bytes = len(message.text)
		entry.response = message
		entry.running = false
		channel.mu.Unlock()
		channel.publish(ctx, message, author, time.Now().Add(15*time.Second))
	}
	until(func() bool { return channel.metrics.socketWrites.Load() > 10 })
	// Bounded test-only attribution under the original load/deadlines. Sampling
	// must not persist diagnostics or become part of a financial response.
	stopSamples, sampled := make(chan struct{}), make(chan struct{})
	started := time.Now()
	go func() {
		defer close(sampled)
		ticker := time.NewTicker(50 * time.Millisecond)
		defer ticker.Stop()
		var samples [][7]int64
		last := [7]int64{}
		for {
			select {
			case <-stopSamples:
				encoded, _ := json.Marshal(samples)
				t.Logf("stalled_write_attribution_us [elapsed,verified,wrap,socket,writes,healthy_work,stalled_work]=%s", encoded)
				return
			case <-ticker.C:
				channel.mu.Lock()
				row := [7]int64{0, channel.metrics.verified.Load(), channel.metrics.wrappingMicros.Load(), channel.metrics.socketMicros.Load(), channel.metrics.socketWrites.Load(), int64(channel.routes[0].publications), int64(channel.routes[1].publications)}
				channel.mu.Unlock()
				if row != last && len(samples) < 128 {
					last = row
					row[0] = time.Since(started).Microseconds()
					samples = append(samples, row)
				}
			}
		}
	}()
	defer func() { close(stopSamples); <-sampled }()
	// Refusal is also nonblocking. A full execution lane must not stall the
	// receive owner before the next admitted read or one-use authentication.
	for range cap(channel.reads) {
		channel.reads <- struct{}{}
	}
	input, _ := json.Marshal(map[string]any{"connection": channel.Connection})
	run := func(requestCount int, script string) {
		t.Helper()
		// The outer watchdog also covers Node startup and teardown. Each request
		// enforces its own three-second deadline inside the client.
		commandCtx, stopCommand := context.WithTimeout(ctx, 10*time.Second+time.Duration(requestCount)*3*time.Second)
		defer stopCommand()
		trace := `const timeline=[],mark=phase=>{if(timeline.length<256)timeline.push([Math.round(performance.now()),phase]);};
const Native=globalThis.WebSocket;globalThis.WebSocket=class extends Native{
 constructor(...args){super(...args);this.addEventListener('open',()=>mark('socket_open'));this.addEventListener('message',event=>{const frame=JSON.parse(String(event.data));mark('receive_'+frame[0]+(frame[0]==='EVENT'&&frame[2].tags.some(t=>t[0]==='e')?'_reply':''));});}
 send(value){mark('send_'+JSON.parse(String(value))[0]);return super.send(value);}
};`
		command := walletfixture.ServiceCommand(commandCtx, channel.Connection, "("+"async()=>{"+trace+"try{"+script+"}finally{console.log(JSON.stringify({timeline}));}})().then(()=>process.exit(0),error=>{console.error(error.name);process.exit(1)});")
		command.Stdin = strings.NewReader(string(input))
		if output, err := command.CombinedOutput(); err != nil {
			channel.mu.Lock()
			t.Logf("transport executions=%d verified=%d writes=%d results=%d bytes=%d route_work=%d/%d", channel.metrics.executions.Load(), channel.metrics.verified.Load(), channel.metrics.socketWrites.Load(), len(channel.requests), channel.resultBytes, channel.routes[0].publications, channel.routes[1].publications)
			channel.mu.Unlock()
			t.Fatal(err, string(output))
		} else {
			t.Log(strings.TrimSpace(string(output)))
		}
	}
	run(1, `const input=JSON.parse((await import('node:fs')).readFileSync(0,'utf8'));const {CoordinatorChannel}=await import('./web/src/service.ts');const c=new CoordinatorChannel(input.connection);try{const r=await c.send(c.prepare('configuration',{}),AbortSignal.timeout(3000));if(r.status!==503)throw Error('capacity refusal missing');console.log('Healthy route received capacity refusal.');}catch(error){console.log(JSON.stringify({routes:[...c.routes.values()].map(r=>({connected:r.connection?.connected,frames:r.frames})),pool:[...c.pool.listConnectionStatus().values()]}));throw error;}finally{c.close();}`)
	channel.mu.Lock()
	stalledDuringAdmission := channel.routes[1].publications
	channel.mu.Unlock()
	if stalledDuringAdmission == 0 {
		t.Fatal("capacity refusal was not exercised during stalled publication")
	}
	for range cap(channel.reads) {
		<-channel.reads
	}
	run(15, `const input=JSON.parse((await import('node:fs')).readFileSync(0,'utf8'));
const {CoordinatorChannel,channelSessionBytes}=await import('./web/src/service.ts');
const {ed25519}=await import('@noble/curves/ed25519.js');
const {hex}=await import('./web/src/protocol.ts');
const c=new CoordinatorChannel(input.connection),samples=[],started=performance.now();
async function step(name,request){
 const before=performance.now();
 console.log('Starting',name);
 const value=await request(AbortSignal.timeout(3000));
 console.log('Completed',name,Math.round(performance.now()-before),'ms');
 return value;
}
try{
 for(let i=0;i<12;i++){
  const before=performance.now();
  const r=await step('configuration '+(i+1),signal=>c.send(c.prepare('configuration',{}),signal));
  samples.push(performance.now()-before);
  if(r.status!==200)throw Error('healthy admission blocked');
 }
 const sk=ed25519.utils.randomSecretKey(),actor=hex(ed25519.getPublicKey(sk));
 const challenge=await step('challenge',signal=>c.call('challenge',{},signal));
 const a=c.prepare('authenticate',{nonce:challenge.nonce,public_key:actor,signature:hex(ed25519.sign(channelSessionBytes(challenge.nonce,actor,c.publicKey),sk))});
 const first=await step('authenticate',signal=>c.send(a,signal));
 if(first.status!==200)throw Error('authentication failed');
 const replay=await step('authentication replay',signal=>c.send(a,signal));
 if(replay.status!==200||replay.payload!==first.payload)throw Error('exact mutation retry failed');
 console.log(JSON.stringify({controlReads:12,completeReadMs:samples,authenticationAndReadsMs:performance.now()-started}));
}finally{c.close();console.log(JSON.stringify({completedControlReads:samples.length,elapsedMs:performance.now()-started}));}`)
	channel.mu.Lock()
	retained, count := channel.resultBytes, len(channel.requests)
	for _, route := range channel.routes {
		if route.publications > 8 || route.bytes > serviceResultBytes {
			t.Error("unbounded route work")
		}
	}
	channel.mu.Unlock()
	if retained < 4*(2<<20) || retained > serviceResultBytes {
		t.Fatal("fixture did not retain completed results", retained)
	}
	cancel()
	until(func() bool {
		channel.mu.Lock()
		defer channel.mu.Unlock()
		for _, route := range channel.routes {
			if route.publications != 0 || route.bytes != 0 {
				return false
			}
		}
		return true
	})
	writes := channel.metrics.socketWrites.Load()
	time.Sleep(50 * time.Millisecond)
	if channel.metrics.socketWrites.Load() != writes {
		t.Fatal("write after channel shutdown")
	}
	t.Logf("fixture retained_results=%d retained_encoded_bytes=%d stalled_publications_at_admission=%d shutdown_remaining=0", count, retained, stalledDuringAdmission)
}

func TestServiceRelayExpirationAdvertisement(t *testing.T) {
	for _, test := range []struct {
		body string
		want bool
	}{
		{`{"supported_nips":[1,40,42]}`, true},
		{`{"supported_nips":[1,42]}`, false},
		{"not a relay information document", false},
	} {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Accept") != "application/nostr+json" {
				t.Error("missing NIP-11 request header")
			}
			_, _ = w.Write([]byte(test.body))
		}))
		got := advertisesExpiration(t.Context(), "ws"+strings.TrimPrefix(server.URL, "http"))
		server.Close()
		if got != test.want {
			t.Errorf("expiration for %q = %t", test.body, got)
		}
	}
}

func TestServiceReadinessWaitsForFirstSubscription(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	// Echo the normal encrypted readiness event only after receiving REQ.
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer connection.CloseNow()
		var id json.RawMessage
		for {
			var frame []json.RawMessage
			if wsjson.Read(ctx, connection, &frame) != nil {
				return
			}
			if len(frame) < 2 {
				t.Error("invalid relay frame")
				return
			}
			switch string(frame[0]) {
			case `"REQ"`:
				id = frame[1]
			case `"EVENT"`:
				if id == nil {
					t.Error("sent readiness event before subscribing")
					return
				}
				if err := wsjson.Write(ctx, connection, []json.RawMessage{frame[0], id, frame[1]}); err != nil {
					return
				}
			}
		}
	}))
	defer server.Close()
	defer cancel()
	key := nostr.Generate()
	channel := &ServiceChannel{
		secret: key, Connection: wire.ServiceConnection{Service: key.Public().Hex()},
		routes: []*serviceRoute{{url: "ws" + strings.TrimPrefix(server.URL, "http")}},
	}
	go channel.MonitorReadiness(ctx)
	limit := time.Now().Add(2 * time.Second)
	for channel.readiness.expected.Load() == nil && time.Now().Before(limit) {
		time.Sleep(time.Millisecond)
	}
	go channel.run(ctx)
	for channel.readiness.lastEcho.Load() == 0 && time.Now().Before(limit) {
		time.Sleep(time.Millisecond)
	}
	if channel.readiness.lastEcho.Load() == 0 {
		t.Fatal("first usable relay did not trigger a readiness check")
	}
}

func TestPinnedServiceNeverCreatesAnUnrelatedKey(t *testing.T) {
	api := &API{ExpectedServicePubKey: nostr.Generate().Public().Hex()}
	path := t.TempDir() + "/service.key"
	if _, err := api.StartServiceChannel(t.Context(), path, []string{"ws://127.0.0.1:1"}); err == nil {
		t.Fatal("missing pinned service key accepted")
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("a new key replaced the missing pinned key: %v", err)
	}
}
