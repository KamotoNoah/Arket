-- Telegram has no role in admission or settlement. The consumer advances its
-- own position in the committed event stream, independently of wallet sessions.
CREATE TABLE IF NOT EXISTS arket_v1.telegram_state (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 bot_id text, event_seq bigint NOT NULL, event_account text NOT NULL DEFAULT '',
 update_offset bigint NOT NULL DEFAULT 0, last_update timestamptz
);
INSERT INTO arket_v1.telegram_state(event_seq)
 SELECT coalesce(max(seq),0) FROM arket_v1.events ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS arket_v1.telegram_subscriptions (
 account text PRIMARY KEY, version text NOT NULL, preferences jsonb NOT NULL,
 since_seq bigint NOT NULL DEFAULT 0, recovery_seq bigint NOT NULL DEFAULT 0,
 chat_id bigint UNIQUE CHECK (chat_id>0), pending_chat bigint UNIQUE CHECK (pending_chat>0),
 link_hash text UNIQUE, code_hash text, failures int NOT NULL DEFAULT 0,
 expires_at timestamptz, last_test timestamptz,
 CHECK ((chat_id IS NULL) = (expires_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS telegram_expiring ON arket_v1.telegram_subscriptions(expires_at)
 WHERE expires_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS arket_v1.telegram_participants (
 account text REFERENCES arket_v1.telegram_subscriptions(account) ON DELETE CASCADE,
 trade_id text, actor text, PRIMARY KEY(account,trade_id,actor)
);
CREATE INDEX IF NOT EXISTS telegram_participant_trade ON arket_v1.telegram_participants(trade_id,actor);
CREATE TABLE IF NOT EXISTS arket_v1.telegram_outbox (
 id bigserial PRIMARY KEY, chat_id bigint NOT NULL CHECK(chat_id>0),
 account text REFERENCES arket_v1.telegram_subscriptions(account) ON DELETE CASCADE,
 version text NOT NULL, event_key text NOT NULL, body text NOT NULL,
 attempts int NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(account,version,event_key)
);
CREATE INDEX IF NOT EXISTS telegram_pending ON arket_v1.telegram_outbox(available_at,id);
CREATE INDEX IF NOT EXISTS telegram_order ON arket_v1.telegram_outbox(chat_id,id);
