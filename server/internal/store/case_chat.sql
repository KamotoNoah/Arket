-- A separate, bounded thread for each participant. These messages must never
-- enter trade_chat, which is the source of the frozen evidence transcript.
CREATE TABLE IF NOT EXISTS arket_v1.case_chat (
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
