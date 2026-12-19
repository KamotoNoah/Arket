package httpapi

import (
	"arket/server/internal/deployment"
	"context"
	"crypto/rand"
	"encoding/json"
	"fiatjaf.com/nostr"
	"net/http"
	"sync"
	"time"
)

// The admin session admits scoped case operations. Arbiter commands retain their own signatures.
func (a *API) mountAmber(mux *http.ServeMux, origin string) {
	const base = "/api/admin/"
	// Cookies are scoped to a host, not a port. Local dashboards share a host.
	const challengeCookie = "amber_challenge_" + deployment.Network
	const sessionCookie = "amber_session_" + deployment.Network
	var mu sync.Mutex
	pending := map[string]time.Time{}
	sessions := map[string]time.Time{}
	cookie := func(w http.ResponseWriter, name, value string, age int) {
		http.SetCookie(w, &http.Cookie{Name: name, Value: value, Path: base, HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode, MaxAge: age})
	}
	valid := func(r *http.Request, name string, items map[string]time.Time, consume bool) bool {
		c, err := r.Cookie(name)
		if err != nil {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		until := items[c.Value]
		if consume || time.Now().After(until) {
			delete(items, c.Value)
		}
		return time.Now().Before(until)
	}
	issue := func(items map[string]time.Time, ttl time.Duration) string {
		mu.Lock()
		defer mu.Unlock()
		for k, t := range items {
			if time.Now().After(t) {
				delete(items, k)
			}
		}
		if len(items) >= 512 {
			return ""
		}
		token := rand.Text()
		items[token] = time.Now().Add(ttl)
		return token
	}
	mux.HandleFunc("POST "+base+"challenge", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != origin {
			http.Error(w, "origin", 403)
			return
		}
		nonce := issue(pending, 2*time.Minute)
		if nonce == "" {
			http.Error(w, "busy", 429)
			return
		}
		cookie(w, challengeCookie, nonce, 120)
		writeJSON(w, 200, map[string]string{"challenge": nonce, "pubkey": a.AdminKey, "origin": origin})
	})
	mux.HandleFunc("POST "+base+"login", func(w http.ResponseWriter, r *http.Request) {
		var ev nostr.Event
		c, err := r.Cookie(challengeCookie)
		if err != nil || r.Header.Get("Origin") != origin || json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&ev) != nil || ev.Kind != 27235 || ev.PubKey.Hex() != a.AdminKey || ev.Content != "" || int64(ev.CreatedAt) < time.Now().Unix()-120 || int64(ev.CreatedAt) > time.Now().Unix()+15 || !ev.CheckID() || !ev.VerifySignature() ||
			len(ev.Tags) != 3 || !exactTag(ev.Tags[0], "u", origin+base+"login") || !exactTag(ev.Tags[1], "method", "POST") || !exactTag(ev.Tags[2], "challenge", c.Value) || !valid(r, challengeCookie, pending, true) {
			http.Error(w, "invalid login", 403)
			return
		}
		token := issue(sessions, 15*time.Minute)
		if token == "" {
			http.Error(w, "busy", 429)
			return
		}
		cookie(w, sessionCookie, token, 900)
		w.WriteHeader(204)
	})
	mux.HandleFunc("GET "+base+"treasury-backup", func(w http.ResponseWriter, r *http.Request) {
		if !valid(r, sessionCookie, sessions, false) {
			http.Error(w, "Sign in with Amber.", 403)
			return
		}
		if a.Store.Treasury == nil {
			http.Error(w, "Treasury is not configured.", 409)
			return
		}
		var index int
		err := a.Store.Pool.QueryRow(r.Context(), "SELECT COALESCE((SELECT last_index FROM arket_v1.treasury WHERE descriptor=$1),-1)", a.Store.Treasury.Descriptor).Scan(&index)
		if err != nil {
			http.Error(w, "Treasury unavailable.", 503)
			return
		}
		w.Header().Set("Content-Disposition", `attachment; filename="arket-treasury.json"`)
		writeJSON(w, 200, map[string]any{"version": 1, "descriptor": a.Store.Treasury.Descriptor, "lastIndex": index, "network": deployment.Network, "operator": deployment.Signer, "exitDelay": deployment.ExitDelay})
	})
	mux.HandleFunc("GET "+base+"session", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		c, e := r.Cookie(sessionCookie)
		if e != nil || !valid(r, sessionCookie, sessions, false) {
			w.WriteHeader(403)
			return
		}
		mu.Lock()
		until := sessions[c.Value]
		mu.Unlock()
		writeJSON(w, 200, map[string]int64{"expiresAt": until.UnixMilli()})
	})
	mux.HandleFunc("POST "+base+"logout", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != origin {
			http.Error(w, "origin", 403)
			return
		}
		valid(r, sessionCookie, sessions, true)
		cookie(w, sessionCookie, "", -1)
		w.WriteHeader(204)
	})
	slots := make(chan struct{}, 2)
	for _, operation := range []string{"review", "case-status", "case-chat", "ruling", "open-bitcoin"} {
		mux.HandleFunc("POST "+base+operation, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			if r.Header.Get("Origin") != origin || !valid(r, sessionCookie, sessions, false) {
				http.Error(w, "Sign in with Amber.", 403)
				return
			}
			select {
			case slots <- struct{}{}:
				defer func() { <-slots }()
			default:
				http.Error(w, "A case operation is in progress. Try again.", 429)
				return
			}
			if operation == "case-chat" {
				a.adminCaseChat(w, r)
				return
			}
			a.adminCase(w, r, operation)
		})
	}
	mux.HandleFunc("POST "+base+"query", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != origin || !valid(r, sessionCookie, sessions, false) {
			http.Error(w, "Sign in with Amber.", 403)
			return
		}
		var payload json.RawMessage
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192)).Decode(&payload) != nil {
			http.Error(w, "invalid query", 400)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
		defer cancel()
		out, err := a.readAdmin(ctx, payload)
		if err != nil {
			fail(w, err.Status, err.Code, err.Message)
			return
		}
		writeJSON(w, 200, out)
	})
}
func exactTag(tag nostr.Tag, k, v string) bool { return len(tag) == 2 && tag[0] == k && tag[1] == v }
