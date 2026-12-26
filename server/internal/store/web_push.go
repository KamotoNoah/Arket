package store

import (
	"context"
	_ "embed"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

//go:embed web_push.sql
var webPushSchema string

// Web Push is optional. Keep the existing deployment and read-only preflight
// usable without granting an operator new privileges when it is not enabled.
func (s *Store) InitializeWebPush(ctx context.Context, publicKey string) error {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(186203)"); err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, webPushSchema); err != nil {
		return err
	}
	// A browser subscription is restricted to its VAPID application key.
	// Rotation requires fresh, explicit opt-in.
	if _, err = tx.Exec(ctx, "DELETE FROM arket_v1.web_push_subscriptions WHERE public_key<>$1 OR expires_at<=now()", publicKey); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

type WebPushRequest struct {
	Action   string `json:"action"`
	Endpoint string `json:"endpoint,omitempty"`
}

type WebPushStatus struct {
	Available  bool   `json:"available"`
	PublicKey  string `json:"publicKey,omitempty"`
	Subscribed bool   `json:"subscribed"`
	Expires    int64  `json:"expires,omitempty"`
}

var ErrWebPushSettings = errors.New("check browser alerts for this device")

func (s *Store) WebPushSettings(ctx context.Context, account, publicKey, digest string, req WebPushRequest) (WebPushStatus, error) {
	out := WebPushStatus{Available: publicKey != "", PublicKey: publicKey}
	if publicKey == "" || req.Endpoint == "" {
		if req.Action != "status" {
			return out, ErrWebPushSettings
		}
		return out, nil
	}
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return out, err
	}
	defer tx.Rollback(ctx)
	if req.Action != "status" {
		// A valid old subscribe proof must never undo a subsequent unsubscribe,
		// even across restarts. Keep only its digest for the proof lifetime.
		tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.web_push_proofs(digest,expires_at)
			VALUES($1,now()+interval '3 minutes') ON CONFLICT DO NOTHING`, digest)
		if err != nil {
			return out, err
		}
		if tag.RowsAffected() != 1 {
			return out, ErrWebPushSettings
		}
		if _, err = tx.Exec(ctx, "SELECT pg_advisory_xact_lock(186203,hashtext($1))", account); err != nil {
			return out, err
		}
	}
	switch req.Action {
	case "subscribe":
		if _, err = tx.Exec(ctx, "DELETE FROM arket_v1.web_push_subscriptions WHERE endpoint=$1 AND expires_at<=now()", req.Endpoint); err != nil {
			return out, err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO arket_v1.web_push_subscriptions AS d(endpoint,account,public_key,expires_at,since_seq)
			SELECT $1,$2,$3,now()+interval '30 days',(SELECT coalesce(max(seq),0) FROM arket_v1.events)
			WHERE (SELECT count(*) FROM arket_v1.web_push_subscriptions WHERE account=$2 AND endpoint<>$1 AND expires_at>now())<5
			ON CONFLICT(endpoint) DO UPDATE SET expires_at=excluded.expires_at
			WHERE d.account=excluded.account AND d.public_key=excluded.public_key`, req.Endpoint, account, publicKey)
		if err != nil {
			return out, err
		}
		if tag.RowsAffected() != 1 {
			// Consume a refused proof too. Freeing a slot or releasing an
			// endpoint must not turn a replay into a new subscription.
			if err := tx.Commit(ctx); err != nil {
				return out, err
			}
			return out, ErrWebPushSettings
		}
	case "renew":
		_, err = tx.Exec(ctx, `UPDATE arket_v1.web_push_subscriptions SET expires_at=now()+interval '30 days'
			WHERE endpoint=$1 AND account=$2 AND public_key=$3 AND expires_at>now()`, req.Endpoint, account, publicKey)
	case "unsubscribe":
		_, err = tx.Exec(ctx, "DELETE FROM arket_v1.web_push_subscriptions WHERE endpoint=$1 AND account=$2", req.Endpoint, account)
	case "status":
	default:
		return out, ErrWebPushSettings
	}
	if err != nil {
		return out, err
	}
	err = tx.QueryRow(ctx, `SELECT floor(extract(epoch FROM expires_at))::bigint
		FROM arket_v1.web_push_subscriptions
		WHERE endpoint=$1 AND account=$2 AND public_key=$3 AND expires_at>now()`, req.Endpoint, account, publicKey).Scan(&out.Expires)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	out.Subscribed = err == nil
	return out, tx.Commit(ctx)
}

// DispatchWebPushEvents persists one pending wake-up per device. Advance the
// shared cursor atomically with the pending bits. Only existing dual-signed
// recovery bindings can confer membership, never an observer or a push URL.
func (s *Store) DispatchWebPushEvents(ctx context.Context) (bool, error) {
	tx, err := s.Pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var last, high int64
	if err = tx.QueryRow(ctx, "SELECT seq FROM arket_v1.web_push_cursor WHERE singleton FOR UPDATE").Scan(&last); err != nil {
		return false, err
	}
	if err = tx.QueryRow(ctx, "SELECT coalesce(max(seq),0) FROM arket_v1.events").Scan(&high); err != nil || last >= high {
		return false, err
	}
	// Read the high water mark before projecting participant bindings, so all
	// recoveries committed with these events are visible to the next statement.
	_, err = tx.Exec(ctx, `WITH fresh AS MATERIALIZED (
		SELECT s.id,r.recovery_seq,b.trade_id,b.actor FROM arket_v1.web_push_subscriptions s
		JOIN arket_v1.commands r ON r.actor=s.account AND r.command_id LIKE 'recovery:%' AND r.recovery_seq>s.recovery_seq
		CROSS JOIN LATERAL jsonb_to_record(convert_from(r.result,'UTF8')::jsonb->'recovery') AS b(account text,trade_id text,actor text)
		WHERE s.expires_at>now() AND b.account=s.account
	), added AS (
		INSERT INTO arket_v1.web_push_participants(subscription,trade_id,actor)
		SELECT DISTINCT id,trade_id,actor FROM fresh ON CONFLICT DO NOTHING
	)
	UPDATE arket_v1.web_push_subscriptions s SET recovery_seq=f.last
	FROM (SELECT id,max(recovery_seq) AS last FROM fresh GROUP BY id) f WHERE s.id=f.id`)
	if err != nil {
		return false, err
	}
	var through int64
	err = tx.QueryRow(ctx, `WITH page AS MATERIALIZED (
		SELECT * FROM arket_v1.events WHERE seq>$1 AND seq<=$2 ORDER BY seq LIMIT 256
	), recipients AS (
		SELECT DISTINCT id FROM (
			SELECT s.id,`+updateColumns+`, e.actor=t.maker, e.revision=t.revision
			FROM (SELECT ev.*,p.subscription,ARRAY[p.actor] AS actors
				FROM page ev JOIN arket_v1.web_push_participants p
				ON p.trade_id=ev.trade_id AND p.actor=ANY(ev.audience)
				WHERE ev.kind<>'listing_changed' AND ev.occurred_at IS NOT NULL AND ev.actor IS NOT NULL
			) e JOIN arket_v1.trades t ON t.id=e.trade_id AND t.state=e.state
			JOIN arket_v1.web_push_subscriptions s ON s.id=e.subscription AND s.since_seq<e.seq AND s.expires_at>now()
		) n(id,action,state,occurred_at,source,role,from_maker,latest_revision)
		WHERE `+noticeWorthy+`
	), queued AS (
		UPDATE arket_v1.web_push_subscriptions SET pending=(SELECT max(seq) FROM page),attempts=0
		WHERE id IN (SELECT id FROM recipients)
	)
	UPDATE arket_v1.web_push_cursor SET seq=(SELECT max(seq) FROM page) WHERE singleton RETURNING seq`, last, high).Scan(&through)
	if err != nil {
		return false, err
	}
	return through < high, tx.Commit(ctx)
}

// Never hold a database connection or transaction while contacting a provider.
// The short lease lets another worker resume after a crash.
type PushDelivery struct {
	ID, Seq  int64
	Endpoint string
}

func (s *Store) ClaimWebPush(ctx context.Context) (*PushDelivery, time.Duration, error) {
	var item PushDelivery
	var wait float64
	err := s.Pool.QueryRow(ctx, `WITH next AS (
		SELECT id,due_at FROM arket_v1.web_push_subscriptions
		WHERE pending IS NOT NULL AND expires_at>now()
		ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
	), leased AS (
		UPDATE arket_v1.web_push_subscriptions s SET due_at=now()+interval '30 seconds',attempts=attempts+1
		FROM next WHERE s.id=next.id AND next.due_at<=now()
		RETURNING s.pending,s.endpoint
	)
	SELECT next.id,coalesce(pending,0),coalesce(endpoint,''),extract(epoch FROM next.due_at-now())::double precision
	FROM next LEFT JOIN leased ON true`).Scan(&item.ID, &item.Seq, &item.Endpoint, &wait)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, time.Minute, nil
	}
	if err != nil {
		return nil, 0, err
	}
	if item.Endpoint == "" {
		return nil, time.Duration(wait * float64(time.Second)), nil
	}
	return &item, 0, nil
}

func (s *Store) FinishWebPush(ctx context.Context, item PushDelivery, expired, retry bool) error {
	if expired {
		_, err := s.Pool.Exec(ctx, "DELETE FROM arket_v1.web_push_subscriptions WHERE id=$1", item.ID)
		return err
	}
	// A new alert (or a different subscription) cannot be acknowledged by a
	// late response. Limit failures and coalesce a burst of chat messages.
	_, err := s.Pool.Exec(ctx, `UPDATE arket_v1.web_push_subscriptions SET
		pending=CASE WHEN $3 AND attempts<3 THEN pending END,
		due_at=now()+CASE WHEN $3 THEN attempts*interval '1 minute' ELSE interval '15 seconds' END
		WHERE id=$1 AND pending=$2`, item.ID, item.Seq, retry)
	return err
}

func (s *Store) CleanWebPush(ctx context.Context) error {
	_, err := s.Pool.Exec(ctx, `DELETE FROM arket_v1.web_push_proofs WHERE expires_at<=now();
		DELETE FROM arket_v1.web_push_subscriptions WHERE expires_at<=now()`)
	return err
}
