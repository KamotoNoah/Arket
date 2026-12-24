package store

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"arket/server/internal/telegram"
	"github.com/jackc/pgx/v5"
)

// Offsets and chat approvals are scoped to one bot. Rotating a token for
// the same bot is safe. A different bot must start with fresh consent.
func (s *Store) BindTelegramBot(ctx context.Context, id string) error {
	tag, err := s.Pool.Exec(ctx, `UPDATE arket_v1.telegram_state
		SET bot_id=$1,
		    update_offset=CASE WHEN bot_id=$1 THEN update_offset ELSE 0 END,
		    last_update=CASE WHEN bot_id=$1 THEN last_update END
		WHERE singleton AND (bot_id IS NULL OR bot_id=$1 OR
		    (NOT EXISTS(SELECT FROM arket_v1.telegram_subscriptions) AND NOT EXISTS(SELECT FROM arket_v1.telegram_outbox)))`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("Telegram subscriptions belong to a different bot")
	}
	return nil
}

func (s *Store) MonitorTelegram(ctx context.Context) {
	lastCleanup := time.Time{}
	for ctx.Err() == nil {
		if time.Since(lastCleanup) > time.Minute {
			if _, err := s.Pool.Exec(ctx, `DELETE FROM arket_v1.telegram_subscriptions WHERE expires_at<=now()`); err == nil {
				lastCleanup = time.Now()
			}
		}
		more, err := s.DispatchTelegramEvents(ctx)
		delay := 2 * time.Second
		if err != nil && ctx.Err() == nil {
			slog.Warn("Telegram event processing unavailable, retrying")
			delay = 5 * time.Second
		} else if more {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
	}
}

func (s *Store) TelegramOffset(ctx context.Context) (int64, error) {
	var offset int64
	// Telegram can pick a new random update ID after a week of silence.
	err := s.Pool.QueryRow(ctx, `SELECT CASE WHEN last_update<now()-interval '6 days' THEN 0 ELSE update_offset END
	 FROM arket_v1.telegram_state WHERE singleton`).Scan(&offset)
	return offset, err
}

const tgHelp = "Arket sends alerts only. To connect, open Settings → Telegram alerts in Arket. Use /status to check this chat or /stop to disconnect. Never send passwords, recovery phrases or payment details."
const tgStart = "That link is invalid, already used or expired. Open Settings → Telegram alerts in Arket for a new link."
const tgStop = "Disconnected. This chat will no longer receive Arket alerts."

func telegramCodeMessage(code string) string {
	return "Your Arket confirmation code is " + code + ". Enter it only in Telegram alerts in Arket. If you didn't request this, send /stop."
}

func (s *Store) TelegramUpdate(ctx context.Context, nextOffset, chat int64, command, token string) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE arket_v1.telegram_state SET update_offset=$1,last_update=now()
		WHERE singleton AND (update_offset<$1 OR last_update<now()-interval '6 days')`, nextOffset)
	if err != nil || tag.RowsAffected() == 0 {
		return err
	}
	if chat > 0 {
		if err = telegramCommand(ctx, tx, chat, command, token, nextOffset); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func telegramCommand(ctx context.Context, tx pgx.Tx, chat int64, command, token string, offset int64) error {
	reply := tgHelp
	account, version := "", ""
	key := "reply:" + strconv.FormatInt(offset, 10)
	switch command {
	case "stop", "blocked":
		if err := forgetTelegramChat(ctx, tx, chat); err != nil {
			return err
		}
		if command == "blocked" {
			return nil
		}
		reply = tgStop
	case "start", "status":
		var linked, pending bool
		err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM arket_v1.telegram_subscriptions WHERE chat_id=$1),
			EXISTS(SELECT FROM arket_v1.telegram_subscriptions WHERE pending_chat=$1 AND expires_at>now())`, chat).Scan(&linked, &pending)
		if err != nil {
			return err
		}
		switch {
		case linked:
			reply = "Connected to Arket. Change alerts in Settings or send /stop to disconnect."
		case pending:
			reply = "Enter the code in Arket to finish connecting, or send /stop to cancel."
		case command == "status":
			reply = "This chat is not connected. Open Settings → Telegram alerts in Arket to start."
		case token != "":
			if _, err = tx.Exec(ctx, `DELETE FROM arket_v1.telegram_subscriptions WHERE pending_chat=$1 AND expires_at<=now()`, chat); err != nil {
				return err
			}
			err = tx.QueryRow(ctx, `UPDATE arket_v1.telegram_subscriptions SET pending_chat=$1,link_hash=NULL
				WHERE link_hash=$2 AND expires_at>now() AND pending_chat IS NULL RETURNING account,version`, chat, telegramHash(token)).Scan(&account, &version)
			if errors.Is(err, pgx.ErrNoRows) {
				reply = tgStart
				break
			}
			if err != nil {
				return err
			}
			code, err := telegramCode()
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `UPDATE arket_v1.telegram_subscriptions SET code_hash=$2 WHERE account=$1`, account, telegramCodeHash(version, code)); err != nil {
				return err
			}
			key = "code"
			reply = telegramCodeMessage(code)
		}
	}
	// Coalesce unsolicited commands rather than letting a single chat fill
	// the delivery queue. Codes and event alerts have their own exact keys.
	if account == "" {
		if _, err := tx.Exec(ctx, `DELETE FROM arket_v1.telegram_outbox WHERE chat_id=$1 AND account IS NULL`, chat); err != nil {
			return err
		}
	}
	return enqueueTelegram(ctx, tx, chat, account, version, key, reply)
}

func forgetTelegramChat(ctx context.Context, tx pgx.Tx, chat int64) error {
	if _, err := tx.Exec(ctx, `DELETE FROM arket_v1.telegram_subscriptions WHERE chat_id=$1 OR pending_chat=$1`, chat); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `DELETE FROM arket_v1.telegram_outbox WHERE chat_id=$1`, chat)
	return err
}

func enqueueTelegram(ctx context.Context, tx pgx.Tx, chat int64, account, version, key, body string) error {
	// An online buyer normally opens the payment window automatically.
	// Give that transition a chance to supersede the invitation to return.
	delay := 0
	if strings.HasPrefix(key, "pairing:") {
		delay = 5
	}
	_, err := tx.Exec(ctx, `INSERT INTO arket_v1.telegram_outbox(chat_id,account,version,event_key,body,available_at)
	 VALUES($1,nullif($2,''),$3,$4,$5,now()+$6*interval '1 second') ON CONFLICT DO NOTHING`, chat, account, version, key, body, delay)
	return err
}

// A short lease recovers a crashed worker. Acking a send removes its content.
// The external API has no idempotency key, so a lost reply can cause a retry.
func (s *Store) TelegramNext(ctx context.Context) (*telegram.Delivery, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	for range 32 {
		var d telegram.Delivery
		var key string
		var valid bool
		err = tx.QueryRow(ctx, `SELECT q.id,q.chat_id,q.body,q.event_key,
		  q.attempts<10 AND q.created_at>now()-interval '24 hours' AND
		  (q.account IS NULL OR EXISTS(SELECT FROM arket_v1.telegram_subscriptions s
		  WHERE s.account=q.account AND s.version=q.version AND
		    (s.chat_id=q.chat_id OR (q.event_key='code' AND s.pending_chat=q.chat_id AND s.expires_at>now()))))
		  FROM arket_v1.telegram_outbox q WHERE q.available_at<=now()
		  AND NOT EXISTS(SELECT FROM arket_v1.telegram_outbox p WHERE p.chat_id=q.chat_id AND p.id<q.id)
		  ORDER BY q.available_at,q.id LIMIT 1 FOR UPDATE SKIP LOCKED`).Scan(&d.ID, &d.ChatID, &d.Text, &key, &valid)
		if errors.Is(err, pgx.ErrNoRows) {
			break
		}
		if err != nil {
			return nil, err
		}
		kind, ref, _ := strings.Cut(key, ":")
		if valid && (kind == "listing" || kind == "pairing") {
			id, revision, ok := strings.Cut(ref, ":")
			if !ok {
				return nil, errors.New("invalid queued trade revision")
			}
			err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM arket_v1.trades t
			 WHERE t.id=$1 AND t.revision::text=$2 AND (
			   ($3='pairing' AND t.state='matched') OR
			   ($3='listing' AND t.state='listed' AND
			    (coalesce((t.details::jsonb->>'publicUntil')::bigint,0)=0 OR (t.details::jsonb->>'publicUntil')::bigint>extract(epoch from now())))))`, id, revision, kind).Scan(&valid)
			if err != nil {
				return nil, err
			}
			if kind == "pairing" {
				d.TradeID = id
			}
		}
		if valid && kind == "trade" {
			seq, err := strconv.ParseInt(ref, 10, 64)
			if err != nil {
				return nil, errors.New("invalid Telegram event sequence")
			}
			// Recover the target from the original event, never from the short
			// reference in the message. Don't retry chats after the room closes.
			err = tx.QueryRow(ctx, `SELECT e.trade_id, e.action IS DISTINCT FROM 'chat' OR
			  t.state IN ('matched','funded','payment_sent','cancelling')
			  FROM arket_v1.events e JOIN arket_v1.trades t ON t.id=e.trade_id
			  WHERE e.seq=$1`, seq).Scan(&d.TradeID, &valid)
			if errors.Is(err, pgx.ErrNoRows) {
				valid = false
			} else if err != nil {
				return nil, err
			}
		}
		if !valid {
			if _, err = tx.Exec(ctx, `DELETE FROM arket_v1.telegram_outbox WHERE id=$1`, d.ID); err != nil {
				return nil, err
			}
			continue
		}
		if _, err = tx.Exec(ctx, `UPDATE arket_v1.telegram_outbox SET attempts=attempts+1,available_at=now()+interval '45 seconds' WHERE id=$1`, d.ID); err != nil {
			return nil, err
		}
		return &d, tx.Commit(ctx)
	}
	return nil, tx.Commit(ctx)
}

func (s *Store) TelegramResult(ctx context.Context, id int64, outcome string, after time.Duration) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err = lockTelegram(ctx, tx); err != nil {
		return err
	}
	var chat int64
	var attempts int
	err = tx.QueryRow(ctx, `SELECT chat_id,attempts FROM arket_v1.telegram_outbox WHERE id=$1 FOR UPDATE`, id).Scan(&chat, &attempts)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	switch outcome {
	case "blocked":
		err = forgetTelegramChat(ctx, tx, chat)
	case "retry":
		seconds := max(int64(after/time.Second), int64(1<<min(attempts, 9)))
		_, err = tx.Exec(ctx, `UPDATE arket_v1.telegram_outbox SET available_at=now()+$2*interval '1 second' WHERE id=$1`, id, seconds)
	case "sent", "failed":
		if _, err = tx.Exec(ctx, `DELETE FROM arket_v1.telegram_outbox WHERE id=$1`, id); err == nil {
			_, err = tx.Exec(ctx, `UPDATE arket_v1.telegram_outbox SET available_at=now()+interval '1 second'
			 WHERE chat_id=$1 AND available_at<now()+interval '1 second'`, chat)
		}
	default:
		return errors.New("unknown Telegram delivery result")
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}
