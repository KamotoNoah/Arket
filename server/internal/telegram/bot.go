// Package telegram keeps the bot token and all Telegram traffic on the coordinator.
package telegram

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

type Delivery struct {
	ID      int64
	ChatID  int64
	Text    string
	TradeID string `json:"-"`
}

// TelegramUpdate commits a command and its next offset together. TelegramNext
// leases one due message. No database locks need to span a Telegram request.
type Backend interface {
	TelegramOffset(context.Context) (int64, error)
	TelegramUpdate(ctx context.Context, nextOffset, chatID int64, command, argument string) error
	TelegramNext(context.Context) (*Delivery, error)
	TelegramResult(ctx context.Context, id int64, outcome string, retryAfter time.Duration) error
}

type Bot struct {
	client       *http.Client
	token        string
	username     string
	walletOrigin string
	ready        atomic.Bool
}

var (
	validToken    = regexp.MustCompile(`^[1-9][0-9]{0,15}:[a-zA-Z0-9_-]{20,128}$`)
	validUsername = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_]{4,31}$`)
	validLink     = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,64}$`)
)

// primaryOrigin is the first validated wallet origin from the coordinator
// configuration. Never derive a destination from a request or bot command.
func New(token, username, primaryOrigin string) (*Bot, error) {
	if !validToken.MatchString(token) || !validUsername.MatchString(username) {
		return nil, errors.New("invalid Telegram bot token or username")
	}
	if !strings.HasPrefix(primaryOrigin, "https://") {
		primaryOrigin = ""
	}
	return &Bot{token: token, username: username, walletOrigin: primaryOrigin, client: &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Username is safe to use for links only after getMe and a successful poll.
func (b *Bot) Username() string {
	if b.ready.Load() {
		return b.username
	}
	return ""
}

// Never return the URL, raw errors or response descriptions. They can contain
// bot credentials, user input or details of a delivery.
func (b *Bot) call(ctx context.Context, method string, input, output any) (int, time.Duration) {
	timeout := 10 * time.Second
	if method == "getUpdates" {
		timeout = 35 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	body, err := json.Marshal(input)
	if err != nil {
		return 0, 0
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.telegram.org/bot"+b.token+"/"+method, bytes.NewReader(body))
	if err != nil {
		return 0, 0
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := b.client.Do(req)
	if err != nil {
		return 0, 0
	}
	defer resp.Body.Close()
	var reply struct {
		OK         bool            `json:"ok"`
		Result     json.RawMessage `json:"result"`
		Code       int             `json:"error_code"`
		Parameters struct {
			RetryAfter int `json:"retry_after"`
		}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	parsed := err == nil && json.Unmarshal(raw, &reply) == nil
	if resp.StatusCode != 200 || !parsed || !reply.OK {
		code := resp.StatusCode
		if code == 200 {
			code = reply.Code
			if code < 400 || code > 599 {
				code = 0
			}
		}
		after, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		return code, time.Duration(min(86400, max(0, after, reply.Parameters.RetryAfter))) * time.Second
	}
	if len(reply.Result) == 0 || string(reply.Result) == "null" || json.Unmarshal(reply.Result, output) != nil {
		return 0, 0
	}
	return 200, 0
}

type user struct {
	ID       int64
	Bot      bool `json:"is_bot"`
	Username string
}

type chat struct {
	ID   int64
	Type string
}

type update struct {
	ID      int64 `json:"update_id"`
	Message *struct {
		Chat          chat
		From          user
		Text          string
		ForwardOrigin json.RawMessage `json:"forward_origin"`
		ViaBot        *user           `json:"via_bot"`
		Business      string          `json:"business_connection_id"`
	}
	Member *struct {
		Chat chat
		New  struct{ Status string } `json:"new_chat_member"`
	} `json:"my_chat_member"`
}

func (u update) command(username string) (int64, string, string) {
	if m := u.Member; m != nil && m.Chat.Type == "private" && m.Chat.ID > 0 && m.New.Status == "kicked" {
		return m.Chat.ID, "blocked", ""
	}
	m := u.Message
	if m == nil || m.Chat.Type != "private" || m.Chat.ID <= 0 || m.From.ID != m.Chat.ID || m.From.Bot ||
		m.ForwardOrigin != nil || m.ViaBot != nil || m.Business != "" || m.Text == "" {
		return 0, "", ""
	}
	words := strings.Fields(m.Text)
	if len(words) == 0 {
		return 0, "", ""
	}
	command, target, addressed := strings.Cut(words[0], "@")
	if addressed && !strings.EqualFold(target, username) {
		return 0, "", ""
	}
	switch command {
	case "/start":
		if len(words) == 2 && validLink.MatchString(words[1]) {
			return m.Chat.ID, "start", words[1]
		}
		return m.Chat.ID, "start", ""
	case "/stop", "/help", "/status":
		if len(words) == 1 {
			return m.Chat.ID, command[1:], ""
		}
	}
	return m.Chat.ID, "unknown", ""
}

const batchSize = 25

func (b *Bot) poll(ctx context.Context, backend Backend, seconds int) (code int, after time.Duration, more bool) {
	offset, err := backend.TelegramOffset(ctx)
	if err != nil || offset < 0 {
		return 0, 0, false
	}
	var updates []update
	code, after = b.call(ctx, "getUpdates", map[string]any{
		"offset": offset, "timeout": seconds, "limit": batchSize, "allowed_updates": []string{"message", "my_chat_member"},
	}, &updates)
	if code != 200 {
		return code, after, false
	}
	slices.SortFunc(updates, func(a, b update) int { return cmp.Compare(a.ID, b.ID) })
	for _, u := range updates {
		if u.ID < offset {
			continue
		}
		chatID, command, arg := u.command(b.username)
		offset = u.ID + 1
		if offset <= 0 || backend.TelegramUpdate(ctx, offset, chatID, command, arg) != nil {
			return 0, 0, false
		}
	}
	return 200, 0, len(updates) == batchSize
}

func (b *Bot) send(ctx context.Context, d *Delivery) (string, time.Duration) {
	if d.ChatID <= 0 || d.Text == "" || !utf8.ValidString(d.Text) || utf8.RuneCountInString(d.Text) > 4096 {
		return "failed", 0
	}
	var sent struct{ Chat chat }
	payload := map[string]any{
		"chat_id": d.ChatID, "text": d.Text, "protect_content": true,
		"link_preview_options": map[string]bool{"is_disabled": true},
	}
	if b.walletOrigin != "" && d.TradeID != "" {
		// Match noticeTag in web/src/trade/notice-target.ts. Only a hint for
		// the unlocked wallet, never a credential or the full trade ID.
		var nonce [16]byte
		rand.Read(nonce[:])
		salt := hex.EncodeToString(nonce[:])
		digest := sha256.Sum256([]byte(salt + d.TradeID))
		link := b.walletOrigin + "/#trade/" + salt + hex.EncodeToString(digest[:16])
		payload["reply_markup"] = map[string]any{
			"inline_keyboard": [][]map[string]string{{{"text": "Open trade", "url": link}}},
		}
	}
	code, after := b.call(ctx, "sendMessage", payload, &sent)
	switch {
	case code == 200 && sent.Chat.ID == d.ChatID:
		return "sent", 0
	case code == 403:
		return "blocked", 0
	case code == 400 || code == 413:
		return "failed", 0
	case code == 401 || code == 404:
		return "retry", max(after, time.Minute)
	default:
		return "retry", after
	}
}

func wait(ctx context.Context, delay time.Duration) {
	select {
	case <-ctx.Done():
	case <-time.After(delay):
	}
}

func (b *Bot) deliver(ctx, active context.Context, backend Backend) {
	// Keep below Telegram's free broadcast rate. Per-chat ordering and
	// retry eligibility belong to the durable queue. A poll failure stops
	// new claims but lets an in-flight send finish and record its outcome.
	for active.Err() == nil {
		d, err := backend.TelegramNext(active)
		delay := 500 * time.Millisecond
		if err == nil && d != nil {
			outcome, after := b.send(ctx, d)
			err = backend.TelegramResult(ctx, d.ID, outcome, after)
			delay = max(50*time.Millisecond, after)
		}
		if err != nil && active.Err() == nil {
			slog.Warn("Telegram delivery queue unavailable")
			delay = max(delay, 2*time.Second)
		}
		wait(active, delay)
	}
}

func (b *Bot) verify(ctx context.Context) (int, time.Duration) {
	var me user
	code, after := b.call(ctx, "getMe", struct{}{}, &me)
	if code == 200 && (!me.Bot || !strings.HasPrefix(b.token, strconv.FormatInt(me.ID, 10)+":") || !strings.EqualFold(me.Username, b.username)) {
		return 0, 0
	}
	return code, after
}

// Run retries temporary outages independently of the trade service. Process
// queued stop requests before dispatching after a restart.
func (b *Bot) Run(ctx context.Context, backend Backend) {
	defer b.client.CloseIdleConnections()
	delay := time.Second
	for ctx.Err() == nil {
		code, after := b.verify(ctx)
		for more := true; code == 200 && more && ctx.Err() == nil; {
			code, after, more = b.poll(ctx, backend, 0)
		}
		if code == 200 {
			code, after = b.serve(ctx, backend)
			delay = time.Second
		}
		if ctx.Err() != nil {
			return
		}
		slog.Warn("Telegram bot unavailable, retrying", "status", code)
		wait(ctx, max(delay, after))
		delay = min(time.Minute, delay*2)
	}
}

func (b *Bot) serve(ctx context.Context, backend Backend) (int, time.Duration) {
	active, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	b.ready.Store(true)
	go func() {
		defer close(done)
		b.deliver(ctx, active, backend)
	}()
	defer func() {
		b.ready.Store(false)
		cancel()
		<-done
	}()
	verified := time.Now()
	for ctx.Err() == nil {
		if time.Since(verified) >= 5*time.Minute {
			if code, after := b.verify(ctx); code != 200 {
				return code, after
			}
			verified = time.Now()
		}
		if code, after, _ := b.poll(ctx, backend, 25); code != 200 {
			return code, after
		}
	}
	return 0, 0
}
