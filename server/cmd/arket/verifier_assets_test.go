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
		{"*;q=0", "GET", "", "No acceptable asset encoding\n", 406},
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

func TestPartialEncodingSet(t *testing.T) {
	web := t.TempDir()
	if err := os.Mkdir(filepath.Join(web, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	name := "/assets/app-A1bc_def.js"
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(web, path), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write(name, "source")
	write(name+".br", "small")
	handler := compressedAssets(web, http.FileServer(http.Dir(web)))
	for _, tc := range []struct {
		accept, encoding, body string
		status                 int
	}{
		{"gzip, br;q=0.8, identity;q=0", "br", "small", 200},
		{"gzip, *;q=0.3", "br", "small", 200},
		{"gzip, BR;Q=0.5", "br", "small", 200},
		{"gzip, br;q=0.4, identity;q=0.6", "", "source", 200},
		{"gzip, br;q=0, identity;q=0", "", "", 406},
	} {
		r := httptest.NewRequest("GET", name, nil)
		r.Header.Set("Accept-Encoding", tc.accept)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get("Content-Encoding") != tc.encoding || tc.status == 200 && w.Body.String() != tc.body {
			t.Errorf("%q returned %d, %q, %q", tc.accept, w.Code, w.Header().Get("Content-Encoding"), w.Body.String())
		}
		if tc.status == 406 && strings.Contains(w.Header().Get("Cache-Control"), "immutable") {
			t.Error("negotiation failure cached as an immutable asset")
		}
	}
	write("assets/removed-A1bc_def.js.gz", "old")
	r := httptest.NewRequest("GET", "/assets/removed-A1bc_def.js", nil)
	r.Header.Set("Accept-Encoding", "gzip")
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, r)
	if w.Code != 404 {
		t.Fatal("served an orphaned encoding", w.Code)
	}
}
