package httpapi

import (
	"arket/server/internal/keyfile"
	"arket/server/internal/market"
	"arket/server/internal/wire"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
	"fiatjaf.com/nostr/nip59"
	"io"
	"math"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const servicePartChars = 16000
const serviceMessageChars = 12 << 20
const serviceEventBytes = 128 << 10
const serviceBufferChars = 64 << 20
const serviceKind nostr.Kind = 58724

type servicePart struct {
	Group   string `json:"g"`
	Index   int    `json:"i"`
	Count   int    `json:"n"`
	Text    string `json:"t"`
	Expires int64  `json:"e"`
	Reply   string `json:"r,omitempty"`
}

// Retain one encoded result. Chunk metadata follows its original request lifetime;
// ciphertext is produced one frame at a time, independently on each ready route.
type serviceMessage struct {
	text, group, reply, messageType string
	expires                         int64
}

var replyWriters = sync.Pool{New: func() any { return gzip.NewWriter(io.Discard) }}

// Only compact successful market replies with repeated signed terms and PSBTs.
// Session credentials, backups and chat messages stay outside this encoding.
func encodeTradeReply(response wire.ServiceResponse, raw []byte) []byte {
	if response.Status != 200 || len(raw) < 4096 {
		return raw
	}
	switch response.Operation {
	case "trade", "listing", "command", "receipt", "take", "execute", "changes":
	default:
		return raw
	}
	var buf bytes.Buffer
	w := replyWriters.Get().(*gzip.Writer)
	w.Reset(&buf)
	_, err := w.Write(raw)
	closed := w.Close()
	w.Reset(io.Discard)
	replyWriters.Put(w)
	if err != nil || closed != nil || buf.Len() >= len(raw) {
		return raw
	}
	return buf.Bytes()
}

func newServiceMessage(response wire.ServiceResponse, expires int64) (*serviceMessage, error) {
	raw, err := json.Marshal(response)
	if err != nil {
		return nil, err
	}
	if base64.StdEncoding.EncodedLen(len(raw)) > serviceMessageChars {
		return nil, errors.New("service message too large")
	}
	messageType := "reply"
	if response.Operation == "hint" {
		messageType = "hint"
	}
	return serviceFrames(encodeTradeReply(response, raw), messageType, response.Id, expires), nil
}
func serviceFrames(raw []byte, messageType, reply string, expires int64) *serviceMessage {
	text := base64.StdEncoding.EncodeToString(raw)
	return &serviceMessage{text: text, group: serviceDigest(text), reply: reply, messageType: messageType, expires: expires}
}
func (m *serviceMessage) count() int { return (len(m.text) + servicePartChars - 1) / servicePartChars }
func (m *serviceMessage) frame(secret nostr.SecretKey, recipient nostr.PubKey, key [32]byte, index int, expiration bool) ([]byte, error) {
	content, _ := json.Marshal(servicePart{m.group, index, m.count(), m.text[index*servicePartChars : min((index+1)*servicePartChars, len(m.text))], m.expires, m.reply})
	rumor := nostr.Event{PubKey: secret.Public(), CreatedAt: nostr.Now(), Kind: serviceKind, Tags: nostr.Tags{{"t", "arket.v1/" + m.messageType}}, Content: string(content)}
	rumor.ID = rumor.GetID()
	event, err := nip59.GiftWrap(rumor, recipient, func(text string) (string, error) { return nip44.Encrypt(text, key) }, func(event *nostr.Event) error { return event.Sign(secret) }, func(event *nostr.Event) {
		if expiration {
			event.Tags = append(event.Tags, nostr.Tag{"expiration", strconv.FormatInt((m.expires+299)/300*300, 10)})
		}
		if m.reply != "" {
			event.Tags = append(event.Tags, nostr.Tag{"X", replyToken(m.reply, index)})
		}
	})
	if err != nil {
		return nil, err
	}
	envelope := nostr.EventEnvelope{Event: event}
	encoded, err := envelope.MarshalJSON()
	if len(encoded) > serviceEventBytes {
		return nil, errors.New("service event too large")
	}
	return encoded, err
}
func replyToken(id string, index int) string {
	return serviceDigest("arket.reply.v1:" + id + ":" + strconv.Itoa(index))
}

func openService(event nostr.Event, secret nostr.SecretKey, expectedType string) (nostr.PubKey, servicePart, error) {
	var part servicePart
	if len(event.String()) > serviceEventBytes || event.Kind != nostr.KindGiftWrap || !event.CheckID() || !event.VerifySignature() {
		return nostr.PubKey{}, part, errors.New("invalid wrap")
	}
	tags := slices.Collect(event.Tags.FindAll("p"))
	if len(tags) != 1 || len(tags[0]) != 2 || tags[0][1] != secret.Public().Hex() {
		return nostr.PubKey{}, part, errors.New("wrong recipient")
	}
	first := true
	rumor, err := nip59.GiftUnwrap(event, func(other nostr.PubKey, cipher string) (string, error) {
		key, e := nip44.GenerateConversationKey(other, secret)
		if e != nil {
			return "", e
		}
		text, e := nip44.Decrypt(cipher, key)
		if e == nil && first {
			first = false
			var seal nostr.Event
			if json.Unmarshal([]byte(text), &seal) != nil || !seal.CheckID() || seal.Kind != nostr.KindSeal || len(seal.Tags) != 0 {
				return "", errors.New("invalid seal shape")
			}
		} else if e == nil {
			var inner nostr.Event
			if json.Unmarshal([]byte(text), &inner) != nil || inner.Sig != [64]byte{} || inner.PubKey != other || !inner.CheckID() {
				return "", errors.New("invalid rumor identity")
			}
		}
		return text, e
	})
	if err != nil || rumor.Kind != serviceKind || len(rumor.Tags) != 1 || len(rumor.Tags[0]) != 2 || rumor.Tags[0][0] != "t" || rumor.Tags[0][1] != "arket.v1/"+expectedType {
		return nostr.PubKey{}, part, errors.New("invalid seal")
	}
	if json.Unmarshal([]byte(rumor.Content), &part) != nil || len(part.Group) != 64 || part.Count < 1 || part.Count > (serviceMessageChars+servicePartChars-1)/servicePartChars || part.Index < 0 || part.Index >= part.Count || len(part.Text) < 1 || len(part.Text) > servicePartChars || strings.IndexFunc(part.Text, func(r rune) bool {
		return !(r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '+' || r == '/' || r == '=')
	}) >= 0 || part.Index < part.Count-1 && len(part.Text) != servicePartChars || part.Expires < time.Now().Unix() || part.Expires > time.Now().Unix()+120 {
		return rumor.PubKey, part, errors.New("invalid part")
	}
	return rumor.PubKey, part, nil
}

type serviceGroup struct {
	parts   map[int]string
	count   int
	expires int64
	reply   string
}
type serviceAssembly struct {
	groups   map[string]*serviceGroup
	reserved int
}

func (b *serviceAssembly) add(author nostr.PubKey, p servicePart) ([]byte, error) {
	now := time.Now().Unix()
	for key, g := range b.groups {
		if g.expires < now {
			b.reserved -= g.count * servicePartChars
			delete(b.groups, key)
		}
	}
	// Single-frame reads require no retained storage, even while large
	// requests occupy the multipart budget.
	if p.Count == 1 {
		return decodeServiceText(p.Text, p.Group)
	}
	if b.groups == nil {
		b.groups = map[string]*serviceGroup{}
	}
	key := author.Hex() + p.Group
	g := b.groups[key]
	if g == nil {
		capacity := p.Count * servicePartChars
		if len(b.groups) >= 64 || b.reserved+capacity > serviceBufferChars {
			return nil, errors.New("service capacity; retry unchanged request")
		}
		g = &serviceGroup{map[int]string{}, p.Count, p.Expires, p.Reply}
		b.groups[key] = g
		b.reserved += capacity
	}
	if g.count != p.Count || g.expires != p.Expires || g.reply != p.Reply {
		return nil, errors.New("conflicting parts")
	}
	if old, ok := g.parts[p.Index]; ok && old != p.Text {
		return nil, errors.New("conflicting part")
	}
	g.parts[p.Index] = p.Text
	if len(g.parts) != g.count {
		return nil, nil
	}
	var text strings.Builder
	text.Grow(g.count * servicePartChars)
	for i := 0; i < g.count; i++ {
		text.WriteString(g.parts[i])
	}
	b.reserved -= g.count * servicePartChars
	delete(b.groups, key)
	return decodeServiceText(text.String(), p.Group)
}

func decodeServiceText(text, group string) ([]byte, error) {
	if len(text) > serviceMessageChars || serviceDigest(text) != group {
		return nil, errors.New("invalid assembled message")
	}
	return base64.StdEncoding.Strict().DecodeString(text)
}

// One configured channel on the existing application. Partial requests and
// response buffers are bounded, transient transport state, never a command log.
type ServiceChannel struct {
	readiness       relayReadiness
	Connection      wire.ServiceConnection
	secret          nostr.SecretKey
	api             *API
	mu              sync.Mutex
	active          chan struct{}
	reads           chan struct{}
	requests        map[serviceRequestKey]*serviceRequestResult
	seen            map[string]time.Time
	sweptAt         int64
	resultBytes     int
	replying        atomic.Int32
	metrics         serviceTransportMetrics
	routes          []*serviceRoute
	publicationWake chan struct{}
	observationWake chan struct{}
}

type serviceRoute struct {
	relay               *nostr.Relay // Set only while subscribed, protected by ServiceChannel.mu.
	expiration          bool
	url                 string
	publications, bytes int
}

type serviceTransportMetrics struct {
	verified, executions, duplicates, socketWrites, notifyRecipients, notifyPages        atomic.Int64
	verificationMicros, applicationMicros, wrappingMicros, socketMicros, notifySQLMicros atomic.Int64
}

func (a *API) StartServiceChannel(ctx context.Context, keyPath string, relays []string) (*ServiceChannel, error) {
	// Library diagnostics can include full received events. Application diagnostics
	// retain only authenticated operation names, status and secret-free timings.
	nostr.InfoLogger.SetOutput(io.Discard)
	nostr.DebugLogger.SetOutput(io.Discard)
	if len(relays) < 1 || len(relays) > 3 {
		return nil, errors.New("configure one to three service relays")
	}
	if keyPath == "" && a.Fixture && a.ExpectedServicePubKey == "" {
		key := nostr.Generate()
		return a.startServiceChannel(ctx, key, relays), nil
	}
	raw, err := os.ReadFile(keyPath)
	if os.IsNotExist(err) && a.ExpectedServicePubKey == "" {
		key := nostr.Generate()
		raw = key[:]
		err = keyfile.Create(keyPath, raw)
	}
	if err != nil || len(raw) != 32 {
		return nil, errors.New("private service key unavailable")
	}
	defer clear(raw)
	info, err := os.Stat(keyPath)
	if err != nil || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("service key must be private")
	}
	var secret nostr.SecretKey
	copy(secret[:], raw)
	if a.ExpectedServicePubKey != "" && secret.Public().Hex() != a.ExpectedServicePubKey {
		return nil, errors.New("service key differs from the expected public key")
	}
	return a.startServiceChannel(ctx, secret, relays), nil
}
func (a *API) startServiceChannel(ctx context.Context, secret nostr.SecretKey, relays []string) *ServiceChannel {
	channel := &ServiceChannel{secret: secret, api: a, active: make(chan struct{}, 4), reads: make(chan struct{}, 4), requests: make(map[serviceRequestKey]*serviceRequestResult), observationWake: make(chan struct{}, 1)}
	channel.Connection = wire.ServiceConnection{Coordinator: market.Coordinator, Network: market.Network, Service: secret.Public().Hex(), Relays: slices.Clone(relays)}
	// Read relay metadata in parallel once at startup. Unavailable metadata
	// leaves expiry disabled on that route; service traffic can still proceed.
	infoCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	var probes sync.WaitGroup
	for _, url := range relays {
		route := &serviceRoute{url: nostr.NormalizeURL(url)}
		channel.routes = append(channel.routes, route)
		probes.Go(func() { route.expiration = advertisesExpiration(infoCtx, route.url) })
	}
	probes.Wait()
	supported := []string{}
	for i, route := range channel.routes {
		if route.expiration {
			supported = append(supported, relays[i])
		}
	}
	channel.Connection.ExpirationRelays = &supported
	a.Service = channel
	go channel.run(ctx)
	go channel.notify(ctx)
	if a.Store != nil && a.TradeAuthority != nil && a.Ark != nil {
		go a.runPendingObservations(ctx, channel.observationWake)
	}
	return channel
}

func advertisesExpiration(ctx context.Context, route string) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.Replace(route, "ws", "http", 1), nil)
	if err != nil {
		return false
	}
	req.Header.Set("Accept", "application/nostr+json")
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	var info struct {
		Supported []json.RawMessage `json:"supported_nips"`
	}
	if resp.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&info) != nil {
		return false
	}
	for _, nip := range info.Supported {
		if string(nip) == "40" {
			return true
		}
	}
	return false
}

// A response may contain up to one maximum message. Reserve its capacity before
// executing a one-use command, then charge the actual encoded result until expiry.
const serviceResultBytes = 64 << 20
const serviceResultCount = 4096

var serviceRequestConflict = errors.New("conflicting service request")
var serviceCapacityOccupied = errors.New("service response capacity occupied")

type serviceRequestKey struct {
	author nostr.PubKey
	id     string
}
type serviceRequestResult struct {
	fingerprint string
	expires     int64
	response    *serviceMessage
	bytes       int
	running     bool
}

// Returns a single execution owner or the exact prior response. Running duplicates
// share its publication and consume no application worker or one-use challenge.
func (s *ServiceChannel) admit(request wire.ServiceRequestHeader, author nostr.PubKey, fingerprint string) (*serviceRequestResult, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.seen == nil {
		s.seen = make(map[string]time.Time)
	}
	// Expiries have whole-second resolution. Sweep once per second of
	// activity so each request can look up its own response directly.
	now := time.Now()
	if second := now.Unix(); second != s.sweptAt {
		s.sweptAt = second
		for key, entry := range s.requests {
			if entry.expires < second && !entry.running {
				delete(s.requests, key)
				s.resultBytes -= entry.bytes
			}
		}
		if len(s.seen) >= 1024 {
			cutoff := now.Add(-15 * time.Minute)
			for key, last := range s.seen {
				if last.Before(cutoff) {
					delete(s.seen, key)
				}
			}
		}
	}
	if id := author.Hex(); len(s.seen) < 1024 || !s.seen[id].IsZero() {
		s.seen[id] = now
	}
	key := serviceRequestKey{author, request.Id}
	// Assembly already verified the group SHA-256 over the exact encoded bytes.
	if entry := s.requests[key]; entry != nil {
		s.metrics.duplicates.Add(1)
		if entry.fingerprint != fingerprint {
			return nil, false, serviceRequestConflict
		}
		if entry.running {
			return nil, false, nil
		}
		entry.running = true
		return entry, false, nil
	}
	if len(s.requests) >= serviceResultCount || s.resultBytes+serviceMessageChars > serviceResultBytes {
		return nil, false, serviceCapacityOccupied
	}
	entry := &serviceRequestResult{fingerprint: fingerprint, expires: request.Expires, bytes: serviceMessageChars, running: true}
	s.requests[key] = entry
	s.resultBytes += entry.bytes
	return entry, true, nil
}

func (s *ServiceChannel) run(ctx context.Context) {
	service := s.secret.Public()
	var assembly serviceAssembly
	events := make(chan nostr.Event, 16)
	for _, route := range s.routes {
		go s.watch(ctx, route, events)
	}
	for {
		select {
		case <-ctx.Done():
			return
		case msg, ok := <-events:
			if !ok {
				return
			}
			verifiedAt := time.Now()
			author, part, err := openService(msg, s.secret, "request")
			s.metrics.verificationMicros.Add(time.Since(verifiedAt).Microseconds())
			s.metrics.verified.Add(1)
			if err != nil || part.Reply != "" {
				continue
			}
			if author == service {
				expected := s.readiness.expected.Load()
				if expected != nil && part.Count == 1 && part.Group == *expected && serviceDigest(part.Text) == *expected && s.readiness.expected.CompareAndSwap(expected, nil) {
					s.readiness.lastEcho.Store(time.Now().Unix())
					continue
				}
			}
			raw, err := assembly.add(author, part)
			if err != nil || raw == nil {
				continue
			}
			request, input, valid := parseServiceRequest(raw, part.Expires)
			if !valid || !validServiceHeader(request, author, service) {
				continue
			}
			entry, execute, err := s.admit(request, author, part.Group)
			if err != nil {
				s.refuse(ctx, request, author, err)
				continue
			}
			if entry == nil {
				continue
			}
			// Reserve a control lane so slow provider effects cannot consume every
			// worker needed by configuration, session renewal, receipts or cursor reads.
			lane := s.active
			switch request.Operation {
			case "configuration", "rates", "challenge", "authenticate", "authorize", "snapshot", "listing", "trade", "receipt", "changes", "chat", "case_chat", "telegram", "admin":
				lane = s.reads
			}
			if !execute {
				lane = s.reads
			}
			select {
			case lane <- struct{}{}:
			default:
				s.mu.Lock()
				entry.running = false
				if execute {
					delete(s.requests, serviceRequestKey{author, request.Id})
					s.resultBytes -= entry.bytes
				}
				s.mu.Unlock()
				s.refuse(ctx, request, author, serviceCapacityOccupied)
				continue
			}
			go func() {
				s.replying.Add(1)
				defer func() { <-lane; s.mu.Lock(); entry.running = false; s.mu.Unlock() }()
				deadline := time.Now().Add(20 * time.Second)
				call, stop := context.WithDeadline(ctx, deadline)
				defer stop()
				if execute {
					applicationAt := time.Now()
					response := s.api.serviceCall(call, request, input, author, service)
					s.metrics.applicationMicros.Add(time.Since(applicationAt).Microseconds())
					s.metrics.executions.Add(1)
					message, err := newServiceMessage(response, request.Expires)
					if err != nil && response.MatchReceipt != nil {
						response.MatchReceipt = nil
						message, err = newServiceMessage(response, request.Expires)
					}
					if err != nil {
						response.Status = 413
						response.Payload = `{"code":"response_too_large","message":"The service response exceeds its supported size."}`
						message, _ = newServiceMessage(response, request.Expires)
					}
					s.mu.Lock()
					s.resultBytes += len(message.text) - entry.bytes
					entry.bytes = len(message.text)
					entry.response = message
					s.mu.Unlock()
				}
				done, queued := s.publish(ctx, entry.response, author, deadline)
				if queued {
					go func() {
						select {
						case <-done:
						case <-time.After(100 * time.Millisecond):
						}
						s.replying.Add(-1)
					}()
				} else {
					s.replying.Add(-1)
				}
			}()
		}
	}
}

// A single watcher owns each route. Pool.EnsureRelay holds a shared lock
// throughout a handshake and can block a different URL behind a stalled one.
func (s *ServiceChannel) watch(ctx context.Context, route *serviceRoute, events chan<- nostr.Event) {
	delay := time.Second
	connected := false
	for ctx.Err() == nil {
		if s.subscribe(ctx, route, events, connected) {
			connected = true
			delay = time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
			delay = min(delay*2, 60*time.Second)
		}
	}
}

// A subscription and its goroutines live for one socket. Reapply the bounded
// history filter on reconnect. A Since cursor loses randomized NIP-59 times,
// and synthetic EOSE can discard historical messages under load.
func (s *ServiceChannel) subscribe(ctx context.Context, route *serviceRoute, events chan<- nostr.Event, reconnect bool) bool {
	relay := nostr.NewRelay(context.Background(), route.url, nostr.RelayOptions{})
	defer relay.Close() // Release the relay's context even when the handshake fails.
	dial, cancel := context.WithTimeout(ctx, 7*time.Second)
	err := relay.Connect(dial)
	cancel()
	if err != nil {
		return false
	}
	sub, err := relay.Subscribe(relay.Context(), nostr.Filter{
		Kinds: []nostr.Kind{nostr.KindGiftWrap}, Tags: nostr.TagMap{"p": {s.Connection.Service}}, Limit: 512,
	}, nostr.SubscriptionOptions{MaxWaitForEOSE: math.MaxInt64})
	if err != nil {
		return false
	}
	defer sub.Unsub()
	s.mu.Lock()
	route.relay = relay
	s.wakePublications()
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		route.relay = nil
		s.mu.Unlock()
	}()
	if reconnect {
		s.api.Hub.wake()
	}
	for {
		select {
		case <-ctx.Done():
			return true
		case <-sub.Context.Done():
			return true
		case event, ok := <-sub.Events:
			if !ok {
				return true
			}
			select {
			case events <- event:
			case <-ctx.Done():
				return true
			}
		}
	}
}

// Refusal precedes application admission. An exact later retry may be admitted
// when capacity returns; no one-use challenge or financial effect was consumed.
func (s *ServiceChannel) refuse(ctx context.Context, request wire.ServiceRequestHeader, author nostr.PubKey, reason error) {
	status, code, message := 503, "service_busy", "The trade service is busy. Retry the saved request shortly."
	if reason == serviceRequestConflict {
		status, code, message = 409, "request_conflict", "This request ID already belongs to different content."
	}
	payload, _ := json.Marshal(wire.Failure{Code: code, Message: message})
	reply := wire.ServiceResponse{Protocol: "arket.service.v1", Network: market.Network, Service: s.Connection.Service, Id: request.Id, Operation: string(request.Operation), Digest: serviceRequestDigest(request), Status: status, Payload: string(payload)}
	encoded, err := newServiceMessage(reply, request.Expires)
	if err == nil {
		s.publish(ctx, encoded, author, time.Now().Add(20*time.Second))
	}
}

// Caller holds s.mu. Allocate a wake channel only when a publisher must wait.
func (s *ServiceChannel) wakePublications() {
	if s.publicationWake != nil {
		close(s.publicationWake)
		s.publicationWake = nil
	}
}

// Only watch dials. A route owns at most eight writes, each retaining a reference
// to the existing result and one bounded frame. A failed route cannot consume a
// different route's work slots or block request admission/refusal.
func (s *ServiceChannel) publish(ctx context.Context, message *serviceMessage, recipient nostr.PubKey, deadline time.Time) (<-chan struct{}, bool) {
	type target struct {
		route *serviceRoute
		relay *nostr.Relay
	}
	targets := make([]target, 0, len(s.routes))
	s.mu.Lock()
	if ctx.Err() == nil && time.Now().Before(deadline) && message.expires >= time.Now().Unix() {
		for _, route := range s.routes {
			relay := route.relay
			if relay == nil || !relay.IsConnected() || route.publications >= 8 || route.bytes+len(message.text) > serviceResultBytes {
				continue
			}
			route.publications++
			route.bytes += len(message.text)
			targets = append(targets, target{route, relay})
		}
	}
	if len(targets) == 0 {
		if s.publicationWake == nil {
			s.publicationWake = make(chan struct{})
		}
		wake := s.publicationWake
		s.mu.Unlock()
		return wake, false
	}
	s.mu.Unlock()
	if expires := time.Unix(message.expires+1, 0); expires.Before(deadline) {
		deadline = expires
	}
	done := make(chan struct{})
	var complete sync.Once
	var remaining atomic.Int32
	remaining.Store(int32(len(targets)))
	for _, target := range targets {
		go func() {
			call, cancel := context.WithDeadline(ctx, deadline)
			defer cancel()
			success := false
			defer func() {
				s.mu.Lock()
				target.route.publications--
				target.route.bytes -= len(message.text)
				s.wakePublications()
				s.mu.Unlock()
				if success {
					complete.Do(func() { close(done) })
				}
				if remaining.Add(-1) == 0 {
					complete.Do(func() { close(done) })
				}
			}()
			stop := context.AfterFunc(call, func() { _ = target.relay.Close() })
			defer stop()
			key, err := nip44.GenerateConversationKey(recipient, s.secret)
			if err != nil {
				return
			}
			for index := 0; index < message.count(); index++ {
				if call.Err() != nil {
					return
				}
				wrappingAt := time.Now()
				frame, err := message.frame(s.secret, recipient, key, index, target.route.expiration)
				s.metrics.wrappingMicros.Add(time.Since(wrappingAt).Microseconds())
				if err != nil || call.Err() != nil {
					return
				}
				writeAt := time.Now()
				err = target.relay.WriteWithError(frame)
				s.metrics.socketMicros.Add(time.Since(writeAt).Microseconds())
				s.metrics.socketWrites.Add(1)
				if err != nil {
					return
				}
			}
			success = true
		}()
	}
	return done, true
}

func (s *ServiceChannel) yieldToReplies(ctx context.Context) {
	for start := time.Now(); s.replying.Load() > 0 && time.Since(start) < 60*time.Millisecond && ctx.Err() == nil; {
		time.Sleep(time.Millisecond)
	}
}

const notificationPageSize = 32

type notificationRecipient struct {
	key     string
	expires time.Time
	seen    time.Time
}

// Keep two query plans. Public pages can walk the ordered transport index.
// Private changes start from the small set of authorized actors.
func (s *ServiceChannel) notificationPage(ctx context.Context, after string, audience []string) ([]notificationRecipient, error) {
	query := `SELECT transport_key, max(expires_at)
		FROM arket_v1.sessions WHERE expires_at > now() AND transport_key > $1`
	args := []any{after, notificationPageSize}
	if len(audience) != 0 {
		query += ` AND token_hash IN (SELECT token_hash FROM arket_v1.session_actors WHERE actor = ANY($3::text[]))`
		args = append(args, audience)
	}
	rows, err := s.api.Store.Pool.Query(ctx, query+` GROUP BY transport_key ORDER BY transport_key LIMIT $2`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	recipients := make([]notificationRecipient, 0, notificationPageSize)
	for rows.Next() {
		var r notificationRecipient
		if err := rows.Scan(&r.key, &r.expires); err != nil {
			return nil, err
		}
		recipients = append(recipients, r)
	}
	return recipients, rows.Err()
}

// Hub already coalesces hints. Read bounded SQL pages before relay publication,
// releasing the database connection while a bounded batch fans out in parallel.
func (s *ServiceChannel) notify(ctx context.Context) {
	wake, stop := s.api.Hub.subscribe()
	defer stop()
	var audience []string
	for {
		s.yieldToReplies(ctx)
		after := ""
		for ctx.Err() == nil {
			sqlAt := time.Now()
			recipients, readErr := s.notificationPage(ctx, after, audience)
			s.metrics.notifySQLMicros.Add(time.Since(sqlAt).Microseconds())
			s.metrics.notifyPages.Add(1)
			s.metrics.notifyRecipients.Add(int64(len(recipients)))
			if readErr != nil || len(recipients) == 0 {
				break
			}
			pageLen := len(recipients)
			after = recipients[pageLen-1].key
			s.mu.Lock()
			hasActive := !s.api.Fixture && len(s.seen) > 0
			now := time.Now()
			recentSessionCutoff := now.Add(8*time.Hour - 5*time.Minute)
			filtered := recipients[:0]
			for _, r := range recipients {
				r.seen = s.seen[r.key]
				if len(audience) == 0 && hasActive && (r.seen.IsZero() || now.Sub(r.seen) > 10*time.Minute) && r.expires.Before(recentSessionCutoff) {
					continue
				}
				filtered = append(filtered, r)
			}
			recipients = filtered
			s.mu.Unlock()
			slices.SortFunc(recipients, func(a, b notificationRecipient) int {
				if c := b.seen.Compare(a.seen); c != 0 {
					return c
				}
				return b.expires.Compare(a.expires)
			})
			for offset := 0; offset < len(recipients); offset += 4 {
				s.yieldToReplies(ctx)
				var batch sync.WaitGroup
				for _, entry := range recipients[offset:min(offset+4, len(recipients))] {
					key := entry.key
					batch.Go(func() {
						recipient, err := nostr.PubKeyFromHex(key)
						if err != nil {
							return
						}
						hint := wire.ServiceResponse{Protocol: "arket.service.v1", Network: market.Network, Service: s.Connection.Service, Operation: "hint", Status: 200, Payload: "null"}
						message, err := newServiceMessage(hint, time.Now().Unix()+120)
						if err != nil {
							return
						}
						call, cancel := context.WithTimeout(ctx, 20*time.Second)
						defer cancel()
						deadline, _ := call.Deadline()
						for call.Err() == nil {
							done, queued := s.publish(ctx, message, recipient, deadline)
							select {
							case <-call.Done():
								return
							case <-done:
							}
							if queued {
								return
							}
						}
					})
				}
				batch.Wait()
			}
			if pageLen < notificationPageSize {
				break
			}
		}
		select {
		case <-ctx.Done():
			return
		case audience = <-wake:
		}
	}
}
