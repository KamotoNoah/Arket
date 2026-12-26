-- Created on first opt-in by the operator, including on an existing deployment.
-- These tables are never on the trade admission or settlement write path.
CREATE TABLE IF NOT EXISTS arket_v1.web_push_cursor (
 singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
 seq bigint NOT NULL
);
INSERT INTO arket_v1.web_push_cursor(seq)
 SELECT coalesce(max(seq),0) FROM arket_v1.events ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS arket_v1.web_push_subscriptions (
 id bigserial PRIMARY KEY,
 endpoint text NOT NULL UNIQUE CHECK (octet_length(endpoint) BETWEEN 1 AND 2048),
 account text NOT NULL,
 public_key text NOT NULL,
 expires_at timestamptz NOT NULL,
 since_seq bigint NOT NULL,
 recovery_seq bigint NOT NULL DEFAULT 0,
 pending bigint,
 due_at timestamptz NOT NULL DEFAULT now(),
 attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS web_push_account ON arket_v1.web_push_subscriptions(account);
CREATE INDEX IF NOT EXISTS web_push_delivery ON arket_v1.web_push_subscriptions(due_at,id) WHERE pending IS NOT NULL;
CREATE TABLE IF NOT EXISTS arket_v1.web_push_participants (
 subscription bigint REFERENCES arket_v1.web_push_subscriptions(id) ON DELETE CASCADE,
 trade_id text, actor text, PRIMARY KEY(subscription,trade_id,actor)
);
CREATE INDEX IF NOT EXISTS web_push_trade ON arket_v1.web_push_participants(trade_id,actor);
CREATE TABLE IF NOT EXISTS arket_v1.web_push_proofs (
 digest text PRIMARY KEY, expires_at timestamptz NOT NULL
);
