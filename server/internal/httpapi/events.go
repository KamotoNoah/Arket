package httpapi

import (
	"context"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"slices"
	"strings"
	"sync"
	"time"
)

type Hub struct {
	mu          sync.Mutex
	subscribers map[chan []string]struct{}
}

func (h *Hub) subscribe() (chan []string, func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.subscribers == nil {
		h.subscribers = map[chan []string]struct{}{}
	}
	ch := make(chan []string, 1)
	h.subscribers[ch] = struct{}{}
	return ch, func() { h.mu.Lock(); delete(h.subscribers, ch); h.mu.Unlock() }
}

// Empty audiences wake the entire market. Coalesce concurrent private changes
// without losing a participant while the previous hint is being delivered.
func (h *Hub) wake(actors ...string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subscribers {
		audience := slices.Clone(actors)
		select {
		case previous := <-ch:
			if len(previous) == 0 || len(audience) == 0 {
				audience = nil
			} else {
				audience = append(previous, audience...)
				slices.Sort(audience)
				audience = slices.Compact(audience)
				if len(audience) > 1024 {
					audience = nil
				}
			}
		default:
		}
		ch <- audience
	}
}

// One PostgreSQL connection for the process; notifications are wakeups, not data.
// Reconnect wakes every subscriber so committed events missed offline are replayed.
func (h *Hub) Listen(ctx context.Context, databaseURL string) {
	delay := 100 * time.Millisecond
	for ctx.Err() == nil {
		conn, err := pgx.Connect(ctx, databaseURL)
		if err == nil {
			_, err = conn.Exec(ctx, `LISTEN arket_v1_events`)
			if err == nil {
				h.wake()
				delay = 100 * time.Millisecond
			}
			for err == nil {
				var notification *pgconn.Notification
				notification, err = conn.WaitForNotification(ctx)
				if err == nil {
					h.wake(strings.Fields(notification.Payload)...)
				}
			}
			conn.Close(context.Background())
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
		delay = min(delay*2, 5*time.Second)
	}
}
