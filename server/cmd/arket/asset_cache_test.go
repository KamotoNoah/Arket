package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestFrontendAssetCachePolicy(t *testing.T) {
	web := t.TempDir()
	const immutable = "public, max-age=31536000, immutable"
	for _, tc := range []struct{ path, cache, encoding string }{
		{"/assets/app-A1bc_def.js", immutable, "br"},
		{"/assets/animals-Ab1cdeF9.arkid", immutable, ""},
		{"/assets/brand/wordmark.svg", "", "br"},
		{"/assets/currencies/rs.svg", "", "br"},
		{"/wasm_exec.js", "no-cache", "br"},
		{"/exit-verify.wasm", "no-cache", "br"},
		{"/assets/missing-Ab1cdeF9.js", "", ""},
	} {
		file := filepath.Join(web, tc.path[1:])
		status := http.StatusOK
		if tc.path == "/assets/missing-Ab1cdeF9.js" {
			status = http.StatusNotFound
		} else {
			if err := os.MkdirAll(filepath.Dir(file), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(file, []byte("original"), 0600); err != nil {
				t.Fatal(err)
			}
			if tc.encoding != "" {
				if err := os.WriteFile(file+".br", []byte("encoded"), 0600); err != nil {
					t.Fatal(err)
				}
			}
		}
		r := httptest.NewRequest(http.MethodGet, tc.path, nil)
		r.Header.Set("Accept-Encoding", "br")
		w := httptest.NewRecorder()
		compressedAssets(web, http.FileServer(http.Dir(web))).ServeHTTP(w, r)
		if w.Code != status || w.Header().Get("Cache-Control") != tc.cache || w.Header().Get("Content-Encoding") != tc.encoding {
			t.Errorf("%s: status=%d headers=%v", tc.path, w.Code, w.Header())
		}
	}
}
