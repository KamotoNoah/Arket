package ark

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRenewalQueueRequiresOneExactRegistration(t *testing.T) {
	for _, tc := range []struct {
		name, reply   string
		found, failed bool
	}{
		{"empty", `{}`, false, false},
		{"empty protobuf", `{"intent":null,"intents":[]}`, false, false},
		{"empty list", `{"intents":[]}`, false, false},
		{"same", `{"intents":[{"message":"register","proof":"signed"}]}`, true, false},
		{"another input", `{"intents":[{"message":"register","proof":"different"}]}`, false, true},
		{"another message", `{"intents":[{"message":"other","proof":"signed"}]}`, false, true},
		{"overlap", `{"intents":[{"message":"register","proof":"signed"},{"message":"register","proof":"other"}]}`, false, true},
		{"shadowed overlap", `{"intents":[{"message":"register","proof":"other"}],"intents":[{"message":"register","proof":"signed"}]}`, false, true},
		{"shadowed proof", `{"intents":[{"message":"register","proof":"other","proof":"signed"}]}`, false, true},
		{"shadowed message", `{"intents":[{"message":"other","message":"register","proof":"signed"}]}`, false, true},
		{"shadowed singular", `{"intent":{"message":"register","proof":"other"},"intent":null,"intents":[]}`, false, true},
		{"noncanonical key", `{"Intents":[{"message":"register","proof":"signed"}]}`, false, true},
		{"unavailable", `{"error":"unavailable"}`, false, true},
		{"ambiguous", `{"intent":{"message":"register","proof":"signed"}}`, false, true},
		{"truncated", `{"intents":[`, false, true},
		{"trailing", `{}{}`, false, true},
		{"null", `null`, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var req struct {
					Intent struct{ Proof, Message string }
				}
				decoder := json.NewDecoder(r.Body)
				decoder.DisallowUnknownFields()
				if r.Method != "POST" || r.URL.String() != "/v1/intent" || decoder.Decode(&req) != nil || req.Intent.Proof != "read" || req.Intent.Message != "get-intent" {
					t.Error("lookup request disclosed more than its proof")
				}
				fmt.Fprint(w, tc.reply)
			}))
			defer server.Close()
			found, err := LookupQueuedRenewal(t.Context(), server.URL, "read", "get-intent", "signed", "register")
			if found != tc.found || (err != nil) != tc.failed {
				t.Fatalf("found %v err %v", found, err)
			}
		})
	}
}

func TestRenewalQueueDoesNotForwardProof(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/intent" {
			t.Error("followed a redirect with the lookup proof")
		}
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	if _, err := LookupQueuedRenewal(context.Background(), server.URL, "proof", "inspect", "other", "message"); err == nil {
		t.Fatal("accepted redirected response")
	}
}
