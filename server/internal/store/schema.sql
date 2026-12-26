DO $$ BEGIN
 IF to_regnamespace('arket_v1') IS NULL THEN
   CREATE SCHEMA arket_v1;
 END IF;
END $$;
CREATE TABLE arket_v1.trades (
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
CREATE TABLE arket_v1.treasury (
 descriptor text PRIMARY KEY,
 last_index integer NOT NULL CHECK (last_index>=0)
);
CREATE INDEX trades_listed ON arket_v1.trades(id) WHERE state = 'listed';
CREATE INDEX trades_refunding ON arket_v1.trades(id) WHERE state = 'refunding';
CREATE INDEX trades_taker ON arket_v1.trades(taker, id);
CREATE INDEX trades_maker ON arket_v1.trades(maker, id);

CREATE FUNCTION arket_v1.escrow_follow_up_due(value text) RETURNS bigint
 LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
 RETURN CASE WHEN value IS JSON OBJECT THEN
          CASE WHEN NOT (value::jsonb ? 'followUpFlaggedAt') THEN (value::jsonb->>'followUpAt')::bigint END
        END;

CREATE INDEX trades_follow_up_due
 ON arket_v1.trades (arket_v1.escrow_follow_up_due(details), id)
 WHERE state IN ('funded','payment_sent','cancelling','disputed','adjudicating')
 AND arket_v1.escrow_follow_up_due(details) IS NOT NULL;

CREATE TABLE arket_v1.offer_cycles (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 generation text NOT NULL,
 maker text NOT NULL,
 standing_window text,
 snapshot jsonb NOT NULL,
 PRIMARY KEY(trade_id,generation)
);

CREATE TABLE arket_v1.pending_observations (
 actor text NOT NULL, command_id text NOT NULL, trade_id text NOT NULL,
 revision bigint NOT NULL, operation text NOT NULL, signed jsonb NOT NULL,
 account text NOT NULL, recovery_id text NOT NULL, expires_at timestamptz NOT NULL,
 due timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(actor,command_id)
);
CREATE INDEX pending_observations_due ON arket_v1.pending_observations(due);
CREATE INDEX pending_observations_operation ON arket_v1.pending_observations(operation);

CREATE TABLE arket_v1.commands (
 actor text NOT NULL,
 command_id text NOT NULL,
 digest text NOT NULL,
 status integer NOT NULL,
 result bytea NOT NULL,
 recovery_seq bigserial,
 publication_key text,
 PRIMARY KEY (actor, command_id)
);
-- The timeout contract identifies its maker by escrow key. Bind that key
-- once on the immutable draft receipt, including across offer renewals.
CREATE UNIQUE INDEX commands_publication_key ON arket_v1.commands(publication_key)
 WHERE publication_key IS NOT NULL;
-- Committed account recovery pages resume by insertion order, never a random
-- ciphertext/command hash. Recovery inserts serialize per account through commit.
CREATE INDEX coordinator_recovery_order ON arket_v1.commands(actor,recovery_seq) WHERE command_id LIKE 'recovery:%';
-- A pass serial is spent forever. Only the window tracks participation.
CREATE TABLE arket_v1.standing_spent (serial text PRIMARY KEY);
-- Standing windows are private accounting, never part of a trade projection.
CREATE TABLE arket_v1.standing_windows (
 window_key text PRIMARY KEY,
 count integer NOT NULL CHECK (count BETWEEN 0 AND 10),
 extra bigint NOT NULL DEFAULT 0 CHECK (extra >= 0),
 forfeited boolean NOT NULL DEFAULT false,
 revision bigint NOT NULL DEFAULT 0,
 closed boolean NOT NULL DEFAULT false,
 close_actor text,
 close_command text,
 close_account text,
 close_archive text
);
CREATE TABLE arket_v1.standing_window_trades (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 actor text NOT NULL,
 window_key text NOT NULL REFERENCES arket_v1.standing_windows(window_key),
 operation text NOT NULL,
 writer_key text NOT NULL,
 outcome smallint CHECK (outcome IN (-1,0,1)),
 PRIMARY KEY (trade_id, actor, operation)
);
-- Keep settled attempts for recovery. Only one contribution can be outstanding.
CREATE UNIQUE INDEX standing_window_active_participant ON arket_v1.standing_window_trades(trade_id, actor) WHERE outcome IS NULL;
CREATE INDEX standing_window_open_trades ON arket_v1.standing_window_trades(window_key) WHERE outcome IS NULL;
CREATE TABLE arket_v1.events (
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
CREATE INDEX events_trade_order ON arket_v1.events(trade_id,seq DESC);
CREATE INDEX events_actor_order ON arket_v1.events(actor,seq DESC);
CREATE TABLE arket_v1.trade_chat (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 command_id text NOT NULL,
 message jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (trade_id,command_id)
);

-- A separate, bounded thread for each participant. These messages must never
-- enter trade_chat, which is the source of the frozen evidence transcript.
CREATE TABLE arket_v1.case_chat (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 dispute_id text NOT NULL,
 participant text NOT NULL,
 ordinal smallint NOT NULL CHECK (ordinal BETWEEN 1 AND 200),
 message_id text NOT NULL,
 author text NOT NULL CHECK (author IN ('trader', 'arbiter')),
 cipher text NOT NULL CHECK (octet_length(cipher) BETWEEN 132 AND 8192),
 signature text NOT NULL CHECK (signature ~ '^[0-9a-f]{128}$'),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (trade_id, dispute_id, participant, ordinal),
 UNIQUE (trade_id, dispute_id, participant, message_id)
);

CREATE TABLE arket_v1.challenges (
 nonce text PRIMARY KEY,
 expires_at timestamptz NOT NULL
);
CREATE TABLE arket_v1.sessions (
 token_hash text PRIMARY KEY,
 actor text NOT NULL,
 transport_key text NOT NULL,
 expires_at timestamptz NOT NULL
);
CREATE TABLE arket_v1.session_actors (
 token_hash text NOT NULL REFERENCES arket_v1.sessions(token_hash) ON DELETE CASCADE,
 actor text NOT NULL,
 PRIMARY KEY (token_hash, actor)
);
CREATE INDEX session_actors_by_actor ON arket_v1.session_actors(actor,token_hash);
CREATE INDEX challenges_by_expiry ON arket_v1.challenges(expires_at);
CREATE INDEX sessions_by_expiry ON arket_v1.sessions(expires_at);
CREATE INDEX sessions_by_transport ON arket_v1.sessions(transport_key, expires_at);
CREATE TABLE arket_v1.wallet_writers (
 key text PRIMARY KEY,
 device text NOT NULL,
 fence bigint NOT NULL CHECK (fence > 0),
 expires_at timestamptz NOT NULL
);
CREATE TABLE arket_v1.writer_commands (
 key text NOT NULL,
 command_id text NOT NULL,
 digest text NOT NULL,
 status integer NOT NULL,
 result bytea NOT NULL,
 PRIMARY KEY (key, command_id)
);
CREATE TABLE arket_v1.writer_operations (
 key text NOT NULL REFERENCES arket_v1.wallet_writers(key),
 operation_id text NOT NULL,
 phase text NOT NULL CHECK (phase IN ('submit','finalize')),
 digest text NOT NULL,
 completed boolean NOT NULL DEFAULT false,
 effect_started boolean NOT NULL DEFAULT false,
 effect_result bytea,
 effect_timing text,
 input_points text[] NOT NULL DEFAULT '{}',
 account_key text NOT NULL DEFAULT '',
 -- Only a cancelled standing preparation can retire without reserving inputs.
 CHECK ((account_key<>'' AND cardinality(input_points) BETWEEN 1 AND 100)
    OR (completed AND phase='submit' AND NOT effect_started AND account_key='' AND cardinality(input_points)=0)),
 PRIMARY KEY (key,operation_id,phase)
);
CREATE UNIQUE INDEX writer_active_submit ON arket_v1.writer_operations(key) WHERE phase='submit' AND NOT completed;
CREATE INDEX writer_pending_account ON arket_v1.writer_operations(account_key) WHERE NOT completed;
CREATE INDEX writer_operation_inputs ON arket_v1.writer_operations USING gin(input_points);
-- Immutable application exclusion; this does not revoke Bitcoin signatures.
CREATE TABLE arket_v1.trade_bitcoin_inputs (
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

-- Telegram has no role in admission or settlement. The consumer advances its
-- own position in the committed event stream, independently of wallet sessions.
CREATE TABLE arket_v1.telegram_state (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 bot_id text, event_seq bigint NOT NULL, event_account text NOT NULL DEFAULT '',
 update_offset bigint NOT NULL DEFAULT 0, last_update timestamptz
);
INSERT INTO arket_v1.telegram_state(event_seq) VALUES (0);

CREATE TABLE arket_v1.telegram_subscriptions (
 account text PRIMARY KEY, version text NOT NULL, preferences jsonb NOT NULL,
 since_seq bigint NOT NULL DEFAULT 0, recovery_seq bigint NOT NULL DEFAULT 0,
 chat_id bigint UNIQUE CHECK (chat_id>0), pending_chat bigint UNIQUE CHECK (pending_chat>0),
 link_hash text UNIQUE, code_hash text, failures int NOT NULL DEFAULT 0,
 expires_at timestamptz, last_test timestamptz,
 CHECK ((chat_id IS NULL) = (expires_at IS NOT NULL))
);
CREATE INDEX telegram_expiring ON arket_v1.telegram_subscriptions(expires_at)
 WHERE expires_at IS NOT NULL;
CREATE TABLE arket_v1.telegram_participants (
 account text REFERENCES arket_v1.telegram_subscriptions(account) ON DELETE CASCADE,
 trade_id text, actor text, PRIMARY KEY(account,trade_id,actor)
);
CREATE INDEX telegram_participant_trade ON arket_v1.telegram_participants(trade_id,actor);
CREATE TABLE arket_v1.telegram_outbox (
 id bigserial PRIMARY KEY, chat_id bigint NOT NULL CHECK(chat_id>0),
 account text REFERENCES arket_v1.telegram_subscriptions(account) ON DELETE CASCADE,
 version text NOT NULL, event_key text NOT NULL, body text NOT NULL,
 attempts int NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(account,version,event_key)
);
CREATE INDEX telegram_pending ON arket_v1.telegram_outbox(available_at,id);
CREATE INDEX telegram_order ON arket_v1.telegram_outbox(chat_id,id);
