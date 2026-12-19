package httpapi

import "net/http"

// Trade Lab is a static preview. Only local artwork may be fetched. It has no
// wallet worker, coordinator endpoints or permission to contact a provider.
func TradeLabHandler(frontend http.Handler) http.Handler {
	mux := http.NewServeMux()
	mountPage(mux, frontend, "/trade-lab.html")
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !validRequestHost(r.Host) {
			http.Error(w, "invalid host", http.StatusForbidden)
			return
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; connect-src http://"+r.Host+"/assets/ https://"+r.Host+"/assets/; worker-src 'none'; img-src 'self' data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; object-src 'none'")
		mux.ServeHTTP(w, r)
	})
}
