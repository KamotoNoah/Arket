package httpapi

import (
	"context"
	"net/http"
	"sync/atomic"
	"time"
)

// The process writes one encrypted challenge through its normal publishing
// path. Only a verified echo of the current challenge refreshes readiness.
type relayReadiness struct {
	expected atomic.Pointer[string]
	lastEcho atomic.Int64
}

func (s *ServiceChannel) MonitorReadiness(ctx context.Context) {
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for {
		now := time.Now()
		message := serviceFrames([]byte(randomToken()), "request", "", now.Unix()+40)
		s.readiness.expected.Store(&message.group)
		wake, queued := s.publish(ctx, message, s.secret.Public(), now.Add(5*time.Second))
		if queued {
			wake = nil
		}
		select {
		case <-ctx.Done():
			return
		case <-wake: // Probe as soon as the first route can accept a write.
		case <-ticker.C:
		}
	}
}

func (a *API) ready(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	ctx, cancel := context.WithTimeout(r.Context(), time.Second)
	defer cancel()
	if a.Service == nil || time.Since(time.Unix(a.Service.readiness.lastEcho.Load(), 0)) > 45*time.Second || a.Store == nil || a.Store.Pool.Ping(ctx) != nil {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return
	}
	_, _ = w.Write([]byte("ok\n"))
}
