package bitcoin

import (
	"context"

	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestExactTransactionObservationBoundsAndCancellation(t *testing.T) {
	id := strings.Repeat("a", 64)
	for _, mode := range []string{"confirmed", "unconfirmed", "missing", "outage", "changed status", "oversized status", "oversized transaction", "redirect", "cancelled"} {
		t.Run(mode, func(t *testing.T) {
			calls := []string{}
			entered := make(chan struct{}, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls = append(calls, r.URL.Path)
				if mode == "cancelled" {
					entered <- struct{}{}
					<-r.Context().Done()
					return
				}
				if mode == "redirect" {
					http.Redirect(w, r, "/history", 302)
					return
				}
				if mode == "missing" {
					w.WriteHeader(404)
					return
				}
				if mode == "outage" {
					w.WriteHeader(503)
					return
				}
				if strings.HasSuffix(r.URL.Path, "/hex") {
					if mode == "oversized transaction" {
						fmt.Fprint(w, strings.Repeat("0", 8*1024*1024+1))
						return
					}
					fmt.Fprint(w, "00")
					return
				}
				if mode == "changed status" {
					fmt.Fprint(w, `{"confirmed":true,"block_height":"invalid"}`)
					return
				}
				if mode == "oversized status" {
					fmt.Fprint(w, strings.Repeat(" ", 16*1024+1))
					return
				}
				fmt.Fprintf(w, `{"confirmed":%t,"block_height":100,"block_hash":"%s"}`, mode != "unconfirmed", strings.Repeat("3", 64))
			}))
			defer server.Close()
			provider := Observer{URL: server.URL}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if mode == "cancelled" {
				go func() { <-entered; cancel() }()
			}
			value, err := provider.Transaction(ctx, id)
			if mode == "confirmed" || mode == "unconfirmed" {
				if err != nil || value.Raw != "00" || value.Confirmed != (mode == "confirmed") || len(calls) != 2 {
					t.Fatal("exact observation failed", err)
				}
			} else if err == nil {
				t.Fatal("unbounded or unavailable observation was accepted")
			}
			for _, path := range calls {
				if path != "/tx/"+id+"/hex" && path != "/tx/"+id+"/status" {
					t.Fatal("observer escaped exact transaction scope")
				}
			}
		})
	}
	provider := Observer{URL: "http://127.0.0.1:1"}
	if _, err := provider.Transaction(context.Background(), "../history"); err == nil {
		t.Fatal("invalid ID reached transport")
	}
}
