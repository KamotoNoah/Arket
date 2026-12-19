package bitcoin

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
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

func TestStatusAndTransactionRequireTheSameConfirmation(t *testing.T) {
	id := strings.Repeat("a", 64)
	for name, reply := range map[string]string{
		"empty":             `{}`,
		"no confirmation":   `{"block_height":1}`,
		"null confirmation": `{"confirmed":null}`,
		"missing block":     `{"confirmed":true,"block_height":1}`,
		"missing height":    `{"confirmed":true,"block_hash":"` + id + `"}`,
		"invalid block":     `{"confirmed":true,"block_height":1,"block_hash":"short"}`,
		"oversized status":  `{"confirmed":false}` + strings.Repeat(" ", 16*1024),
	} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/hex") {
					fmt.Fprint(w, "00")
					return
				}
				fmt.Fprint(w, reply)
			}))
			defer server.Close()
			observer := Observer{URL: server.URL}
			if _, err := observer.Transaction(t.Context(), id); err == nil {
				t.Error("full read accepted incomplete status")
			}
			if _, err := observer.Status(t.Context(), id); err == nil {
				t.Error("status read accepted incomplete status")
			}
		})
	}
}

func TestProviderMaturityFeesAndOutputObservations(t *testing.T) {
	base, tip := strings.Repeat("a", 64), strings.Repeat("b", 64)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /block-height/9", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, base) })
	mux.HandleFunc("GET /blocks/tip/hash", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, tip) })
	for id, median := range map[string]int{base: 1000, tip: 1512} {
		mux.HandleFunc("GET /block/"+id, func(w http.ResponseWriter, _ *http.Request) {
			fmt.Fprintf(w, `{"id":"%s","mediantime":%d}`, id, median)
		})
	}
	mux.HandleFunc("GET /v1/fees/recommended", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `{"fastestFee":12}`) })
	mux.HandleFunc("GET /tx/"+tip+"/outspends", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `[{"spent":false}]`) })
	server := httptest.NewServer(mux)
	defer server.Close()
	observer := Observer{URL: server.URL}
	ctx := t.Context()
	for delay, want := range map[int64]bool{511: true, 512: true, 513: false, math.MaxInt64: false} {
		if ready, err := observer.Mature(ctx, 10, delay); err != nil || ready != want {
			t.Errorf("delay %d: ready %t, error %v", delay, ready, err)
		}
	}
	if ready, err := observer.Mature(ctx, 10, -1); err == nil || ready {
		t.Error("accepted negative delay")
	}
	if _, err := observer.Status(ctx, tip); !errors.Is(err, ErrAbsent) {
		t.Error("expected absent transaction", err)
	}
	if rate, err := observer.FeeRate(ctx); err != nil || rate != 12 {
		t.Error("recommended fee fallback", rate, err)
	}
	if spends, err := observer.Outspends(ctx, tip); err != nil || len(spends) != 1 || spends[0].Spent == nil || *spends[0].Spent {
		t.Error("missing unspent observation", err)
	}
}

func TestProviderRequiresAcknowledgementForSingleAndPairedSubmission(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /tx", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("Content-Type") == "text/plain" && string(body) == "00" {
			fmt.Fprintln(w, strings.Repeat("b", 64))
		}
	})
	mux.HandleFunc("POST /txs/package", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if r.Header.Get("Content-Type") == "application/json" && string(body) == `["00","11"]` {
			fmt.Fprint(w, `{"package_msg":"success"}`)
			return
		}
		fmt.Fprint(w, `{"package_msg":"unknown"}`)
	})
	server := httptest.NewServer(mux)
	defer server.Close()
	observer := Observer{URL: server.URL}
	for _, group := range [][]string{{"00"}, {"00", "11"}} {
		if err := observer.Submit(t.Context(), group); err != nil {
			t.Fatal(err)
		}
	}
	for _, group := range [][]string{nil, {"11"}, {"11", "00"}, {"00", "11", "22"}} {
		if err := observer.Submit(t.Context(), group); err == nil {
			t.Error("unexpected admission", group)
		}
	}
}
