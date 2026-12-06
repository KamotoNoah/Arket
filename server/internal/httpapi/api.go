package httpapi

import (
	"arket/server/internal/ark"
	"arket/server/internal/bitcoin"
	"arket/server/internal/deployment"
	"arket/server/internal/market"
	"arket/server/internal/store"
	"arket/server/internal/wire"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

type API struct {
	AdminWebDir               string
	AdminKey                  string
	Service                   *ServiceChannel
	ExpectedServicePubKey     string
	ServiceBrowserRelays      []string
	requestLogs               requestLog
	Store                     *store.Store
	Hub                       *Hub
	Origin                    string
	Fixture                   bool
	BitcoinDisputesAcceptance bool
	MainnetLightning          bool
	MainnetOffers             bool

	// FixtureOnlyClockOffset shifts the coordinator's business clock in
	// isolated local fixtures only, so tests can obtain a genuinely signed,
	// already-elapsed payment window. Production never sets it.
	FixtureOnlyClockOffset int64
	Ark                    *ark.Observer

	Offchain interface {
		Ready(context.Context) error
		SubmitTx(context.Context, string, []string) (string, string, []string, error)
		FinalizeTx(context.Context, string, []string) error
	}
	WalletNetwork   *WalletNetwork
	TradeAuthority  *market.Authority
	Standing        *market.StandingAuthority
	feeMu           sync.Mutex
	feeKey          string
	feeAddress      string
	renewalMu       sync.Mutex
	runningRenewals map[string]bool
	renewalStopped  bool
	activeRenewals  sync.WaitGroup
	// Explicit Bitcoin outcome observation only. Never used by Ark trade paths.
	Bitcoin interface {
		Transaction(context.Context, string) (bitcoin.TransactionObservation, error)
	}
}
type authSession struct {
	Actor   string
	Actors  []string
	Hash    string
	Expires time.Time
}

func randomToken() string {
	var b [32]byte
	_, err := rand.Read(b[:])
	if err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func tokenHash(s string) string { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, wire.Failure{Code: code, Message: message})
}

// now is the coordinator's business clock: server UTC seconds, optionally
// shifted by the fixture-only offset.
func (a *API) now() int64 { return time.Now().Unix() + a.FixtureOnlyClockOffset }

// Validate authority syntax without DNS lookups. Deployments may serve any host;
// browser API calls still have to match their own origin (or the explicit one).
func validRequestHost(host string) bool {
	u, err := url.Parse("http://" + host)
	if err != nil || host == "" || u.Host != host || u.User != nil || strings.HasSuffix(host, ":") {
		return false
	}
	if u.Hostname() == "" || strings.ContainsAny(u.Hostname(), "\\% \t\r\n") {
		return false
	}
	if u.Port() != "" {
		port, err := strconv.Atoi(u.Port())
		if err != nil || port < 1 || port > 65535 {
			return false
		}
	}
	return true
}

// Empty configuration follows the browser-facing host, including TLS proxies
// that preserve Host. An explicit origin also supports Vite or rewritten Host.
func ValidBrowserOrigin(origin string) bool {
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.User == nil && origin == u.Scheme+"://"+u.Host && validRequestHost(u.Host)
}
func originHost(host, scheme string) string {
	u, _ := url.Parse(scheme + "://" + host)
	port := u.Port()
	if port == "" {
		if scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	return net.JoinHostPort(strings.ToLower(u.Hostname()), port)
}
func (a *API) allowsOrigin(origin, host string) bool {
	if a.Origin != "" {
		return origin == a.Origin
	}
	if !ValidBrowserOrigin(origin) {
		return false
	}
	u, _ := url.Parse(origin)
	return originHost(u.Host, u.Scheme) == originHost(host, u.Scheme)
}

func (a *API) marketAdmissionPaused() bool {
	return deployment.Mainnet && !a.MainnetOffers
}

func marketPausedError() *applicationError {
	return &applicationError{409, "market_paused", "New offers and takes are paused on this deployment."}
}

func (a *API) Handler(frontend http.Handler) http.Handler {
	// Marketplace admission is mandatory for every participant, so every
	// coordinator carries a standing issuer. The fixture authority is the
	// documented test-network issuer; production loads its persisted key in
	// cmd/arket and fails closed without one.
	if a.Fixture && a.Standing == nil {
		issuer, e := market.SingleStandingAuthority()
		if e != nil {
			panic(e)
		}
		a.Standing = issuer
	}
	a.requestLogs.started = time.Now()
	mux := http.NewServeMux()
	if a.AdminKey != "" {
		a.mountAmber(mux)
	}
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("ok\n"))
	})
	mux.HandleFunc("GET /service.json", func(w http.ResponseWriter, r *http.Request) {
		if a.Service == nil {
			fail(w, 503, "service_unavailable", "The service connection is not configured.")
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		// Public display metadata only. The worker still obtains authenticated
		// wallet policy from the coordinator before connecting to providers.
		connection := a.Service.Connection
		w.Header().Set("Arket-Network-Label", string(connection.Network))
		connection.Relays = a.browserRelayRoutes()
		if connection.ExpirationRelays != nil {
			supported := []string{}
			for i, raw := range a.Service.Connection.Relays {
				if i < len(connection.Relays) && slices.Contains(*connection.ExpirationRelays, raw) {
					supported = append(supported, connection.Relays[i])
				}
			}
			connection.ExpirationRelays = &supported
		}
		writeJSON(w, 200, connection)
	})
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) { fail(w, 404, "not_found", "Endpoint not found.") })
	if frontend != nil {
		mux.HandleFunc("GET /__dev/trade-lab", func(w http.ResponseWriter, r *http.Request) {
			entry := r.Clone(r.Context())
			entry.URL.Path = "/trade-lab.html"
			frontend.ServeHTTP(w, entry)
		})
		mux.Handle("/", frontend)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		if !validRequestHost(r.Host) {
			w.Header().Set("Cache-Control", "no-store")
			fail(w, http.StatusForbidden, "host", "Use a valid application address.")
			return
		}
		if deployment.Mainnet {
			origin, err := url.Parse(a.Origin)
			if err != nil || origin.Scheme != "https" || !strings.EqualFold(r.Host, origin.Host) {
				fail(w, http.StatusForbidden, "host", "Use this release’s configured address.")
				return
			}
		}
		policy := "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' https://arkade-os.github.io https://mutinynet.arkade.sh https://delegator.mutinynet.arkade.sh https://executor.mutinynet.arkade.sh https://lnurl.mutinynet.arkade.sh https://mempool.mutinynet.arkade.sh https://mutinynetswap.lendasat.com wss: ws://127.0.0.1:* ws://localhost:*; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
		if deployment.Mainnet {
			policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src 'self' wss: https://arkade.computer https://mempool.arkade.sh https://executor.arkade.sh; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
			if a.MainnetLightning {
				policy = strings.Replace(policy, "connect-src 'self'", "connect-src 'self' https://arkade-os.github.io/solver-registry/ https://lnurl.arkade.sh https://arkade.money", 1)
			}
		}
		if strings.HasPrefix(r.URL.Path, "/assets/lnurl-payer.worker-") && strings.HasSuffix(r.URL.Path, ".js") {
			policy = "default-src 'none'; script-src 'self'; connect-src https:"
		}
		lab := r.URL.Path == "/__dev/trade-lab" || r.URL.Path == "/trade-lab.html"
		if lab {
			// Only local artwork may be fetched. The isolated presentation entry
			// cannot open a wallet worker, contact an API/provider or publish chat.
			policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src http://" + r.Host + "/assets/ https://" + r.Host + "/assets/; worker-src 'none'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'"
		}
		w.Header().Set("Content-Security-Policy", policy)
		// The entry page selects content-hashed scripts/workers. Revalidate it
		// instead of letting a retained wallet heuristically cache an old build.
		if r.URL.Path == "/" || r.URL.Path == "/index.html" || lab {
			w.Header().Set("Cache-Control", "no-cache")
		}
		if strings.HasPrefix(r.URL.Path, "/api/") || r.URL.Path == "/relay" || r.URL.Path == "/recovery-relay" || r.URL.Path == "/service.json" {
			w.Header().Set("Cache-Control", "no-store")
			if origin := r.Header.Get("Origin"); origin != "" && !a.allowsOrigin(origin, r.Host) {
				fail(w, 403, "origin", "Unrecognized origin.")
				return
			}
			if site := r.Header.Get("Sec-Fetch-Site"); site == "cross-site" || site == "same-site" {
				fail(w, 403, "origin", "Unrecognized origin.")
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}
func (a *API) challengeCall(ctx context.Context) (wire.Challenge, *applicationError) {
	nonce := randomToken()
	_, err := a.Store.Pool.Exec(ctx, `WITH stale AS (DELETE FROM arket_v1.challenges WHERE expires_at<now()),
 gone AS (DELETE FROM arket_v1.sessions WHERE expires_at<now()-interval '1 hour')
 INSERT INTO arket_v1.challenges(nonce,expires_at) VALUES ($1,now()+interval '2 minutes')`, nonce)
	if err != nil {
		return wire.Challenge{}, internalError(err)
	}
	return wire.Challenge{Nonce: nonce, Coordinator: market.Coordinator, Network: market.Network}, nil
}

type sessionResult struct {
	Session wire.Session `json:"session"`
	Token   string       `json:"token"`
}

func (a *API) openSessionCall(ctx context.Context, proof wire.SessionProof, channel string) (sessionResult, *applicationError) {
	message := channelSessionBytes(proof.Nonce, proof.PublicKey, channel)
	if len(proof.Nonce) != 64 || !market.Verify(proof.PublicKey, proof.Signature, message) {
		return sessionResult{}, &applicationError{401, "invalid_proof", "Invalid session proof."}
	}
	tx, err := a.Store.Pool.Begin(ctx)
	if err != nil {
		return sessionResult{}, internalError(err)
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `DELETE FROM arket_v1.challenges WHERE nonce=$1 AND expires_at>now()`, proof.Nonce)
	if err != nil {
		return sessionResult{}, internalError(err)
	}
	if tag.RowsAffected() != 1 {
		return sessionResult{}, &applicationError{401, "expired_challenge", "Request a fresh session challenge."}
	}
	token := randomToken()
	expiry := time.Now().Add(8 * time.Hour)
	_, err = tx.Exec(ctx, `INSERT INTO arket_v1.sessions(token_hash,actor,expires_at,transport_key) VALUES ($1,$2,$3,$4)`, tokenHash(token+channel), proof.PublicKey, expiry, channel)
	if err == nil {
		_, err = tx.Exec(ctx, `INSERT INTO arket_v1.session_actors(token_hash,actor) VALUES ($1,$2)`, tokenHash(token+channel), proof.PublicKey)
	}
	if err == nil {
		err = tx.Commit(ctx)
	}
	if err != nil {
		return sessionResult{}, internalError(err)
	}
	return sessionResult{wire.Session{Actor: proof.PublicKey, Coordinator: market.Coordinator, Network: market.Network, Fixture: a.Fixture}, token}, nil
}

func (a *API) authorizeActorCall(ctx context.Context, session authSession, proof wire.SessionProof) *applicationError {
	if len(proof.Nonce) != 64 || !market.Verify(proof.PublicKey, proof.Signature, market.SessionActorBytes(proof.Nonce, session.Actor, proof.PublicKey)) {
		return &applicationError{403, "invalid_proof", "This trade persona must authorize the current browser session."}
	}
	var consumed bool
	err := a.Store.Pool.QueryRow(ctx, `WITH consumed AS (
 DELETE FROM arket_v1.challenges WHERE nonce=$1 AND expires_at>now() RETURNING nonce
 ), granted AS (
 INSERT INTO arket_v1.session_actors(token_hash,actor) SELECT $2,$3 FROM consumed ON CONFLICT DO NOTHING
 ) SELECT EXISTS(SELECT 1 FROM consumed)`, proof.Nonce, session.Hash, proof.PublicKey).Scan(&consumed)
	if err != nil {
		return internalError(err)
	}
	if !consumed {
		return &applicationError{401, "expired_challenge", "Request a fresh session challenge."}
	}
	return nil
}

func (a *API) sessionCall(ctx context.Context, token string) (authSession, *applicationError) {
	var session authSession
	if len(token) != 128 {
		return session, &applicationError{401, "session_required", "Reconnect your browser session."}
	}
	session.Hash = tokenHash(token)
	err := a.Store.Pool.QueryRow(ctx, `SELECT actor,expires_at,ARRAY(SELECT actor FROM arket_v1.session_actors WHERE token_hash=$1) FROM arket_v1.sessions WHERE token_hash=$1 AND expires_at>now()`, session.Hash).Scan(&session.Actor, &session.Expires, &session.Actors)
	if errors.Is(err, pgx.ErrNoRows) {
		return session, &applicationError{401, "session_required", "Reconnect your browser session."}
	}
	if err != nil {
		return session, internalError(err)
	}
	return session, nil
}

type snapshotInput struct {
	Recent        bool                      `json:"recent"`
	Authorization *wire.SignedWriterCommand `json:"authorization,omitempty"`
	Listed        bool                      `json:"listed"`
	After         string                    `json:"after"`
	History       bool                      `json:"history"`
	Through       string                    `json:"through"`
}

func (a *API) snapshotCall(ctx context.Context, session authSession, in snapshotInput) (wire.Snapshot, *applicationError) {
	if in.Recent {
		proof := in.Authorization
		if proof == nil || proof.Command.Action != "archive" || proof.Command.Scope != nil || market.ValidateWriter(proof.Command) != nil || !market.Verify(proof.Command.Key, proof.CoordinationSignature, market.WriterBytes(proof.Command)) || !market.Verify(proof.Command.Device, proof.DeviceSignature, market.WriterBytes(proof.Command)) {
			return wire.Snapshot{}, &applicationError{403, "recent_authorization", "Account read authorization is required."}
		}
		out, err := a.Store.RecentTrades(ctx, proof.Command.Key)
		if err != nil {
			return out, internalError(err)
		}
		return out, nil
	}

	if in.After != "" && !market.ValidID(in.After) || in.Listed && in.History || in.Through != "" && (in.Listed || !in.History || !market.ValidID(in.Through) || in.After != "" && in.Through <= in.After) {
		return wire.Snapshot{}, &applicationError{400, "invalid_page", "Use a valid trade cursor and history view."}
	}
	out, err := a.Store.Snapshot(ctx, session.Actors, in.Listed, in.After, in.History, in.Through)
	if err != nil {
		return wire.Snapshot{}, internalError(err)
	}
	return out, nil
}

func (a *API) listingCall(ctx context.Context, id string) (wire.Trade, *applicationError) {
	if !market.ValidID(id) {
		return wire.Trade{}, &applicationError{404, "not_found", "Offer no longer available."}
	}
	out, err := a.Store.Listing(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, &applicationError{404, "not_found", "Offer no longer available."}
	}
	if err != nil {
		return out, internalError(err)
	}
	return out, nil
}

func (a *API) tradeCall(ctx context.Context, s authSession, id string, summary bool) (wire.Trade, *applicationError) {
	if !market.ValidID(id) {
		return wire.Trade{}, &applicationError{404, "not_found", "Trade not found."}
	}
	out, err := a.Store.Trade(ctx, s.Actors, id, summary)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, &applicationError{404, "not_found", "Trade not found."}
	}
	if err != nil {
		return out, internalError(err)
	}
	return out, nil
}
