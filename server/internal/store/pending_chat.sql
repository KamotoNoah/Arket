-- Apply once, both to a fresh schema and to an existing conversation store.
ALTER TABLE arket_v1.trade_chat ADD COLUMN seen boolean NOT NULL DEFAULT false;

-- Only the author may fetch a held message. Ordinary chat readers and the
-- frozen dispute transcript never read from this table.
CREATE TABLE arket_v1.pending_chat (
 trade_id text NOT NULL REFERENCES arket_v1.trades(id),
 command_id text NOT NULL,
 message jsonb NOT NULL,
 created_at timestamptz NOT NULL,
 expires_at bigint NOT NULL,
 PRIMARY KEY (trade_id,command_id)
);
CREATE INDEX pending_chat_expiry ON arket_v1.pending_chat(expires_at);
