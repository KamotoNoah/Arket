package store

import (
	"context"
	"os"
	"testing"

	"arket/server/internal/market"
)

func TestDatabaseDeploymentBoundary(t *testing.T) {
	dsn := os.Getenv("ARKET_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires provisioned PostgreSQL")
	}
	ctx := context.Background()
	db, err := Open(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Pool.Close()
	var network, coordinator string
	if err = db.Pool.QueryRow(ctx, "SELECT network,coordinator FROM arket_deployment.identity WHERE singleton").Scan(&network, &coordinator); err != nil {
		t.Fatal(err)
	}
	if err = db.CheckDeployment(ctx, network, coordinator); err != nil {
		t.Fatal(err)
	}
	other := "mainnet"
	if network == other {
		other = market.Network
	}
	if err = db.CheckDeployment(ctx, other, coordinator); err == nil {
		t.Fatal("accepted another network")
	}
	if err = db.CheckDeployment(ctx, network, coordinator+"-other"); err == nil {
		t.Fatal("accepted another coordinator")
	}
}
