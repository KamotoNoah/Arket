package telegram

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

const (
	testToken = "42:abcDEF0123456789-_abcdefgh"
	testName  = "ArketTestBot"
	identity  = `{"ok":true,"result":{"id":42,"is_bot":true,"username":"ArketTestBot"}}`
)

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func response(code int, body string) (*http.Response, error) {
	return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}}, nil
}

func testBot(t *testing.T, handle func(string, *http.Request) (*http.Response, error)) *Bot {
	t.Helper()
	b, err := New(testToken, testName, "")
	if err != nil {
		t.Fatal(err)
	}
	b.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
		prefix := "https://api.telegram.org/bot" + testToken + "/"
		if r.Method != http.MethodPost || r.Header.Get("Content-Type") != "application/json" || !strings.HasPrefix(r.URL.String(), prefix) {
			t.Error("unexpected Telegram request")
			return response(400, "")
		}
		return handle(strings.TrimPrefix(r.URL.String(), prefix), r)
	})
	return b
}

func TestCredentialsAndRedirects(t *testing.T) {
	for _, bad := range []string{"", "123:short", testToken + "/x", testToken + "?test", testToken + "\n"} {
		if _, err := New(bad, testName, ""); err == nil || (bad != "" && strings.Contains(err.Error(), bad)) {
			t.Error("malformed token accepted or leaked")
		}
	}
	for _, bad := range []string{"", "@ArketTestBot", "bot", "username/bot", testName + "?start", strings.Repeat("a", 33)} {
		if _, err := New(testToken, bad, ""); err == nil {
			t.Errorf("invalid username %q accepted", bad)
		}
	}
	for _, msg := range []string{
		strings.Replace(identity, "ArketTestBot", "AnotherBot", 1),
		strings.Replace(identity, "42", "43", 1),
		strings.Replace(identity, `"is_bot":true`, `"is_bot":false`, 1),
		`{"ok":false}`, "bad reply",
	} {
		b := testBot(t, func(string, *http.Request) (*http.Response, error) { return response(200, msg) })
		if status, _ := b.verify(t.Context()); status == 200 || b.Username() != "" {
			t.Error("invalid bot identity accepted")
		}
	}
	calls := 0
	b := testBot(t, func(string, *http.Request) (*http.Response, error) {
		calls++
		r, _ := response(307, "")
		r.Header.Set("Location", "https://example.invalid/")
		return r, nil
	})
	if status, _ := b.verify(t.Context()); status != 307 || calls != 1 {
		t.Error("API redirect followed")
	}
}

func TestOnlyDirectPrivateCommands(t *testing.T) {
	const direct = `"chat":{"id":17,"type":"private"},"from":{"id":17,"is_bot":false}`
	for _, tc := range []struct {
		message      string
		id           int64
		command, arg string
	}{
		{direct + `,"text":"/start@arkETTestBot secret_code-12"`, 17, "start", "secret_code-12"},
		{direct + `,"text":"/stop"`, 17, "stop", ""},
		{direct + `,"text":"/status"`, 17, "status", ""},
		{direct + `,"text":"/help"`, 17, "help", ""},
		{direct + `,"text":"/start"`, 17, "start", ""},
		{direct + `,"text":"/start 123 456"`, 17, "start", ""},
		{direct + `,"text":"/start bad+link"`, 17, "start", ""},
		{direct + `,"text":"/start ` + strings.Repeat("a", 65) + `"`, 17, "start", ""},
		{direct + `,"text":"private user text"`, 17, "unknown", ""},
		{direct + `,"text":"/stop@AnotherBot"`, 0, "", ""},
		{direct + `,"text":"/stop","forward_origin":{}`, 0, "", ""},
		{direct + `,"text":"/start code","via_bot":{"id":12}`, 0, "", ""},
		{direct + `,"text":"/start code","business_connection_id":"id"`, 0, "", ""},
		{strings.Replace(direct, `"private"`, `"group"`, 1) + `,"text":"/start code"`, 0, "", ""},
		{strings.Replace(direct, `"is_bot":false`, `"is_bot":true`, 1) + `,"text":"/stop"`, 0, "", ""},
		{strings.Replace(direct, `"id":17`, `"id":33`, 1) + `,"text":"/stop"`, 0, "", ""},
	} {
		var u update
		if err := json.Unmarshal([]byte(`{"message":{`+tc.message+`}}`), &u); err != nil {
			t.Fatal(err)
		}
		if id, command, arg := u.command(testName); id != tc.id || command != tc.command || arg != tc.arg {
			t.Errorf("parsed %s as %d %q %q", tc.message, id, command, arg)
		}
	}
}

type received struct {
	next, chat   int64
	command, arg string
}

type recorded struct {
	id      int64
	outcome string
	delay   time.Duration
}

type memoryQueue struct {
	offset, failAt int64
	updates        []received
	pending        []*Delivery
	results        []recorded
	complete       func()
}

func (q *memoryQueue) TelegramOffset(context.Context) (int64, error) { return q.offset, nil }
func (q *memoryQueue) TelegramUpdate(_ context.Context, next, chat int64, command, arg string) error {
	if next == q.failAt {
		return errors.New("update failed")
	}
	q.offset = next
	q.updates = append(q.updates, received{next, chat, command, arg})
	return nil
}
func (q *memoryQueue) TelegramNext(context.Context) (*Delivery, error) {
	if len(q.pending) == 0 {
		return nil, nil
	}
	d := q.pending[0]
	q.pending = q.pending[1:]
	return d, nil
}
func (q *memoryQueue) TelegramResult(_ context.Context, id int64, outcome string, after time.Duration) error {
	q.results = append(q.results, recorded{id, outcome, after})
	if len(q.pending) == 0 {
		q.complete()
	}
	return nil
}

func TestUpdateOrderAndRetryAtFirstUncommitted(t *testing.T) {
	q := &memoryQueue{offset: 21, failAt: 24}
	var offsets []int64
	b := testBot(t, func(method string, r *http.Request) (*http.Response, error) {
		var args struct {
			Timeout int
			Offset  int64
			Allowed []string `json:"allowed_updates"`
		}
		if method != "getUpdates" || json.NewDecoder(r.Body).Decode(&args) != nil || args.Timeout != 25 ||
			!slices.Equal(args.Allowed, []string{"message", "my_chat_member"}) {
			t.Error("unexpected poll arguments")
		}
		offsets = append(offsets, args.Offset)
		return response(200, `{"ok":true,"result":[
			{"update_id":20},
			{"update_id":23,"my_chat_member":{"chat":{"id":77,"type":"private"},"new_chat_member":{"status":"kicked"}}},
			{"update_id":21,"message":{"chat":{"id":77,"type":"private"},"from":{"id":77},"text":"/start code"}},
			{"update_id":22,"my_chat_member":{"chat":{"id":77,"type":"private"},"new_chat_member":{"status":"member"}}},
			{"update_id":23},{"update_id":24}]}`)
	})
	if code, _, _ := b.poll(t.Context(), q, 25); code == 200 || q.offset != 23 {
		t.Fatalf("advanced beyond a failed update: %d", q.offset)
	}
	q.failAt = 0
	if code, _, _ := b.poll(t.Context(), q, 25); code != 200 {
		t.Fatal("retry failed")
	}
	want := []received{{22, 77, "start", "code"}, {23, 0, "", ""}, {24, 77, "blocked", ""}, {25, 0, "", ""}}
	if !slices.Equal(q.updates, want) || !slices.Equal(offsets, []int64{21, 23}) {
		t.Fatalf("got updates %v at offsets %v", q.updates, offsets)
	}
}

func TestTradeButtons(t *testing.T) {
	const origin = "https://wallet.example"
	const id = "private-trade-id"
	var lastTag string
	for _, tc := range []struct {
		origin, trade string
		link          bool
	}{
		{origin, id, true}, {origin, id, true},
		{origin, "", false}, {"", id, false}, {"http://localhost:3000", id, false}, {"http://example.onion", id, false},
	} {
		b, err := New(testToken, testName, tc.origin)
		if err != nil {
			t.Fatal(err)
		}
		b.client.Transport = transport(func(r *http.Request) (*http.Response, error) {
			raw, err := io.ReadAll(r.Body)
			var m struct {
				Markup *struct {
					Rows [][]struct{ Text, URL string } `json:"inline_keyboard"`
				} `json:"reply_markup"`
			}
			if err != nil || json.Unmarshal(raw, &m) != nil || strings.Contains(string(raw), id) {
				t.Fatal("invalid payload or exposed trade ID")
			}
			if (m.Markup != nil) != tc.link {
				t.Fatalf("unexpected button for %+v", tc)
			}
			if tc.link {
				rows := m.Markup.Rows
				if len(rows) != 1 || len(rows[0]) != 1 || rows[0][0].Text != "Open trade" {
					t.Fatal("expected a single Open trade button")
				}
				tag, ok := strings.CutPrefix(rows[0][0].URL, origin+"/#trade/")
				if _, err := hex.DecodeString(tag); !ok || err != nil || len(tag) != 64 || tag == lastTag {
					t.Fatal("missing or reused tag")
				}
				digest := sha256.Sum256([]byte(tag[:32] + id))
				if tag[32:] != hex.EncodeToString(digest[:16]) {
					t.Fatal("link does not resolve to this trade")
				}
				lastTag = tag
			}
			return response(200, `{"ok":true,"result":{"chat":{"id":7}}}`)
		})
		if outcome, _ := b.send(t.Context(), &Delivery{ChatID: 7, Text: "Trade updated", TradeID: tc.trade}); outcome != "sent" {
			t.Fatal(outcome)
		}
	}
}

func TestDeliveryOutcomes(t *testing.T) {
	for _, tc := range []struct {
		status  int
		body    string
		outcome string
		after   time.Duration
	}{
		{200, `{"ok":true,"result":{"chat":{"id":7}}}`, "sent", 0},
		{200, `{"ok":false,"error_code":403}`, "blocked", 0},
		{403, "", "blocked", 0},
		{400, "", "failed", 0},
		{429, `{"ok":false,"parameters":{"retry_after":71}}`, "retry", 71 * time.Second},
		{502, "unavailable", "retry", 0},
		{200, "bad response", "retry", 0},
		{0, "", "retry", 0},
	} {
		b := testBot(t, func(method string, r *http.Request) (*http.Response, error) {
			if method != "sendMessage" {
				t.Error("unexpected endpoint")
			}
			if tc.status == 0 {
				return nil, fmt.Errorf("offline %s", r.URL)
			}
			return response(tc.status, tc.body)
		})
		if outcome, after := b.send(t.Context(), &Delivery{ID: 1, ChatID: 7, Text: "Trade updated"}); outcome != tc.outcome || after != tc.after {
			t.Errorf("status %d returned %s %s", tc.status, outcome, after)
		}
	}
}

func TestRunCanDispatchWhileLongPollingAndHonorsRetryAfter(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, stop := context.WithTimeout(t.Context(), 45*time.Second)
		defer stop()
		const text = "Trade 1 · Updates <private>"
		q := &memoryQueue{pending: []*Delivery{{ID: 1, ChatID: 7, Text: text}, {ID: 2, ChatID: 7, Text: text}}, complete: stop}
		var calls []time.Time
		var b *Bot
		b = testBot(t, func(method string, r *http.Request) (*http.Response, error) {
			switch method {
			case "getMe":
				return response(200, identity)
			case "getUpdates":
				var args struct{ Timeout int }
				if json.NewDecoder(r.Body).Decode(&args) != nil {
					t.Error("bad getUpdates request")
				}
				if args.Timeout != 0 {
					<-r.Context().Done()
					return nil, r.Context().Err()
				}
				return response(200, `{"ok":true,"result":[]}`)
			case "sendMessage":
				var input struct {
					ChatID    int64 `json:"chat_id"`
					Text      string
					Protected bool   `json:"protect_content"`
					Parse     string `json:"parse_mode"`
					Preview   struct {
						Disabled bool `json:"is_disabled"`
					} `json:"link_preview_options"`
				}
				if json.NewDecoder(r.Body).Decode(&input) != nil || input.ChatID != 7 || input.Text != text ||
					!input.Protected || !input.Preview.Disabled || input.Parse != "" || b.Username() != testName {
					t.Error("unprotected or unexpected delivery")
				}
				calls = append(calls, time.Now())
				if len(calls) == 1 {
					return response(429, `{"ok":false,"parameters":{"retry_after":3}}`)
				}
				return response(200, `{"ok":true,"result":{"chat":{"id":7}}}`)
			}
			t.Error("unexpected method")
			return response(400, "")
		})
		b.Run(ctx, q)
		if len(calls) != 2 || calls[1].Sub(calls[0]) < 3*time.Second || b.Username() != "" ||
			!slices.Equal(q.results, []recorded{{1, "retry", 3 * time.Second}, {2, "sent", 0}}) {
			t.Fatalf("calls %v, queue results %v", calls, q.results)
		}
	})
}
