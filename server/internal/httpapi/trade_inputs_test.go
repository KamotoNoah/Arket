package httpapi

import (
	"testing"

	"arket/server/internal/store"
)

// Fail just the reservation write. Receipt storage remains available so an
// incorrect definitive refusal would survive after the trigger is dropped.
func failTradeInputWrites(t *testing.T, db *store.Store) func() {
	t.Helper()
	if _, err := db.Pool.Exec(t.Context(), `
		CREATE FUNCTION arket_v1.fail_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN RAISE EXCEPTION 'fixture reservation storage unavailable'; END $$;
		CREATE TRIGGER fail_reservation BEFORE INSERT ON arket_v1.trade_bitcoin_inputs
		FOR EACH STATEMENT EXECUTE FUNCTION arket_v1.fail_reservation()`); err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		if _, err := db.Pool.Exec(t.Context(), `
			DROP TRIGGER fail_reservation ON arket_v1.trade_bitcoin_inputs;
			DROP FUNCTION arket_v1.fail_reservation()`); err != nil {
			t.Fatal(err)
		}
	}
}

func holdTradeInput(t *testing.T, db *store.Store, trade, point string) func() {
	t.Helper()
	if _, err := db.Pool.Exec(t.Context(), `INSERT INTO arket_v1.trade_bitcoin_inputs(point,trade_id,generation,operation_id)
		VALUES ($1,$2,'other-generation','other-operation')`, point, trade); err != nil {
		t.Fatal(err)
	}
	return func() {
		t.Helper()
		tag, err := db.Pool.Exec(t.Context(), `DELETE FROM arket_v1.trade_bitcoin_inputs WHERE point=$1 AND operation_id='other-operation'`, point)
		if err != nil || tag.RowsAffected() != 1 {
			t.Fatal("competing reservation changed", err)
		}
	}
}
