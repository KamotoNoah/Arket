package main

import (
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

const verifierAsset = "exit-verify.wasm"

// Vite emits content-hashed files directly under assets/. Public catalogue
// and branding paths are nested and keep their ordinary revalidation policy.
var hashedAssetPath = regexp.MustCompile(`^/assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(js|css|arkid|woff2)$`)

var compressedAssetPath = regexp.MustCompile(`^/assets/([A-Za-z0-9_.-]+\.(js|css)|(brand|currencies|payment-methods)/[A-Za-z0-9_.-]+\.svg)$`)

// Only negotiate known asset variants, without changing the original URL.
func compressedAssets(web string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/"+verifierAsset || r.URL.Path == "/wasm_exec.js" {
			// A deploy may replace the compiler and its matching runtime shim.
			w.Header().Set("Cache-Control", "no-cache")
		}
		name := r.URL.Path
		if (r.Method == http.MethodGet || r.Method == http.MethodHead) && hashedAssetPath.MatchString(name) {
			if info, err := os.Stat(filepath.Join(web, strings.TrimPrefix(name, "/"))); err == nil && info.Mode().IsRegular() {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			}
		}
		if (name != "/"+verifierAsset && name != "/wasm_exec.js" && !compressedAssetPath.MatchString(name)) ||
			(r.Method != http.MethodGet && r.Method != http.MethodHead) {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Accept-Encoding")
		weights := map[string]float64{}
		for _, value := range strings.Split(strings.Join(r.Header.Values("Accept-Encoding"), ","), ",") {
			name, param, hasParam := strings.Cut(value, ";")
			weight := 1.0
			if hasParam {
				q, ok := strings.CutPrefix(strings.TrimSpace(param), "q=")
				var err error
				weight, err = strconv.ParseFloat(q, 64)
				if !ok || err != nil || !(weight >= 0 && weight <= 1) {
					weight = 0
				}
			}
			weights[strings.ToLower(strings.TrimSpace(name))] = weight
		}
		quality := func(name string) float64 {
			if q, ok := weights[name]; ok {
				return q
			}
			return weights["*"]
		}
		best := 0.0
		coding, suffix := "", ""
		for _, variant := range []struct{ coding, suffix string }{{"br", ".br"}, {"gzip", ".gz"}} {
			if q := quality(variant.coding); q > best {
				best, coding, suffix = q, variant.coding, variant.suffix
			}
		}
		identity, explicit := weights["identity"]
		wildcard, hasWildcard := weights["*"]
		allowIdentity := (explicit && identity > 0) || (!explicit && (!hasWildcard || wildcard > 0))
		if identity > best {
			coding, suffix = "", ""
		}
		if suffix != "" {
			f, err := os.Open(filepath.Join(web, strings.TrimPrefix(name, "/")+suffix))
			if err == nil {
				defer f.Close()
				if info, err := f.Stat(); err == nil && info.Mode().IsRegular() {
					w.Header().Set("Content-Type", mime.TypeByExtension(filepath.Ext(name)))
					w.Header().Set("Content-Encoding", coding)
					http.ServeContent(w, r, name, info.ModTime(), f)
					return
				}
			}
		}
		if !allowIdentity {
			http.Error(w, "No acceptable verifier encoding", http.StatusNotAcceptable)
			return
		}
		next.ServeHTTP(w, r)
	})
}
