package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCompressedFrontendAssets(t *testing.T) {
	web := t.TempDir()
	if err := os.MkdirAll(filepath.Join(web, "assets", "currencies"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, mime string }{{"app-test.js", "text/javascript"}, {"app-test.css", "text/css"}, {"currencies/rs.svg", "image/svg+xml"}} {
		name := "assets/" + tc.name
		for suffix, body := range map[string]string{"": "original", ".br": "compressed"} {
			if err := os.WriteFile(filepath.Join(web, name+suffix), []byte(body), 0600); err != nil {
				t.Fatal(err)
			}
		}
		r := httptest.NewRequest("GET", "/"+name, nil)
		r.Header.Set("Accept-Encoding", "br")
		w := httptest.NewRecorder()
		compressedAssets(web, http.FileServer(http.Dir(web))).ServeHTTP(w, r)
		if w.Code != 200 || w.Body.String() != "compressed" || w.Header().Get("Content-Encoding") != "br" ||
			!strings.HasPrefix(w.Header().Get("Content-Type"), tc.mime) || w.Header().Get("Vary") != "Accept-Encoding" {
			t.Errorf("%s: status=%d body=%q headers=%v", name, w.Code, w.Body.String(), w.Header())
		}
	}
}

func TestVerifierAssetEncoding(t *testing.T) {
	web := t.TempDir()
	for suffix, body := range map[string]string{"": "identity", ".br": "br", ".gz": "gzip"} {
		if err := os.WriteFile(filepath.Join(web, verifierAsset+suffix), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	handler := compressedAssets(web, http.FileServer(http.Dir(web)))
	for _, tc := range []struct {
		accept, method, encoding, body string
		status                         int
	}{
		{"", "GET", "", "identity", 200},
		{"gzip, br", "GET", "br", "br", 200},
		{"br;q=0, gzip", "GET", "gzip", "gzip", 200},
		{"br;q=0.2, gzip;q=0.9", "GET", "gzip", "gzip", 200},
		{"br;q=0.2, identity;q=0.9", "GET", "", "identity", 200},
		{"br", "HEAD", "br", "", 200},
		{"*;q=0", "GET", "", "No acceptable verifier encoding\n", 406},
	} {
		r := httptest.NewRequest(tc.method, "/"+verifierAsset, nil)
		r.Header.Set("Accept-Encoding", tc.accept)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.status || w.Body.String() != tc.body || w.Header().Get("Content-Encoding") != tc.encoding ||
			w.Header().Get("Vary") != "Accept-Encoding" || (w.Code == 200 && w.Header().Get("Content-Type") != "application/wasm") {
			t.Errorf("%s %q: status=%d body=%q headers=%v", tc.method, tc.accept, w.Code, w.Body.String(), w.Header())
		}
	}
}
