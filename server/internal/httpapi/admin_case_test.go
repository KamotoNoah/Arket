package httpapi

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCaseOperationsRequireAmber(t *testing.T) {
	a := API{Origin: "https://admin.example"}
	mux := http.NewServeMux()
	a.mountAmber(mux, a.Origin)
	for _, op := range []string{"review", "case-status", "ruling", "case-chat", "open-bitcoin"} {
		for _, origin := range []string{a.Origin, "https://other.example"} {
			req := httptest.NewRequest("POST", "/api/admin/"+op, nil)
			req.Header.Set("Origin", origin)
			w := httptest.NewRecorder()
			mux.ServeHTTP(w, req)
			if w.Code != http.StatusForbidden {
				t.Fatalf("%s admitted without a session: %d", op, w.Code)
			}
		}
	}
}
