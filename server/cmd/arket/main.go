package main

import (
	"arket/server/internal/ark"
	"arket/server/internal/bitcoin"
	"arket/server/internal/deployment"
	"arket/server/internal/httpapi"
	"arket/server/internal/market"
	"arket/server/internal/marketconfig"
	"arket/server/internal/marketprice"
	"arket/server/internal/store"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip19"
	"flag"
	"fmt"
	"github.com/btcsuite/btcd/btcec/v2"
	"github.com/btcsuite/btcd/btcec/v2/schnorr"
	"github.com/joho/godotenv"
	"io"
	"log/slog"
	"net"
	"net/http"
	neturl "net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Reject invalid configuration and missing assets before opening the database.
func validateLocal(addr, origin, web string) error {
	if err := validateListener(addr); err != nil {
		return err
	}
	if origin != "" && !httpapi.ValidWalletOrigins(origin) {
		return errors.New("use an exact HTTPS origin, an HTTP v3 onion origin, or both in that order separated by a comma (loopback HTTP for local development)")
	}
	return checkAssets(web, "index.html", "exit-verify.wasm", "wasm_exec.js")
}

func checkAssets(web string, names ...string) error {
	for _, name := range names {
		info, err := os.Stat(filepath.Join(web, name))
		if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
			return errors.New("frontend build is incomplete; run npm run build or use the packaged launcher")
		}
	}
	return nil
}

// An explicit local acceptance run may use real Mutinynet providers. It does
// not change the per-ruling authorization required in ordinary services.
func validateIsolatedAcceptance(addr, origin, key, relays string, fixture bool) error {
	if validateListener(addr) != nil || strings.HasSuffix(addr, ":8195") ||
		origin != localOrigin(addr) || key == "" || fixture {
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

// Set by the public package build. Local builds continue to accept operator flags.
var packagedDescriptor string

type packageIdentity struct {
	Network      string
	Coordinator  string
	Origin       string
	OnionOrigin  string
	Service      string
	ProxyPreview bool
}

func (p packageIdentity) valid() bool {
	if p.Network != deployment.Network || p.Coordinator != deployment.Coordinator || !market.ValidKey(p.Service) {
		return false
	}
	if p.ProxyPreview {
		return !deployment.Mainnet && p.Origin == "" && p.OnionOrigin == ""
	}
	return strings.HasPrefix(p.Origin, "https://") && httpapi.ValidBrowserOrigin(p.Origin) && httpapi.ValidWalletOrigins(p.origins())
}

func (p packageIdentity) origins() string {
	if p.OnionOrigin == "" {
		return p.Origin
	}
	return p.Origin + "," + p.OnionOrigin
}

func openDatabase(ctx context.Context, url string) *store.Store {
	if url == "" {
		slog.Error("set ARKET_DATABASE_URL to the deployment database")
		os.Exit(1)
	}
	db, err := store.Open(ctx, url)
	if err != nil {
		slog.Error("database connection failed")
		os.Exit(1)
	}
	if err = db.CheckDeployment(ctx, market.Network, market.Coordinator); err != nil {
		slog.Error("database deployment check failed", "error", err)
		os.Exit(1)
	}
	return db
}

func main() {
	var pin packageIdentity
	if packagedDescriptor != "" {
		raw, err := base64.StdEncoding.DecodeString(packagedDescriptor)
		if err != nil || json.Unmarshal(raw, &pin) != nil || !pin.valid() {
			slog.Error("invalid packaged deployment identity")
			os.Exit(2)
		}
	}
	walletDefault, adminDefault := defaultAddresses()
	addr := flag.String("addr", "", "loopback HTTP address (default "+walletDefault+", Trade Lab "+labAddress+")")
	lab := flag.Bool("trade-lab", false, "serve only the static Trade Lab from a development build")
	adminAddr := flag.String("admin-addr", adminDefault, "dashboard HTTP address when -admin-pubkey is set")
	adminOrigin := flag.String("admin-origin", "", "public HTTPS dashboard origin (defaults to local HTTP)")
	origin := flag.String("origin", pin.origins(), "fixed wallet origins: HTTPS site and optional HTTP v3 onion, comma-separated (defaults to request Host in local development)")
	web := flag.String("web", "../web/dist", "built frontend directory")
	fixture := flag.Bool("fixture", false, "seed two simulated listings in an isolated database (unpinned Mutinynet builds only)")

	disputeAcceptance := flag.Bool("isolated-bitcoin-disputes", false, "use isolated loopback relays for dispute tests (unpinned Mutinynet builds only)")
	// Isolated fixtures may shift the coordinator's business clock so a test can
	// obtain a genuinely signed, already-elapsed payment window. Production
	// rejects the flag.
	fixtureClockOffset := flag.Int64("fixture-clock-offset", 0, "fixture only: seconds to shift the coordinator business clock")
	arbiterKey := flag.String("arbiter-key", "", "persistent private arbiter key file required for funded trades")
	envFile := flag.String("env-file", ".env", "deployment environment file")
	serviceRelays := flag.String("service-relays", "", "one to three coordinator and recovery relay URLs, comma separated")
	onionRelays := flag.String("onion-relays", "", "v3 ws:// onion twins of the first service relays, in the same order, comma separated")
	serviceKey := flag.String("service-key", "", "persistent private service envelope key file")
	relayProxy := flag.String("relay-proxy", "", "optional HTTP proxy target for the first loopback relay")
	backupRelayProxy := flag.String("backup-relay-proxy", "", "optional HTTP proxy target for the second local relay")
	servicePin := flag.String("service-pubkey", pin.Service, "expected public key of the service signing file")
	arbiterPin := flag.String("arbiter-pubkey", "", "expected public key of the arbiter signing file")
	checkMarket := flag.Bool("check-market-config", false, "validate market settings without starting the coordinator or connecting to services")
	checkSchema := flag.Bool("check-schema", false, "check the existing database schema without changes or starting the server")
	descriptor := flag.String("treasury-descriptor", "", "coordinator BIP86 public receive descriptor for indexed fees")
	adminKey := flag.String("admin-pubkey", "", "Amber dashboard public key (hex or npub)")
	showProfile := flag.Bool("release-profile", false, "print the compiled network and coordinator identity and exit")
	flag.Parse()
	if *addr == "" {
		*addr = walletDefault
		if *lab {
			*addr = labAddress
		}
	}
	if packagedDescriptor != "" && (!pin.ProxyPreview && *origin != pin.origins() || *servicePin != pin.Service || *fixture || *disputeAcceptance) {
		slog.Error("configuration differs from the packaged deployment")
		os.Exit(2)
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	assets := compressedAssets(*web, http.FileServer(http.Dir(*web)))
	if *lab {
		if deployment.Mainnet || packagedDescriptor != "" || *adminKey != "" || *adminOrigin != "" {
			slog.Error("Trade Lab runs separately with an unpinned development build")
			os.Exit(2)
		}
		if err := validateListener(*addr); err != nil {
			slog.Error("invalid Trade Lab address", "error", err)
			os.Exit(2)
		}
		if err := checkAssets(*web, "trade-lab.html"); err != nil {
			slog.Error("Trade Lab is missing", "error", err)
			os.Exit(1)
		}
		if err := serveHTTP(ctx, endpoint{"Trade Lab", *addr, httpapi.TradeLabHandler(assets)}); err != nil {
			slog.Error("Trade Lab failed", "error", err)
			os.Exit(1)
		}
		return
	}
	// Indexed fees are operator configuration. Validate the account against the
	// compiled network before opening the database or serving any requests.
	var treasury *market.Treasury
	if *descriptor != "" {
		var err error
		treasury, err = market.ParseTreasury(*descriptor)
		if err != nil {
			slog.Error("invalid treasury descriptor")
			os.Exit(2)
		}
	}
	if *showProfile {
		fmt.Println(deployment.Network, deployment.Coordinator)
		return
	}
	if err := godotenv.Load(*envFile); err != nil && (!errors.Is(err, os.ErrNotExist) || *envFile != ".env") {
		slog.Error("cannot load deployment environment file", "path", *envFile)
		os.Exit(1)
	}
	url := os.Getenv("ARKET_DATABASE_URL")
	if *checkSchema {
		db := openDatabase(ctx, url)
		defer db.Pool.Close()
		if err := db.CheckSchema(ctx); err != nil {
			slog.Error("schema check failed", "error", err)
			os.Exit(1)
		}
		return
	}
	if strings.HasPrefix(*adminKey, "npub1") {
		prefix, value, err := nip19.Decode(*adminKey)
		if err != nil || prefix != "npub" {
			slog.Error("invalid admin npub")
			os.Exit(2)
		}
		*adminKey = value.(nostr.PubKey).Hex()
	}
	if *adminKey != "" {
		if !market.ValidKey(*adminKey) {
			slog.Error("Amber requires a valid public key")
			os.Exit(2)
		}
		public, err := dashboardOrigin(*adminAddr, *adminOrigin, *addr, *origin)
		if err != nil {
			slog.Error("invalid dashboard configuration", "error", err)
			os.Exit(2)
		}
		*adminOrigin = public
	} else if *adminOrigin != "" {
		slog.Error("-admin-origin requires -admin-pubkey")
		os.Exit(2)
	}
	if *serviceRelays == "" {
		*serviceRelays = os.Getenv("ARKET_SERVICE_RELAYS")
	}
	if *onionRelays == "" {
		*onionRelays = os.Getenv("ARKET_ONION_RELAYS")
	}
	prices, err := marketconfig.Load(os.Getenv("ARKET_MARKET_CONFIG_FILE"))
	if err != nil {
		slog.Error("invalid market settings", "error", err)
		os.Exit(1)
	}
	if *checkMarket {
		fmt.Println("Market settings valid")
		return
	}
	if err := validateLocal(*addr, *origin, *web); err != nil {
		slog.Error("local configuration is invalid", "error", err)
		os.Exit(1)
	}
	if *adminKey != "" {
		if err := checkAssets(*web, "admin.html"); err != nil {
			slog.Error("dashboard is missing", "error", err)
			os.Exit(1)
		}
	}
	primaryOrigin, _, dualOrigins := strings.Cut(*origin, ",")
	if deployment.Mainnet {
		if !strings.HasPrefix(primaryOrigin, "https://") || *serviceKey == "" || *arbiterKey == "" ||
			!market.ValidKey(*servicePin) || !market.ValidKey(*arbiterPin) || *servicePin == *arbiterPin ||
			*fixture || *fixtureClockOffset != 0 || *disputeAcceptance || *serviceRelays == "" {
			slog.Error("mainnet requires a fixed HTTPS origin, its own pinned keys and relay, and a production wallet configuration")
			os.Exit(2)
		}
	} else if *serviceKey == "" && *arbiterKey != "" {
		*serviceKey = *arbiterKey + ".service"
	}
	if *fixtureClockOffset != 0 && !*fixture {
		slog.Error("the fixture clock offset requires -fixture")
		os.Exit(2)
	}
	if packagedDescriptor != "" && *serviceRelays == "" {
		slog.Error("the packaged wallet requires coordinator relay routes")
		os.Exit(2)
	}
	frontend, browserRoutes, err := browserRelays(assets, *serviceRelays, primaryOrigin, *relayProxy, *backupRelayProxy)
	if err != nil {
		slog.Error("invalid service relay routes", "error", err)
		os.Exit(2)
	}
	twins, err := browserOnionRelays(*onionRelays, browserRoutes, dualOrigins)
	if err != nil {
		slog.Error("invalid onion relay routes", "error", err)
		os.Exit(2)
	}
	if *disputeAcceptance {
		if err := validateIsolatedAcceptance(*addr, *origin, *arbiterKey, *serviceRelays, *fixture); err != nil {
			slog.Error("isolated acceptance configuration is invalid", "error", err)
			os.Exit(2)
		}
	}
	if *servicePin != "" && !pinnedSigningKey(*serviceKey, *servicePin) {
		slog.Error("provide an existing private -service-key file matching the pinned service public key")
		os.Exit(2)
	}
	if *arbiterPin != "" && !pinnedSigningKey(*arbiterKey, *arbiterPin) {
		slog.Error("provide an existing private -arbiter-key file matching the pinned arbiter public key")
		os.Exit(2)
	}
	db := openDatabase(ctx, url)
	defer db.Pool.Close()
	db.Treasury = treasury
	if err = db.InitializeSchema(ctx); err != nil {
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
	if deployment.Mainnet {
		check, done := context.WithTimeout(ctx, 15*time.Second)
		err = transport.Ready(check)
		if err == nil {
			err = checkMainnetChain(check)
		}
		done()
		if err != nil {
			slog.Error("mainnet provider verification failed", "error", err)
			os.Exit(1)
		}
	}
	go hub.Listen(ctx, url)
	api := &httpapi.API{AdminWebDir: *web, AdminKey: *adminKey, Store: db, Hub: hub, Origin: *origin, Fixture: *fixture, FixtureOnlyClockOffset: *fixtureClockOffset, Ark: observer, Offchain: transport,
		ExpectedServicePubKey: *servicePin, ServiceBrowserRelays: browserRoutes, ServiceOnionRelays: twins}
	// The operator opens this path for one unsettled ruling. The executor
	// still has to select Bitcoin and supply the verified handoff.
	api.BitcoinDisputesAcceptance = !*fixture
	api.IsolatedRecoveryRelays = *disputeAcceptance
	if api.BitcoinDisputesAcceptance {
		api.Bitcoin = &bitcoin.Observer{URL: deployment.BitcoinURL}
	}
	if *arbiterKey != "" {
		authority, e := market.NewAuthority(*arbiterKey)
		if e != nil || *arbiterPin != "" && authority.PublicKey != *arbiterPin {
			slog.Error("arbiter initialization or public key verification failed")
			os.Exit(1)
		}
		api.TradeAuthority = authority
		if !*fixture {
			api.MarketPrices = marketprice.Start(ctx, prices)
		}
		loadStanding := market.LoadStandingAuthority
		if deployment.Mainnet {
			loadStanding = market.LoadExistingStandingAuthority
		}
		if standing, e := loadStanding(*arbiterKey + ".standing"); e != nil {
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
	bot, err := configuredTelegram(ctx, db, primaryOrigin)
	if err != nil {
		slog.Error("Telegram configuration error", "error", err)
		os.Exit(2)
	}
	if bot != nil {
		if *serviceRelays == "" {
			slog.Error("Telegram settings require coordinator relay service")
			os.Exit(2)
		}
		api.TelegramUsername = bot.Username
	}
	push, err := configuredWebPush()
	if err != nil {
		slog.Error("Web Push configuration error", "error", err)
		os.Exit(2)
	}
	if push != nil {
		if *serviceRelays == "" || *fixture || *disputeAcceptance {
			slog.Error("Web Push requires a coordinator relay service outside test fixtures")
			os.Exit(2)
		}
		if err = db.InitializeWebPush(ctx, push.PublicKey); err != nil {
			slog.Error("Web Push storage unavailable. Check the coordinator's schema permissions.")
			os.Exit(1)
		}
		api.WebPushPublicKey = push.PublicKey
	}
	// Initialize handlers and diagnostic metadata before admitting relay work.
	handler := api.Handler(frontend)
	if *serviceRelays != "" {
		channel, e := api.StartServiceChannel(ctx, *serviceKey, strings.Split(*serviceRelays, ","))
		if e != nil {
			slog.Error("service channel unavailable", "error", e)
			os.Exit(1)
		}
		go channel.MonitorReadiness(ctx)
	}
	endpoints := []endpoint{{"coordinator", *addr, handler}}
	if *adminKey != "" {
		endpoints = append(endpoints, endpoint{"administration", *adminAddr, api.AdminHandler(*adminOrigin, assets)})
	}
	waitTelegram := runTelegram(ctx, db, bot)
	var notifications sync.WaitGroup
	if push != nil {
		notifications.Go(func() { api.MonitorWebPush(ctx, push.Send) })
	}
	go db.CleanExpiredSessions(ctx)
	go api.MonitorEscrow(ctx)
	go api.MonitorBitcoinHandoffs(ctx, 5*time.Second, 15*time.Second)
	serveErr := serveHTTP(ctx, endpoints...)
	api.StopDisputeRenewals()
	cancel()
	api.WaitDisputeRenewals()
	waitTelegram()
	notifications.Wait()
	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		slog.Error("http server failed", "error", serveErr)
		os.Exit(1)
	}
}

func pinnedSigningKey(path, publicKey string) bool {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() != 32 {
		return false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	defer clear(raw)
	var scalar btcec.ModNScalar
	defer scalar.Zero()
	if len(raw) != 32 || scalar.SetByteSlice(raw) || scalar.IsZero() {
		return false
	}
	return hex.EncodeToString(schnorr.SerializePubKey(btcec.PrivKeyFromScalar(&scalar).PubKey())) == publicKey
}

func checkMainnetChain(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, deployment.BitcoinURL+"/block-height/0", nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 128))
	if err != nil || resp.StatusCode != http.StatusOK ||
		strings.TrimSpace(string(body)) != "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f" {
		return errors.New("Bitcoin reader returned a different genesis block")
	}
	return nil
}
