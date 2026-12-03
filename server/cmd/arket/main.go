package main

import (
	"arket/server/internal/ark"
	"arket/server/internal/bitcoin"
	"arket/server/internal/httpapi"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"context"
	"errors"
	"flag"
	"github.com/joho/godotenv"
	"log/slog"
	"net"
	"net/http"
	"net/http/httputil"
	neturl "net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Reject invalid configuration and missing assets before opening the database.
func validateLocal(addr, origin, web string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil || net.ParseIP(host) == nil || !(net.ParseIP(host).IsLoopback() || host == "0.0.0.0") {
		return errors.New("use a loopback or 0.0.0.0 listen address")
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return errors.New("use a valid local listen port")
	}
	if origin != "" && !httpapi.ValidBrowserOrigin(origin) {
		return errors.New("use an exact http/https browser origin, without a path or credentials")
	}
	for _, name := range []string{"index.html", "exit-verify.wasm", "wasm_exec.js"} {
		info, err := os.Stat(filepath.Join(web, name))
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return errors.New("frontend build is incomplete; run npm run build or use the packaged launcher")
		}
	}
	return nil
}

// An explicit local acceptance run may use real Mutinynet providers. It does
// not enable the feature in ordinary services or the development coordinator.
func validateIsolatedAcceptance(addr, origin, key, relays string, fixture bool) error {
	host, port, err := net.SplitHostPort(addr)
	n, portError := strconv.Atoi(port)
	if err != nil || portError != nil || n < 1 || n > 65535 || net.ParseIP(host) == nil || !net.ParseIP(host).IsLoopback() || n == 8195 ||
		origin != "http://"+addr || key == "" || fixture {
		return errors.New("isolated acceptance requires a separate loopback origin, arbiter key and real Mutinynet providers")
	}
	routes := strings.Split(relays, ",")
	if len(routes) < 2 || len(routes) > 3 {
		return errors.New("isolated acceptance requires two to three isolated loopback relays")
	}
	for _, route := range routes {
		u, err := neturl.Parse(route)
		if err != nil || u.Scheme != "ws" || net.ParseIP(u.Hostname()) == nil || !net.ParseIP(u.Hostname()).IsLoopback() ||
			u.Port() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return errors.New("isolated acceptance requires isolated loopback relays")
		}
	}
	return nil
}

func main() {
	addr := flag.String("addr", "127.0.0.1:8195", "local listen address")
	origin := flag.String("origin", "", "optional fixed browser origin; default follows request host (Vite: http://127.0.0.1:8195)")
	web := flag.String("web", "../web/dist", "built frontend directory")
	fixture := flag.Bool("fixture", false, "seed two simulated listings on an isolated database")

	disputeAcceptance := flag.Bool("isolated-bitcoin-disputes", false, "dedicated loopback Mutinynet dispute acceptance only; never the development coordinator")
	// Isolated fixtures may shift the coordinator's business clock so a test can
	// obtain a genuinely signed, already-elapsed payment window. Production
	// rejects the flag.
	fixtureClockOffset := flag.Int64("fixture-clock-offset", 0, "fixture only: seconds to shift the coordinator business clock")
	arbiterKey := flag.String("arbiter-key", "", "private persistent test arbiter key file; required for funded trades")
	envFile := flag.String("env-file", ".env", "deployment environment file")
	serviceRelays := flag.String("service-relays", "", "one to three coordinator and recovery relay URLs, comma separated")
	serviceKey := flag.String("service-key", "", "persistent private service envelope key file")
	relayProxy := flag.String("relay-proxy", "", "optional HTTP proxy target for the first loopback relay")
	checkSchema := flag.Bool("check-schema", false, "check the existing database schema without changes or starting the server")
	flag.Parse()
	if err := godotenv.Load(*envFile); err != nil && (!errors.Is(err, os.ErrNotExist) || *envFile != ".env") {
		slog.Error("cannot load deployment environment file", "path", *envFile)
		os.Exit(1)
	}
	if *serviceRelays == "" {
		*serviceRelays = os.Getenv("ARKET_SERVICE_RELAYS")
	}
	// Per-class trade window overrides: ARKET_WINDOW_<CLASS> and
	// ARKET_CEIL_<CLASS> in seconds (instant/fast/standard/slow).
	market.ApplyWindowEnv(os.Getenv)
	if err := validateLocal(*addr, *origin, *web); err != nil {
		slog.Error("local configuration is invalid", "error", err)
		os.Exit(1)
	}
	if *disputeAcceptance {
		if err := validateIsolatedAcceptance(*addr, *origin, *arbiterKey, *serviceRelays, *fixture); err != nil {
			slog.Error("isolated acceptance configuration is invalid", "error", err)
			os.Exit(2)
		}
	}
	url := os.Getenv("ARKET_DATABASE_URL")
	if url == "" {
		slog.Error("set ARKET_DATABASE_URL to a fresh PostgreSQL database")
		os.Exit(1)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	db, err := store.Open(ctx, url)
	if err != nil {
		slog.Error("database connection failed")
		os.Exit(1)
	}
	defer db.Pool.Close()
	if err = db.CheckDeployment(ctx, market.Network, market.Coordinator); err != nil {
		slog.Error("database deployment check failed", "error", err)
		os.Exit(1)
	}
	if *checkSchema {
		if err = db.CheckSchema(ctx); err != nil {
			slog.Error("schema check failed", "error", err)
			os.Exit(1)
		}
		return
	}
	if err = db.Migrate(ctx); err != nil {
		slog.Error("schema initialization failed", "error", err)
		os.Exit(1)
	}
	if *fixture {
		if err = db.Seed(ctx); err != nil {
			slog.Error("fixture initialization failed", "error", err)
			os.Exit(1)
		}
	}
	hub := &httpapi.Hub{}
	observer, closeObserver, err := ark.NewObserver()
	if err != nil {
		slog.Error("Ark reader initialization failed")
		os.Exit(1)
	}
	defer closeObserver()
	transport, closeTransport, err := ark.NewTransport()
	if err != nil {
		slog.Error("Ark transport initialization failed")
		os.Exit(1)
	}
	defer closeTransport()
	go hub.Listen(ctx, url)
	if *fixtureClockOffset != 0 && !*fixture {
		slog.Error("the fixture clock offset requires -fixture")
		os.Exit(2)
	}
	api := &httpapi.API{Store: db, Hub: hub, Origin: *origin, Fixture: *fixture, FixtureOnlyClockOffset: *fixtureClockOffset, Ark: observer, Offchain: transport}
	api.BitcoinDisputesAcceptance = *disputeAcceptance
	if *disputeAcceptance {
		api.Bitcoin = &bitcoin.Observer{URL: "https://mempool.mutinynet.arkade.sh/api"}
	}
	if *arbiterKey != "" {
		authority, e := market.NewAuthority(*arbiterKey)
		if e != nil {
			slog.Error("test arbiter initialization failed")
			os.Exit(1)
		}
		api.TradeAuthority = authority
		if standing, e := market.LoadStandingAuthority(*arbiterKey + ".standing"); e != nil {
			slog.Error("standing issuer initialization failed", "error", e)
			os.Exit(1)
		} else {
			api.Standing = standing
		}
		if !*fixture {
			check, done := context.WithTimeout(ctx, 10*time.Second)
			authority.CheckpointScript, e = transport.CheckpointTapscript(check)
			done()
			if e != nil {
				slog.Error("Ark checkpoint policy unavailable")
				os.Exit(1)
			}
		}
	}
	if *fixture {
		api.Offchain = nil
	} // Browser fixtures cannot escape to live financial transport.
	frontend := compressedAssets(*web, http.FileServer(http.Dir(*web)))
	relays := strings.Split(*serviceRelays, ",")
	if *relayProxy != "" {
		target, e := neturl.Parse(*relayProxy)
		if e != nil || target.Scheme != "http" || target.Hostname() != "127.0.0.1" || target.User != nil ||
			target.Port() == "" || *relayProxy != "http://"+target.Host || "ws://"+target.Host != relays[0] {
			slog.Error("relay proxy must name the first loopback service relay")
			os.Exit(1)
		}
		mux := http.NewServeMux()
		api.ServiceBrowserRelays = append([]string{"/relay"}, relays[1:]...)
		mux.Handle("/relay", http.StripPrefix("/relay", httputil.NewSingleHostReverseProxy(target)))
		mux.Handle("/", frontend)
		frontend = mux
	}
	// Initialize handlers and diagnostic metadata before admitting relay work.
	handler := api.Handler(frontend)
	if *serviceRelays != "" {
		path := *serviceKey
		if path == "" && *arbiterKey != "" {
			path = *arbiterKey + ".service"
		}
		_, e := api.StartServiceChannel(ctx, path, relays)
		if e != nil {
			slog.Error("service channel unavailable", "error", e)
			os.Exit(1)
		}
	}
	srv := &http.Server{Addr: *addr, Handler: handler, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 60 * time.Second}
	listener, err := net.Listen("tcp", srv.Addr)
	if err != nil {
		slog.Error("http listener failed", "error", err)
		os.Exit(1)
	}
	defer listener.Close()
	slog.Info("Arket local coordinator ready", "address", listener.Addr().String(), "fixture", *fixture)
	served := make(chan error, 1)
	go func() { served <- srv.Serve(listener) }()
	var serveErr error
	select {
	case <-ctx.Done():
	case serveErr = <-served:
	}
	api.StopDisputeRenewals()
	cancel()
	shutdown, done := context.WithTimeout(context.Background(), 5*time.Second)
	_ = srv.Shutdown(shutdown)
	done()
	api.WaitDisputeRenewals()
	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		slog.Error("http server failed", "error", serveErr)
		os.Exit(1)
	}
}
