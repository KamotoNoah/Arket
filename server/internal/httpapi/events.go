package httpapi

import (
	"context"
	"github.com/jackc/pgx/v5"
	"sync"
	"time"
)

type Hub struct {
	mu          sync.Mutex
	subscribers map[chan struct{}]struct{}
}

func (h *Hub) subscribe() (chan struct{}, func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.subscribers == nil {
		h.subscribers = map[chan struct{}]struct{}{}
	}
	ch := make(chan struct{}, 1)
	h.subscribers[ch] = struct{}{}
	return ch, func() { h.mu.Lock(); delete(h.subscribers, ch); h.mu.Unlock() }
}
func (h *Hub) wake() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subscribers {
		select {
		case ch <- struct{}{}:
		default:
		}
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
				_, err = conn.WaitForNotification(ctx)
				if err == nil {
					h.wake()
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
