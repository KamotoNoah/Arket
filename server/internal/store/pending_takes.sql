CREATE TABLE IF NOT EXISTS arket_v1.pending_takes (
 actor text NOT NULL, command_id text NOT NULL, trade_id text NOT NULL,
 revision bigint NOT NULL, operation text NOT NULL, signed jsonb NOT NULL,
 account text NOT NULL, recovery_id text NOT NULL, expires_at timestamptz NOT NULL,
 due timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(actor,command_id)
);
CREATE INDEX IF NOT EXISTS pending_takes_due ON arket_v1.pending_takes(due);
CREATE INDEX IF NOT EXISTS pending_takes_operation ON arket_v1.pending_takes(operation);
