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

var compressedAssetPath = regexp.MustCompile(`^/assets/([A-Za-z0-9_.-]+\.(js|css)|(brand|currencies|help/diagrams|payment-methods)/[A-Za-z0-9_.-]+\.svg)$`)

type assetEncoding struct {
	name, suffix string
	weight       float64
}

// Order the supported codings by preference. A build omits a sidecar
// whenever compression would increase the size of that particular asset.
func acceptedEncodings(header http.Header) ([2]assetEncoding, bool) {
	weights := map[string]float64{}
	for _, line := range header.Values("Accept-Encoding") {
		for value := range strings.SplitSeq(line, ",") {
			name, param, hasParam := strings.Cut(value, ";")
			weight := 1.0
			if hasParam {
				key, raw, ok := strings.Cut(strings.TrimSpace(param), "=")
				q, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
				if !ok || !strings.EqualFold(key, "q") || err != nil || !(q >= 0 && q <= 1) {
					q = 0
				}
				weight = q
			}
			weights[strings.ToLower(strings.TrimSpace(name))] = weight
		}
	}
	wildcard, hasWildcard := weights["*"]
	identity, explicit := weights["identity"]
	allowIdentity := identity > 0 || (!explicit && (!hasWildcard || wildcard > 0))
	quality := func(name string) float64 {
		q, ok := weights[name]
		if !ok {
			q = wildcard
		}
		if q < identity {
			return 0
		}
		return q
	}
	br := assetEncoding{"br", ".br", quality("br")}
	gzip := assetEncoding{"gzip", ".gz", quality("gzip")}
	if gzip.weight > br.weight {
		return [2]assetEncoding{gzip, br}, allowIdentity
	}
	return [2]assetEncoding{br, gzip}, allowIdentity
}

// Only negotiate known asset variants, without changing the original URL.
func compressedAssets(web string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := r.URL.Path
		verifier := name == "/"+verifierAsset || name == "/wasm_exec.js"
		hashed := hashedAssetPath.MatchString(name)
		compressible := verifier || compressedAssetPath.MatchString(name)
		if (r.Method != http.MethodGet && r.Method != http.MethodHead) || (!hashed && !compressible) {
			next.ServeHTTP(w, r)
			return
		}
		path := filepath.Join(web, strings.TrimPrefix(name, "/"))
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
			next.ServeHTTP(w, r)
			return
		}
		if verifier {
			// A deploy may replace the compiler and its matching runtime shim.
			w.Header().Set("Cache-Control", "no-cache")
		} else if hashed {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		if !compressible {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Accept-Encoding")
		choices, allowIdentity := acceptedEncodings(r.Header)
		for _, encoding := range choices {
			if encoding.weight == 0 {
				break
			}
			f, err := os.Open(path + encoding.suffix)
			if err != nil {
				continue
			}
			defer f.Close()
			info, err := f.Stat()
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			w.Header().Set("Content-Type", mime.TypeByExtension(filepath.Ext(name)))
			w.Header().Set("Content-Encoding", encoding.name)
			http.ServeContent(w, r, name, info.ModTime(), f)
			return
		}
		if !allowIdentity {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "No acceptable asset encoding", http.StatusNotAcceptable)
			return
		}
		next.ServeHTTP(w, r)
	})
}
