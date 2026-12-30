package store

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"reflect"

	"github.com/jackc/pgx/v5"
)

type TelegramRequest struct {
	Action      string               `json:"action"`
	Version     string               `json:"version,omitempty"`
	Code        string               `json:"code,omitempty"`
	Preferences *TelegramPreferences `json:"preferences,omitempty"`
}

type TelegramStatus struct {
	Available   bool                `json:"available"`
	Linked      bool                `json:"linked"`
	Bot         string              `json:"bot,omitempty"`
	Link        string              `json:"link,omitempty"`
	ExpiresAt   int64               `json:"expiresAt,omitempty"`
	Version     string              `json:"version"`
	Preferences TelegramPreferences `json:"preferences"`
}

type TelegramRefusal string

func (e TelegramRefusal) Error() string { return string(e) }

const (
	tgUnavailable TelegramRefusal = "Telegram alerts are unavailable on this coordinator. Try again later."
	tgChanged     TelegramRefusal = "These settings changed. Reopen Telegram alerts to see the latest settings."
	tgInvalid     TelegramRefusal = "Check the alert settings and try again."
	tgExpired     TelegramRefusal = "This link has expired. Connect Telegram again to get a new code."
	tgConnected                   = "Arket is connected. Manage alerts in Settings or send /stop to disconnect. Never share a recovery phrase or approve a payment in Telegram."
	tgTest                        = "Arket test alert. This chat is connected. Send /stop to disconnect."
)

func telegramSecret() string {
	var key [32]byte
	rand.Read(key[:])
	return base64.RawURLEncoding.EncodeToString(key[:])
}

func telegramHash(value string) string {
	hash := sha256.Sum256([]byte(value))
	return hex.EncodeToString(hash[:])
}

func telegramCode() (string, error) {
	n, err := rand.Int(rand.Reader, big.NewInt(1_000_000))
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%06d", n), nil
}

// Only the bot and the alert settings API use this lock. Financial commands
// never wait for Telegram. The dispatcher and preference changes serialize here.
func lockTelegram(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `SELECT 1 FROM arket_v1.telegram_state WHERE singleton FOR UPDATE`)
	return err
}

func (s *Store) TelegramSettings(ctx context.Context, account, bot string, req TelegramRequest) (TelegramStatus, error) {
	blank := TelegramStatus{Available: bot != "", Bot: bot, Preferences: TelegramPreferences{Trades: true, Rules: []TelegramRule{}}}
	if req.Action != "save" && (req.Code != "" || req.Preferences != nil && (req.Action != "link" || !req.Preferences.Valid())) {
		return blank, tgInvalid
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return blank, err
	}
	defer tx.Rollback(ctx)
	if req.Action != "status" {
		if err = lockTelegram(ctx, tx); err != nil {
			return blank, err
		}
	}
	var chat, pending int64
	var codeHash string
	var recent, limited bool
	status := blank
	err = tx.QueryRow(ctx, `SELECT version,preferences,coalesce(chat_id,0),coalesce(pending_chat,0),
	    coalesce(code_hash,''),coalesce(floor(extract(epoch from expires_at))::bigint,0),
	    coalesce(expires_at>now()+interval '9 minutes 30 seconds',false),
	    coalesce(last_test>now()-interval '30 seconds',false)
	    FROM arket_v1.telegram_subscriptions WHERE account=$1 AND (chat_id IS NOT NULL OR expires_at>now())`, account).
		Scan(&status.Version, &status.Preferences, &chat, &pending, &codeHash, &status.ExpiresAt, &recent, &limited)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return blank, err
	}
	status.Linked = chat > 0
	if req.Action == "status" {
		return status, nil
	}
	if status.Version != req.Version {
		if status.Version == "" && req.Code != "" {
			return blank, tgExpired
		}
		return blank, tgChanged
	}
	if bot == "" && req.Action != "disconnect" {
		return blank, tgUnavailable
	}
	version := telegramSecret()
	switch req.Action {
	case "disconnect":
		_, err = tx.Exec(ctx, `DELETE FROM arket_v1.telegram_subscriptions WHERE account=$1`, account)
		status = blank
	case "link":
		if status.Linked {
			return blank, tgChanged
		}
		if recent {
			return blank, TelegramRefusal("Wait 30 seconds before requesting another link.")
		}
		secret := telegramSecret()
		if _, err = tx.Exec(ctx, `DELETE FROM arket_v1.telegram_subscriptions WHERE account=$1`, account); err != nil {
			return blank, err
		}
		status = blank
		if req.Preferences != nil {
			status.Preferences = *req.Preferences
			if status.Preferences.Rules == nil {
				status.Preferences.Rules = []TelegramRule{}
			}
		}
		status.Version = version
		status.Link = "https://t.me/" + bot + "?start=" + secret
		err = tx.QueryRow(ctx, `INSERT INTO arket_v1.telegram_subscriptions(account,version,preferences,link_hash,expires_at)
			VALUES($1,$2,$3,$4,now()+interval '10 minutes') RETURNING floor(extract(epoch from expires_at))::bigint`,
			account, version, status.Preferences, telegramHash(secret)).Scan(&status.ExpiresAt)
	case "save":
		if req.Preferences == nil || !req.Preferences.Valid() || status.Linked && req.Code != "" {
			return blank, tgInvalid
		}
		if !status.Linked {
			if status.Version == "" {
				return blank, tgExpired
			}
			if pending == 0 {
				return blank, TelegramRefusal("Start the bot in a private Telegram chat first.")
			}
			if len(req.Code) != 6 || subtle.ConstantTimeCompare([]byte(telegramCodeHash(status.Version, req.Code)), []byte(codeHash)) != 1 {
				var failures int
				err = tx.QueryRow(ctx, `UPDATE arket_v1.telegram_subscriptions SET failures=failures+1 WHERE account=$1 RETURNING failures`, account).Scan(&failures)
				if err != nil {
					return blank, err
				}
				if failures >= 5 {
					if _, err = tx.Exec(ctx, `DELETE FROM arket_v1.telegram_subscriptions WHERE account=$1`, account); err != nil {
						return blank, err
					}
				}
				if err = tx.Commit(ctx); err != nil {
					return blank, err
				}
				if failures >= 5 {
					return blank, tgExpired
				}
				return blank, TelegramRefusal("That code doesn't match. Enter the six digits sent by the bot.")
			}
			chat = pending
		}
		keepTrades := status.Linked && status.Preferences.Trades && req.Preferences.Trades
		keepOffers := status.Linked && status.Preferences.Offers && req.Preferences.Offers &&
			reflect.DeepEqual(status.Preferences.Rules, req.Preferences.Rules)
		status.Preferences = *req.Preferences
		if status.Preferences.Rules == nil {
			status.Preferences.Rules = []TelegramRule{}
		}
		status.Version = version
		status.Linked = true
		status.ExpiresAt = 0
		// Keep the original lease, attempts and position of deliveries whose
		// subscription did not change. Never revive a prior version or chat.
		if keepTrades || keepOffers {
			if _, err = tx.Exec(ctx, `UPDATE arket_v1.telegram_outbox SET version=$2
				WHERE account=$1 AND version=$3 AND chat_id=$4 AND (
				 ($5 AND (event_key LIKE 'trade:%' OR event_key LIKE 'pairing:%')) OR
				 ($6 AND event_key LIKE 'listing:%'))`, account, version, req.Version, chat, keepTrades, keepOffers); err != nil {
				return blank, err
			}
		}
		// The dispatcher may be behind. Advance only the changed channel's
		// cutoff. The offer cursor lives with its filters, outside the wire type.
		_, err = tx.Exec(ctx, `WITH discarded AS (
			DELETE FROM arket_v1.telegram_outbox WHERE account=$1 AND version<>$2
		), head AS (SELECT coalesce(max(seq),0) AS latest FROM arket_v1.events)
		UPDATE arket_v1.telegram_subscriptions SET version=$2,chat_id=$4,
			preferences=$3::jsonb || jsonb_build_object('offersSince',
			  CASE WHEN $6 THEN coalesce((preferences->>'offersSince')::bigint,since_seq) ELSE latest END),
			link_hash=NULL,code_hash=NULL,pending_chat=NULL,expires_at=NULL,failures=0,
			since_seq=CASE WHEN $5 THEN since_seq ELSE latest END
			FROM head WHERE account=$1`, account, version, status.Preferences, chat, keepTrades, keepOffers)
		if err == nil && pending != 0 {
			err = enqueueTelegram(ctx, tx, chat, account, version, "linked", tgConnected)
		}
	case "test":
		if !status.Linked {
			return blank, tgChanged
		}
		if limited {
			return blank, TelegramRefusal("Wait 30 seconds before sending another test.")
		}
		_, err = tx.Exec(ctx, `UPDATE arket_v1.telegram_subscriptions SET last_test=now() WHERE account=$1`, account)
		if err == nil {
			err = enqueueTelegram(ctx, tx, chat, account, status.Version, "test:"+version, tgTest)
		}
	default:
		return blank, tgInvalid
	}
	if err != nil {
		return blank, err
	}
	return status, tx.Commit(ctx)
}

func telegramCodeHash(version, code string) string { return telegramHash(version + ":" + code) }

// Consume only already authenticated, dual-signed recovery records for opted-in
// accounts. The archive's per-account commit order makes the cursor restartable.
// No bot, queue or subscription lookup is added to the financial write path.
func syncTelegramParticipants(ctx context.Context, tx pgx.Tx) error {
	_, err := tx.Exec(ctx, `WITH fresh AS MATERIALIZED (
	  SELECT s.account,r.recovery_seq,b.trade_id,b.actor
	  FROM arket_v1.telegram_subscriptions s
	  JOIN arket_v1.commands r ON r.actor=s.account AND r.command_id LIKE 'recovery:%' AND r.recovery_seq>s.recovery_seq
	  CROSS JOIN LATERAL jsonb_to_record(convert_from(r.result,'UTF8')::jsonb->'recovery') AS b(account text,trade_id text,actor text)
	  WHERE s.chat_id IS NOT NULL AND b.account=s.account
	), added AS (
	  INSERT INTO arket_v1.telegram_participants(account,trade_id,actor)
	  SELECT DISTINCT account,trade_id,actor FROM fresh
	  ON CONFLICT DO NOTHING
	)
	UPDATE arket_v1.telegram_subscriptions s SET recovery_seq=a.last
	FROM (SELECT account,max(recovery_seq) AS last FROM fresh GROUP BY account) a
	WHERE s.account=a.account`)
	return err
}
