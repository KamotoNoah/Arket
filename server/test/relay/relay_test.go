package relay_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"fiatjaf.com/nostr"
	"github.com/fasthttp/websocket"
)

func requireRelayFixtures(t *testing.T) {
	t.Helper()
	if _, err := os.Lstat("../../../.local/strfry"); os.IsNotExist(err) && os.Getenv("ARKET_REQUIRE_INTEGRATION") != "1" {
		t.Skip("native relay integration requires npm ci and node scripts/prepare-strfry.mjs")
	}
}

func startNative(t *testing.T, path string, options ...string) (string, func()) {
	t.Helper()
	requireRelayFixtures(t)
	dir := t.TempDir()
	ready, logPath := filepath.Join(dir, "ready"), filepath.Join(dir, "relay.log")
	log, err := os.Create(logPath)
	if err != nil {
		t.Fatal(err)
	}
	command := exec.Command("node", append([]string{"../../../scripts/relay.mjs", "--db", path, "--ready-file", ready}, options...)...)
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	command.Env = os.Environ()
	command.Stdout, command.Stderr = log, log
	if err := command.Start(); err != nil {
		_ = log.Close()
		t.Fatal(err)
	}
	_ = log.Close()
	exited := make(chan struct{})
	go func() {
		_ = command.Wait()
		close(exited)
	}()
	var once sync.Once
	stop := func() {
		once.Do(func() {
			_ = syscall.Kill(-command.Process.Pid, syscall.SIGKILL)
			<-exited
			if t.Failed() {
				data, _ := os.ReadFile(logPath)
				path := filepath.Join(os.TempDir(), fmt.Sprintf("native-relay-failure-%d.log", command.Process.Pid))
				_ = os.WriteFile(path, data, 0600)
				t.Logf("native process diagnostics: %s", path)
			}
		})
	}
	t.Cleanup(stop)
	// Startup precedes any client traffic. Include its bounded diagnostic here
	// because CI discards the runner's temporary files when the job ends.
	fail := func(reason string) {
		t.Helper()
		data, _ := os.ReadFile(logPath)
		t.Fatalf("native relay %s before readiness: %s", reason, data[max(0, len(data)-4096):])
	}
	deadline := time.NewTimer(15 * time.Second)
	defer deadline.Stop()
	poll := time.NewTicker(10 * time.Millisecond)
	defer poll.Stop()
	for {
		select {
		case <-exited:
			fail("exited (" + command.ProcessState.String() + ")")
		case <-deadline.C:
			fail("timed out")
		case <-poll.C:
			if raw, err := os.ReadFile(ready); err == nil && len(raw) > 0 {
				return string(raw), stop
			}
		}
	}
}

func TestNativeEventFrameHistoryAndSlowClientBounds(t *testing.T) {
	endpoint, _ := startNative(t, filepath.Join(t.TempDir(), "lmdb"))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	writer, err := nostr.RelayConnect(ctx, endpoint, nostr.RelayOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	key := nostr.Generate()
	boundary := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Tags: nostr.Tags{}, Content: ""}
	if err := boundary.Sign(key); err != nil {
		t.Fatal(err)
	}
	boundary.Content = strings.Repeat("x", (128<<10)-len(boundary.String()))
	if err := boundary.Sign(key); err != nil {
		t.Fatal(err)
	}
	if len(boundary.String()) != 128<<10 {
		t.Fatal("incorrect normalized boundary fixture")
	}
	// A client with a small write buffer fragments large messages. Force an
	// uncompressed single frame to test framing headroom and the frame bound.
	dialer := *websocket.DefaultDialer
	dialer.WriteBufferSize = 512 << 10
	oversized, _, err := dialer.Dial(endpoint, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = oversized.Close() })
	_ = oversized.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := oversized.WriteJSON([]any{"EVENT", boundary}); err != nil {
		t.Fatal(err)
	}
	var acknowledgement []json.RawMessage
	if err := oversized.ReadJSON(&acknowledgement); err != nil || len(acknowledgement) < 3 || string(acknowledgement[2]) != "true" {
		t.Fatal("complete boundary frame rejected", err)
	}
	boundary.Content += "x"
	_ = boundary.Sign(key)
	if err := oversized.WriteJSON([]any{"EVENT", boundary}); err != nil {
		t.Fatal(err)
	}
	if err := oversized.ReadJSON(&acknowledgement); err != nil || len(acknowledgement) < 3 || string(acknowledgement[2]) != "false" {
		t.Fatal("oversized normalized event accepted", err)
	}
	if err := oversized.WriteMessage(websocket.TextMessage, []byte(strings.Repeat(" ", (256<<10)+1))); err != nil {
		t.Fatal(err)
	}
	if _, _, err := oversized.ReadMessage(); err == nil {
		t.Fatal("oversized websocket frame accepted")
	} else if timeout, ok := err.(interface{ Timeout() bool }); ok && timeout.Timeout() {
		t.Fatal("oversized frame was not rejected promptly")
	}
	_ = oversized.Close()
	var work sync.WaitGroup
	capacity := make(chan struct{}, 32)
	for i := range 1025 {
		event := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Tags: nostr.Tags{{"p", key.Public().Hex()}}, Content: fmt.Sprint(i) + strings.Repeat("x", 1024)}
		if err := event.Sign(key); err != nil {
			t.Fatal(err)
		}
		capacity <- struct{}{}
		work.Go(func() {
			defer func() { <-capacity }()
			if err := writer.Publish(ctx, event); err != nil {
				t.Error(err)
			}
		})
	}
	work.Wait()
	if t.Failed() {
		t.FailNow()
	}
	read := dialNative(t, endpoint)
	_ = read.SetReadDeadline(time.Now().Add(5 * time.Second))
	filter := map[string]any{"kinds": []int{1059}, "#p": []string{key.Public().Hex()}, "limit": 2000}
	if err := read.WriteJSON([]any{"REQ", "bounded", filter}); err != nil {
		t.Fatal(err)
	}
	rows := 0
	for {
		var message []json.RawMessage
		if err := read.ReadJSON(&message); err != nil {
			t.Fatal(err)
		}
		if string(message[0]) == `"EOSE"` {
			break
		}
		if string(message[0]) == `"EVENT"` {
			rows++
		}
	}
	_ = read.Close()
	if rows != 1024 {
		t.Fatal("native filter bound changed", rows)
	}
	// Multiple valid history requests from a non-reading client must hit the
	// stock outbound cap, while another connection retains control progress.
	slow := dialNative(t, endpoint)
	for i := range 100 {
		if err := slow.WriteJSON([]any{"REQ", fmt.Sprint(i), filter}); err != nil {
			break
		}
	}
	metricsURL := "http" + strings.TrimPrefix(endpoint, "ws") + "/metrics"
	client := http.Client{Timeout: time.Second}
	terminated := false
	limit := time.Now().Add(5 * time.Second)
	for time.Now().Before(limit) {
		response, err := client.Get(metricsURL)
		if err == nil {
			raw, _ := io.ReadAll(io.LimitReader(response.Body, 64<<10))
			_ = response.Body.Close()
			if strings.Contains(string(raw), "strfry_slow_client_terminations_total 1\n") {
				terminated = true
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !terminated {
		t.Fatal("stock slow-client outbound bound did not terminate the stalled connection")
	}
	control := dialNative(t, endpoint)
	_ = control.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := control.WriteJSON([]any{"REQ", "control", map[string]any{"ids": []string{nostr.ID{}.Hex()}}}); err != nil {
		t.Fatal(err)
	}
	var message []json.RawMessage
	if err := control.ReadJSON(&message); err != nil || string(message[0]) != `"EOSE"` {
		t.Fatal("slow client blocked healthy reads", err)
	}
	t.Log("native normalized_event_bytes=131072 websocket_limit=262144 history_rows=1024 slow_client_terminated=true outbound_cap_bytes=33554432")
}

func dialNative(t *testing.T, url string) *websocket.Conn {
	t.Helper()
	connection, _, err := websocket.DefaultDialer.Dial(url, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = connection.Close() })
	return connection
}

// The saved review probe used these same eight sockets, 160 publications and
// 1,280 changing subscriptions. Read every socket so this tests dispatcher
// synchronization rather than an intentionally stalled consumer.
func TestNativeRelaySubscriptionChurn(t *testing.T) {
	url, _ := startNative(t, filepath.Join(t.TempDir(), "events.db"))
	secret := nostr.Generate()
	sockets := make([]*websocket.Conn, 8)
	var acknowledgements atomic.Int64
	for index := range sockets {
		sockets[index] = dialNative(t, url)
		go func(connection *websocket.Conn) {
			for {
				var message []json.RawMessage
				if connection.ReadJSON(&message) != nil {
					return
				}
				if len(message) > 2 && string(message[0]) == `"OK"` && string(message[2]) == "true" {
					acknowledgements.Add(1)
				}
			}
		}(sockets[index])
	}
	started := time.Now()
	for index := range 160 {
		for peer, connection := range sockets {
			filter := map[string]any{"limit": 1}
			switch peer % 5 {
			case 0:
				filter["kinds"] = []int{1059}
			case 1:
				filter["authors"] = []string{secret.Public().Hex()}
			case 2:
				filter["kinds"] = []int{1059}
				filter["authors"] = []string{secret.Public().Hex()}
			case 3:
				filter["#p"] = []string{secret.Public().Hex()}
			}
			if err := connection.WriteJSON([]any{"REQ", fmt.Sprintf("r%d-%d", peer, index%4), filter}); err != nil {
				t.Fatal(err)
			}
			if index > 0 {
				if err := connection.WriteJSON([]any{"CLOSE", fmt.Sprintf("r%d-%d", peer, (index+3)%4)}); err != nil {
					t.Fatal(err)
				}
			}
		}
		event := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Tags: nostr.Tags{{"p", secret.Public().Hex()}}, Content: fmt.Sprintf("isolated dispatcher %d", index)}
		if err := event.Sign(secret); err != nil {
			t.Fatal(err)
		}
		if err := sockets[0].WriteJSON([]any{"EVENT", event}); err != nil {
			t.Fatal(err)
		}
		time.Sleep(3 * time.Millisecond)
	}
	limit := time.Now().Add(5 * time.Second)
	for acknowledgements.Load() < 160 && time.Now().Before(limit) {
		time.Sleep(10 * time.Millisecond)
	}
	if acknowledgements.Load() != 160 {
		t.Fatalf("only %d/160 publications completed", acknowledgements.Load())
	}
	t.Logf("native connections=8 publications=160 subscriptions=1280 completion_ms=%d", time.Since(started).Milliseconds())
}

// Four 176-frame stored replies match the previous four 2-MiB application
// results after envelopes. A separate control connection must complete reads
// while all four replies are delivered, and reopening must retain every event.
func TestNativeRelayConcurrentStoredRepliesAndReconnect(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.db")
	url, stop := startNative(t, path)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	secret := nostr.Generate()
	const groups, parts = 4, 176
	writers := make([]*nostr.Relay, groups)
	expected := make([]map[nostr.ID]bool, groups)
	var encoded atomic.Int64
	var seeded atomic.Int64
	var work sync.WaitGroup
	var failure atomic.Bool
	seedStarted := time.Now()
	for group := range groups {
		writer, err := nostr.RelayConnect(ctx, url, nostr.RelayOptions{})
		if err != nil {
			t.Fatal(err)
		}
		writers[group] = writer
		expected[group] = make(map[nostr.ID]bool)
		for index := range parts {
			event := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Tags: nostr.Tags{{"p", secret.Public().Hex()}, {"X", fmt.Sprintf("%064x", group)}}, Content: fmt.Sprintf("%04d", index) + strings.Repeat("x", 32<<10)}
			if err := event.Sign(secret); err != nil {
				t.Fatal(err)
			}
			expected[group][event.ID] = true
			encoded.Add(int64(len(event.String())))
			// All four producers stream their frames without serial relay-ACK waits,
			// just as the coordinator does. Each Publish still verifies its own ACK.
			work.Go(func() {
				if err := writer.Publish(ctx, event); err != nil {
					if !failure.Swap(true) {
						t.Error(err)
					}
					return
				}
				seeded.Add(1)
			})
		}
	}
	work.Wait()
	for _, writer := range writers {
		_ = writer.Close()
	}
	if failure.Load() {
		t.Logf("stored publications completed=%d/%d", seeded.Load(), groups*parts)
		t.FailNow()
	}
	read := func(url string, group int) error {
		connection, _, err := websocket.DefaultDialer.Dial(url, nil)
		if err != nil {
			return err
		}
		defer connection.Close()
		_ = connection.SetReadDeadline(time.Now().Add(10 * time.Second))
		if err := connection.WriteJSON([]any{"REQ", "stored", map[string]any{"kinds": []int{1059}, "#X": []string{fmt.Sprintf("%064x", group)}, "limit": 1024}}); err != nil {
			return err
		}
		seen := make(map[nostr.ID]bool)
		for {
			var message []json.RawMessage
			if err := connection.ReadJSON(&message); err != nil {
				return err
			}
			if string(message[0]) == `"EOSE"` {
				break
			}
			if string(message[0]) != `"EVENT"` {
				continue
			}
			var event nostr.Event
			if err := json.Unmarshal(message[2], &event); err != nil {
				return err
			}
			if !expected[group][event.ID] || !event.VerifySignature() {
				return fmt.Errorf("stored event failed exact verification")
			}
			seen[event.ID] = true
		}
		if len(seen) != parts {
			return fmt.Errorf("incomplete stored reply: %d/%d", len(seen), parts)
		}
		return nil
	}
	seedMs := time.Since(seedStarted).Milliseconds()
	started := time.Now()
	for group := range groups {
		work.Go(func() {
			if err := read(url, group); err != nil {
				t.Error(err)
			}
		})
	}
	control := dialNative(t, url)
	var maxControl time.Duration
	acknowledged := 0
	for index := range 12 {
		_ = control.SetReadDeadline(time.Now().Add(3 * time.Second))
		call := time.Now()
		event := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Content: fmt.Sprintf("concurrent control %d", index)}
		if err := event.Sign(secret); err != nil {
			t.Fatal(err)
		}
		if err := control.WriteJSON([]any{"EVENT", event}); err != nil {
			t.Fatal(err)
		}
		if err := control.WriteJSON([]any{"REQ", fmt.Sprint(index), map[string]any{"ids": []string{nostr.ID{}.Hex()}}}); err != nil {
			t.Fatal(err)
		}
		for {
			var message []json.RawMessage
			if err := control.ReadJSON(&message); err != nil {
				t.Fatal(err)
			}
			if string(message[0]) == `"OK"` && string(message[2]) == "true" {
				acknowledged++
			}
			if string(message[0]) == `"EOSE"` {
				break
			}
		}
		maxControl = max(maxControl, time.Since(call))
	}
	// EOSE can precede the publication ACK because the native handler runs
	// requests concurrently. Their commit completion uses the existing overall
	// publication deadline, separately from each three-second control read.
	deadline, _ := ctx.Deadline()
	_ = control.SetReadDeadline(deadline)
	for acknowledged < 12 {
		var message []json.RawMessage
		if err := control.ReadJSON(&message); err != nil {
			t.Fatal(err)
		}
		if string(message[0]) == `"OK"` && string(message[2]) == "true" {
			acknowledged++
		}
	}
	work.Wait()
	_ = control.Close()
	stop()
	url, _ = startNative(t, path)
	for group := range groups {
		if err := read(url, group); err != nil {
			t.Fatal(err)
		}
	}
	t.Logf("native stored_groups=4 parts=704 encoded_event_bytes=%d seed_ms=%d delivery_ms=%d control_reads=12 max_control_ms=%d reopened_parts=704", encoded.Load(), seedMs, time.Since(started).Milliseconds(), maxControl.Milliseconds())
}

func TestNativeRecoveryPersistsAndRejectsUnrelatedKinds(t *testing.T) {
	path := filepath.Join(t.TempDir(), "events.db")
	endpoint, stop := startNative(t, path)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	writer, err := nostr.RelayConnect(ctx, endpoint, nostr.RelayOptions{})
	if err != nil {
		t.Fatal(err)
	}
	key := nostr.Generate()
	expected := make(map[nostr.ID]string)
	for _, kind := range []nostr.Kind{78, 1059} {
		event := nostr.Event{Kind: kind, CreatedAt: nostr.Now(), Tags: nostr.Tags{{"p", key.Public().Hex()}}, Content: strings.Repeat("x", 44<<10)}
		if kind == 78 {
			event.Tags = nostr.Tags{{"d", "arket.recovery.v2:mutinynet:arket-local-v1"}}
		}
		if err := event.Sign(key); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if err := writer.Publish(ctx, event); err != nil {
				t.Fatal(err)
			}
		}
		expected[event.ID] = event.String()
	}
	refused := nostr.Event{Kind: 1, CreatedAt: nostr.Now(), Content: "not Arket transport"}
	if err := refused.Sign(key); err != nil {
		t.Fatal(err)
	}
	if err := writer.Publish(ctx, refused); err == nil {
		t.Fatal("accepted unrelated social publication")
	}
	_ = writer.Close()
	stop()
	endpoint, _ = startNative(t, path)
	reader := dialNative(t, endpoint)
	defer reader.Close()
	_ = reader.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := reader.WriteJSON([]any{"REQ", "private", map[string]any{"kinds": []int{78}, "limit": 1}}); err != nil {
		t.Fatal(err)
	}
	var auth []json.RawMessage
	if err := reader.ReadJSON(&auth); err != nil || string(auth[0]) != `"AUTH"` {
		t.Fatal("missing private read challenge", err)
	}
	var challenge string
	if err := json.Unmarshal(auth[1], &challenge); err != nil {
		t.Fatal(err)
	}
	event := nostr.Event{Kind: 22242, CreatedAt: nostr.Now(), Tags: nostr.Tags{{"relay", endpoint}, {"challenge", challenge}}}
	if err := event.Sign(key); err != nil {
		t.Fatal(err)
	}
	if err := reader.WriteJSON([]any{"AUTH", event}); err != nil {
		t.Fatal(err)
	}
	for {
		if err := reader.ReadJSON(&auth); err != nil {
			t.Fatal(err)
		}
		if string(auth[0]) == `"OK"` {
			if string(auth[2]) != "true" {
				t.Fatal("owner auth refused")
			}
			break
		}
		if string(auth[0]) != `"CLOSED"` {
			t.Fatal("unexpected response", string(auth[0]))
		}
	}
	if err := reader.WriteJSON([]any{"REQ", "recover", map[string]any{"authors": []string{key.Public().Hex()}, "limit": 100}}); err != nil {
		t.Fatal(err)
	}
	for {
		var message []json.RawMessage
		if err := reader.ReadJSON(&message); err != nil {
			t.Fatal(err)
		}
		if string(message[0]) == `"EOSE"` {
			break
		}
		if string(message[0]) != `"EVENT"` {
			continue
		}
		var event nostr.Event
		if err := json.Unmarshal(message[2], &event); err != nil {
			t.Fatal(err)
		}
		if expected[event.ID] != event.String() || !event.VerifySignature() {
			t.Fatal("recovered different bytes or an unaccepted event")
		}
		delete(expected, event.ID)
	}
	if len(expected) != 0 {
		t.Fatal("acknowledged recovery disappeared after process restart")
	}
}

const onionHost = "aeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaeaqcaibaea37ead.onion"

func TestNativeRelayIdentityConfig(t *testing.T) {
	requireRelayFixtures(t)
	for _, tc := range []struct {
		url, key string
		valid    bool
	}{
		{"ws://" + onionHost + "/relay", nostr.Generate().Public().Hex(), true},
		{"ws://" + strings.Replace(onionHost, "37ead", "37fad", 1) + "/relay", "", false},
		{"ws://example.org/relay", "", false},
		{"wss://relay.example.org", "nsec1notapublickey", false},
		{"wss://relay.example.org", strings.Repeat("0", 64), false},
	} {
		args := []string{"../../../scripts/relay.mjs", "--db", t.TempDir(), "--config-only", "--service-url", tc.url}
		if tc.key != "" {
			args = append(args, "--relay-pubkey", tc.key)
		}
		if out, err := exec.Command("node", args...).CombinedOutput(); (err == nil) != tc.valid {
			t.Errorf("service URL %q valid=%t: %v %s", tc.url, tc.valid, err, out)
		}
	}
}

func TestNativeOptionalAuthUsesCanonicalURLWithoutBlockingPublicReads(t *testing.T) {
	const direct = "relay.arket.example"
	const canonical = "wss://" + direct + "/relay"
	const onion = "ws://" + onionHost + "/relay"
	self := nostr.Generate().Public().Hex()
	endpoint, _ := startNative(t, filepath.Join(t.TempDir(), "lmdb"), "--service-url", canonical, "--relay-pubkey", self)
	// Exercise the same plain loopback socket a TLS proxy and a Tor hidden
	// service forward to. Neither front door gets its own relay identity.
	for _, host := range []string{direct, onionHost} {
		req, err := http.NewRequest(http.MethodGet, strings.Replace(endpoint, "ws:", "http:", 1)+"/relay", nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Host = host
		req.Header.Set("Accept", "application/nostr+json")
		client := http.Client{Timeout: 5 * time.Second}
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		var info struct {
			Self string `json:"self"`
			NIPs []int  `json:"supported_nips"`
		}
		err = json.NewDecoder(res.Body).Decode(&info)
		res.Body.Close()
		if err != nil || res.StatusCode != http.StatusOK || info.Self != self || !slices.Contains(info.NIPs, 40) || !slices.Contains(info.NIPs, 42) {
			t.Fatalf("unexpected NIP-11 at %s: %+v %v", host, info, err)
		}
	}
	for _, tc := range []struct {
		host string
		tags nostr.Tags
		want bool
	}{
		{direct, nostr.Tags{{"relay", canonical}}, true},
		{onionHost, nostr.Tags{{"relay", onion}, {"relay", canonical}}, true},
		{onionHost, nostr.Tags{{"relay", onion}}, false},
	} {
		conn, _, err := websocket.DefaultDialer.Dial(endpoint+"/relay", http.Header{"Host": {tc.host}})
		if err != nil {
			t.Fatal(err)
		}
		defer conn.Close()
		checkOptionalAuth(t, conn, tc.tags, tc.want)
	}
}

func checkOptionalAuth(t *testing.T, connection *websocket.Conn, tags nostr.Tags, want bool) {
	t.Helper()
	_ = connection.SetReadDeadline(time.Now().Add(5 * time.Second))
	// Stock strfry challenges on demand, rather than identifying every public
	// reader. An explicitly NIP-70-protected write requests optional AUTH.
	key := nostr.Generate()
	protected := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Tags: nostr.Tags{{"-"}}, Content: "protected transport fixture"}
	if err := protected.Sign(key); err != nil {
		t.Fatal(err)
	}
	if err := connection.WriteJSON([]any{"EVENT", protected}); err != nil {
		t.Fatal(err)
	}
	var challenge []json.RawMessage
	if err := connection.ReadJSON(&challenge); err != nil {
		t.Fatal(err)
	}
	if len(challenge) != 2 || string(challenge[0]) != `"AUTH"` {
		t.Fatal("missing optional authentication challenge")
	}
	var value string
	if err := json.Unmarshal(challenge[1], &value); err != nil {
		t.Fatal(err)
	}
	// Public catch-up must still finish before the client authenticates.
	if err := connection.WriteJSON([]any{"REQ", "public", map[string]any{"kinds": []int{1059}, "limit": 1}}); err != nil {
		t.Fatal(err)
	}
	var reply []json.RawMessage
	for {
		if err := connection.ReadJSON(&reply); err != nil {
			t.Fatal(err)
		}
		if string(reply[0]) == `"EOSE"` {
			break
		}
		if string(reply[0]) != `"OK"` {
			t.Fatal("optional AUTH blocked public retrieval")
		}
	}
	event := nostr.Event{Kind: 22242, CreatedAt: nostr.Now(), Tags: append(tags, nostr.Tag{"challenge", value})}
	if err := event.Sign(key); err != nil {
		t.Fatal(err)
	}
	if err := connection.WriteJSON([]any{"AUTH", event}); err != nil {
		t.Fatal(err)
	}
	if err := connection.ReadJSON(&reply); err != nil {
		t.Fatal(err)
	}
	if len(reply) < 3 || string(reply[0]) != `"OK"` || string(reply[2]) != fmt.Sprint(want) {
		t.Fatalf("NIP-42 result for %v, want %t: %s", tags, want, reply)
	}
}

// strfry releases expired event pages for reuse on its periodic cleanup pass.
func TestNativeServiceExpiration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "lmdb")
	endpoint, stop := startNative(t, path)
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	relay, err := nostr.RelayConnect(ctx, endpoint, nostr.RelayOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer relay.Close()
	key := nostr.Generate()
	expiring := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Tags: nostr.Tags{{"expiration", fmt.Sprint(time.Now().Unix() + 3)}}, Content: "service fixture"}
	durable := nostr.Event{Kind: 1059, CreatedAt: nostr.Now(), Tags: nostr.Tags{}, Content: "offline delivery fixture"}
	for _, event := range []*nostr.Event{&expiring, &durable} {
		if err := event.Sign(key); err != nil {
			t.Fatal(err)
		}
		if err := relay.Publish(ctx, *event); err != nil {
			t.Fatal(err)
		}
	}
	filter := nostr.Filter{IDs: []nostr.ID{expiring.ID, durable.ID}}
	for {
		count, _, err := relay.Count(ctx, filter, nostr.SubscriptionOptions{})
		if err != nil {
			t.Fatal(err)
		}
		if count == 1 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("relay retained expired event")
		case <-time.After(500 * time.Millisecond):
		}
	}
	relay.Close()
	stop()
	out, err := exec.Command("../../../.local/strfry", "--config", filepath.Join(path, "strfry.conf"), "scan", fmt.Sprintf(`{"ids":["%s","%s"]}`, expiring.ID.Hex(), durable.ID.Hex())).Output()
	if err != nil || strings.Contains(string(out), expiring.ID.Hex()) || !strings.Contains(string(out), durable.ID.Hex()) {
		t.Fatal("unexpected persisted events after expiry cleanup", err)
	}
}
