CREATE OR REPLACE FUNCTION arket_v1.escrow_follow_up_due(value text) RETURNS bigint
 LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
 RETURN CASE WHEN value IS JSON OBJECT THEN
          CASE WHEN NOT (value::jsonb ? 'followUpFlaggedAt') THEN (value::jsonb->>'followUpAt')::bigint END
        END;

CREATE INDEX IF NOT EXISTS trades_follow_up_due
 ON arket_v1.trades (arket_v1.escrow_follow_up_due(details), id)
 WHERE state IN ('funded','payment_sent','cancelling','disputed','adjudicating')
 AND arket_v1.escrow_follow_up_due(details) IS NOT NULL;
