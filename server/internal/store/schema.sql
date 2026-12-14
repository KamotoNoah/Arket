DO $$ BEGIN
 IF to_regnamespace('arket_v1') IS NULL THEN
   CREATE SCHEMA arket_v1;
 END IF;
END $$;
CREATE TABLE IF NOT EXISTS arket_v1.trades (
 id text PRIMARY KEY,
 revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
 state text NOT NULL CHECK (state IN ('draft','listed','paused','matched','funded','payment_sent','releasing','completed','withdrawing','withdrawn','cancelling','refunding','refunded','disputed','adjudicating','resolved')),
 maker_role text NOT NULL CHECK (maker_role IN ('buyer','seller')),
 maker text NOT NULL,
 taker text,
 -- Protocol envelope only. New offers must also satisfy the signed schedule.
 principal_sats bigint NOT NULL CHECK (principal_sats BETWEEN 990 AND 1000000000),
 -- NULL selects the default fee and deposit schedule.
 economics jsonb,
 fiat_currency text NOT NULL CHECK (fiat_currency ~ '^[A-Z]{3}$'),
 fiat_minor bigint NOT NULL CHECK (fiat_minor > 0),
 policy_id text NOT NULL CHECK (policy_id='arket-market-v5'),
 fixture boolean NOT NULL,
 details text,
 minimum_sats bigint,
 maximum_sats bigint,
 maximum_fiat_minor bigint,
 trade_window bigint,
 CHECK (taker IS NULL OR taker <> maker)
);
CREATE TABLE IF NOT EXISTS arket_v1.treasury (
 descriptor text PRIMARY KEY,
 last_index integer NOT NULL CHECK (last_index>=0)
);
CREATE INDEX IF NOT EXISTS trades_listed ON arket_v1.trades(id) WHERE state = 'listed';
CREATE INDEX IF NOT EXISTS trades_refunding ON arket_v1.trades(id) WHERE state = 'refunding';
CREATE INDEX IF NOT EXISTS trades_taker ON arket_v1.trades(taker, id);
CREATE INDEX IF NOT EXISTS trades_maker ON arket_v1.trades(maker, id);
CREATE TABLE IF NOT EXISTS arket_v1.offer_cycles (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 generation text NOT NULL,
 maker text NOT NULL,
 standing_window text,
 snapshot jsonb NOT NULL,
 PRIMARY KEY(trade_id,generation)
);
CREATE TABLE IF NOT EXISTS arket_v1.commands (
 actor text NOT NULL,
 command_id text NOT NULL,
 digest text NOT NULL,
 status integer NOT NULL,
 result bytea NOT NULL,
 recovery_seq bigserial,
 PRIMARY KEY (actor, command_id)
);
-- Committed account recovery pages resume by insertion order, never a random
-- ciphertext/command hash. Recovery inserts serialize per account through commit.
CREATE INDEX IF NOT EXISTS coordinator_recovery_order ON arket_v1.commands(actor,recovery_seq) WHERE command_id LIKE 'recovery:%';
-- Rolling standing passes: a redeemed serial is spent forever; each persona
-- and trade role earns at most one blind-signed replacement.
CREATE TABLE IF NOT EXISTS arket_v1.standing_spent (
 serial text PRIMARY KEY,
 trade_id text NOT NULL,
 actor text NOT NULL,
 count integer NOT NULL CHECK (count BETWEEN 1 AND 10)
);
CREATE TABLE IF NOT EXISTS arket_v1.standing_issued (
 trade_id text NOT NULL,
 actor text NOT NULL,
 count integer NOT NULL CHECK (count BETWEEN 1 AND 10),
 PRIMARY KEY (trade_id, actor)
);
-- Standing windows are private accounting, never part of a trade projection.
CREATE TABLE IF NOT EXISTS arket_v1.standing_windows (
 window_key text PRIMARY KEY,
 count integer NOT NULL CHECK (count BETWEEN 0 AND 10),
 revision bigint NOT NULL DEFAULT 0,
 closed boolean NOT NULL DEFAULT false,
 close_actor text,
 close_command text,
 close_account text,
 close_archive text
);
CREATE TABLE IF NOT EXISTS arket_v1.standing_window_trades (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 actor text NOT NULL,
 window_key text NOT NULL REFERENCES arket_v1.standing_windows(window_key),
 operation text NOT NULL,
 writer_key text NOT NULL,
 outcome smallint CHECK (outcome IN (-1,0,1)),
 PRIMARY KEY (trade_id, actor)
);
CREATE INDEX IF NOT EXISTS standing_window_open_trades ON arket_v1.standing_window_trades(window_key) WHERE outcome IS NULL;
CREATE TABLE IF NOT EXISTS arket_v1.events (
 seq bigserial PRIMARY KEY,
 kind text NOT NULL CHECK (kind IN ('listing_changed','trade_changed','chat_changed')),
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 revision bigint NOT NULL,
 occurred_at timestamptz,
 actor text,
 action text,
 command_id text,
 state text,
 listing jsonb,
 -- NULL audience means a public listing hint; participant IDs never enter it.
 audience text[],
 UNIQUE (trade_id, revision, kind)
);
CREATE INDEX IF NOT EXISTS events_trade_order ON arket_v1.events(trade_id,seq DESC);
CREATE INDEX IF NOT EXISTS events_actor_order ON arket_v1.events(actor,seq DESC);
CREATE TABLE IF NOT EXISTS arket_v1.trade_chat (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 command_id text NOT NULL,
 message jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (trade_id,command_id)
);
CREATE TABLE IF NOT EXISTS arket_v1.challenges (
 nonce text PRIMARY KEY,
 expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS arket_v1.sessions (
 token_hash text PRIMARY KEY,
 actor text NOT NULL,
 transport_key text NOT NULL,
 expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS arket_v1.session_actors (
 token_hash text NOT NULL REFERENCES arket_v1.sessions(token_hash) ON DELETE CASCADE,
 actor text NOT NULL,
 PRIMARY KEY (token_hash, actor)
);
CREATE INDEX IF NOT EXISTS session_actors_by_actor ON arket_v1.session_actors(actor,token_hash);
CREATE INDEX IF NOT EXISTS challenges_by_expiry ON arket_v1.challenges(expires_at);
CREATE INDEX IF NOT EXISTS sessions_by_expiry ON arket_v1.sessions(expires_at);
CREATE TABLE IF NOT EXISTS arket_v1.wallet_writers (
 key text PRIMARY KEY,
 device text NOT NULL,
 fence bigint NOT NULL CHECK (fence > 0),
 expires_at timestamptz NOT NULL,
 active_operation text NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS arket_v1.writer_commands (
 key text NOT NULL,
 command_id text NOT NULL,
 digest text NOT NULL,
 status integer NOT NULL,
 result bytea NOT NULL,
 PRIMARY KEY (key, command_id)
);
CREATE TABLE IF NOT EXISTS arket_v1.writer_operations (
 key text NOT NULL REFERENCES arket_v1.wallet_writers(key),
 operation_id text NOT NULL,
 phase text NOT NULL CHECK (phase IN ('submit','finalize','confirm','nonces','signatures','abort')),
 digest text NOT NULL,
 device text NOT NULL,
 fence bigint NOT NULL,
 dispatched boolean NOT NULL DEFAULT false,
 completed boolean NOT NULL DEFAULT false,
 effect_started boolean NOT NULL DEFAULT false,
 effect_result bytea,
 effect_request bytea,
 effect_timing text,
 input_points text[] NOT NULL DEFAULT '{}',
 account_key text NOT NULL DEFAULT '',
 PRIMARY KEY (key,operation_id,phase)
);
CREATE INDEX IF NOT EXISTS writer_pending_account ON arket_v1.writer_operations(account_key) WHERE NOT completed;
CREATE INDEX IF NOT EXISTS writer_operation_inputs ON arket_v1.writer_operations USING gin(input_points);
-- Immutable application exclusion; this does not revoke Bitcoin signatures.
CREATE TABLE IF NOT EXISTS arket_v1.trade_bitcoin_inputs (
 point text PRIMARY KEY,
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 generation text NOT NULL,
 operation_id text NOT NULL
);

CREATE TABLE arket_v1.bitcoin_handoffs(
 trade_id text PRIMARY KEY REFERENCES arket_v1.trades(id),
 package jsonb NOT NULL,
 due_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bitcoin_handoffs_due ON arket_v1.bitcoin_handoffs(due_at);
