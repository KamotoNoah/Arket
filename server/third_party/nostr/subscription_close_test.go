package nostr

import (
	"context"
	"sync"
	"testing"
)

func TestSubscriptionCloseDuringDispatch(t *testing.T) {
	for range 200 {
		ctx, cancel := context.WithCancelCause(context.Background())
		sub := &Subscription{Context: ctx, Events: make(chan Event)}
		sub.live.Store(true)
		sub.eosed.Store(true)
		var reads sync.WaitGroup
		reads.Add(1)
		go func() {
			defer reads.Done()
			for range sub.Events {
			}
		}()
		for range 32 {
			sub.dispatchEvent(Event{})
		}
		cancel(context.Canceled)
		sub.live.Store(false)
		sub.mu.Lock()
		close(sub.Events)
		sub.mu.Unlock()
		reads.Wait()
	}
}
