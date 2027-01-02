-- Missing or incorrect keys after a partial restore can admit duplicate
-- commands or reservations even when every column is readable.
WITH required(relation, definition) AS (VALUES
  ('trades', 'PRIMARY KEY (id)'),
  ('treasury', 'PRIMARY KEY (descriptor)'),
  ('offer_cycles', 'PRIMARY KEY (trade_id, generation)'),
  ('pending_observations', 'PRIMARY KEY (actor, command_id)'),
  ('commands', 'PRIMARY KEY (actor, command_id)'),
  ('standing_spent', 'PRIMARY KEY (serial)'),
  ('standing_windows', 'PRIMARY KEY (window_key)'),
  ('standing_window_trades', 'PRIMARY KEY (trade_id, actor, operation)'),
  ('events', 'PRIMARY KEY (seq)'),
  ('events', 'UNIQUE (trade_id, revision, kind)'),
  ('trade_chat', 'PRIMARY KEY (trade_id, command_id)'),
  ('pending_chat', 'PRIMARY KEY (trade_id, command_id)'),
  ('case_chat', 'PRIMARY KEY (trade_id, dispute_id, participant, ordinal)'),
  ('case_chat', 'UNIQUE (trade_id, dispute_id, participant, message_id)'),
  ('challenges', 'PRIMARY KEY (nonce)'),
  ('sessions', 'PRIMARY KEY (token_hash)'),
  ('session_actors', 'PRIMARY KEY (token_hash, actor)'),
  ('wallet_writers', 'PRIMARY KEY (key)'),
  ('writer_commands', 'PRIMARY KEY (key, command_id)'),
  ('writer_operations', 'PRIMARY KEY (key, operation_id, phase)'),
  ('trade_bitcoin_inputs', 'PRIMARY KEY (point)'),
  ('bitcoin_handoffs', 'PRIMARY KEY (trade_id)')
), missing AS (
  SELECT relation || ' ' || definition AS problem
  FROM required
  WHERE NOT EXISTS (
    SELECT FROM pg_constraint c JOIN pg_index i ON i.indexrelid=c.conindid
    WHERE c.conrelid=('arket_v1.' || relation)::regclass AND c.contype IN ('p','u')
      AND c.convalidated AND i.indisvalid AND pg_get_constraintdef(c.oid)=definition
  )
  UNION ALL
  -- Inspect cursor defaults without advancing either sequence.
  SELECT relation || '.' || field || ' sequence default'
  FROM (VALUES ('arket_v1.events','seq'), ('arket_v1.commands','recovery_seq')) AS cursors(relation,field)
  WHERE NOT EXISTS (
    SELECT FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid=relation::regclass AND a.attname=field
      AND pg_get_expr(d.adbin,d.adrelid)=format('nextval(%L::regclass)',pg_get_serial_sequence(relation,field)::regclass::text)
  )
)
SELECT
 EXISTS (SELECT 1 FROM pg_index WHERE indrelid='arket_v1.writer_operations'::regclass AND indexrelid=to_regclass('arket_v1.writer_active_submit')
   AND indisunique AND indisvalid AND indnkeyatts=1 AND pg_get_indexdef(indexrelid,1,true)='key'
   AND pg_get_expr(indpred,indrelid)='((phase = ''submit''::text) AND (NOT completed))'),
 EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='arket_v1.trades'::regclass AND conname='trades_state_check' AND convalidated AND pg_get_constraintdef(oid) LIKE '%''paused''%'),
 EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='arket_v1.trades'::regclass AND conname='trades_policy_id_check' AND convalidated
   AND pg_get_expr(conbin,conrelid)=format('(policy_id = %L::text)', $1::text)),
 EXISTS (SELECT 1 FROM pg_index WHERE indrelid='arket_v1.commands'::regclass AND indexrelid=to_regclass('arket_v1.commands_publication_key')
   AND indisunique AND indisvalid AND indnkeyatts=1 AND pg_get_indexdef(indexrelid,1,true)='publication_key'
   AND pg_get_expr(indpred,indrelid)='(publication_key IS NOT NULL)'),
 EXISTS (SELECT 1 FROM pg_index WHERE indrelid='arket_v1.standing_window_trades'::regclass
   AND indexrelid=to_regclass('arket_v1.standing_window_active_participant')
   AND indisunique AND indisvalid AND indnkeyatts=2 AND pg_get_indexdef(indexrelid,1,true)='trade_id'
   AND pg_get_indexdef(indexrelid,2,true)='actor' AND pg_get_expr(indpred,indrelid)='(outcome IS NULL)'),
 COALESCE((SELECT string_agg(problem, ', ' ORDER BY problem) FROM missing), '');
