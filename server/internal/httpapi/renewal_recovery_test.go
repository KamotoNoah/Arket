package httpapi

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"arket/server/internal/market"
)

type delayedQueue struct {
	deletes                   int
	lostReply                 bool
	clearAfter, conflictAfter int
	lookupDelay               time.Duration
}

func (q *delayedQueue) QueuedRenewal(context.Context, string, string, string, string) (bool, error) {
	time.Sleep(q.lookupDelay)
	if q.conflictAfter > 0 && q.deletes >= q.conflictAfter {
		return false, errors.New("different request")
	}
	return q.deletes < q.clearAfter, nil
}

func (q *delayedQueue) CancelQueuedRenewal(context.Context, string, string) error {
	q.deletes++
	if q.lostReply {
		return errors.New("response lost")
	}
	return nil
}

func TestRenewalQueueRechecksEachDeletion(t *testing.T) {
	for _, tc := range []struct {
		name     string
		queue    delayedQueue
		lifetime time.Duration
		deletes  int
		elapsed  time.Duration
		success  bool
	}{
		{"empty", delayedQueue{}, time.Minute, 0, 0, true},
		{"acknowledged", delayedQueue{clearAfter: 1}, time.Minute, 1, 0, true},
		{"still queued", delayedQueue{clearAfter: 3}, time.Minute, 3, 10 * time.Second, true},
		{"lost response", delayedQueue{clearAfter: 1, lostReply: true}, time.Minute, 1, 5 * time.Second, true},
		{"conflicting replacement", delayedQueue{clearAfter: 2, conflictAfter: 1, lostReply: true}, time.Minute, 1, 5 * time.Second, false},
		{"expires during lookup", delayedQueue{clearAfter: 1, lookupDelay: 5 * time.Second}, 5 * time.Second, 0, 5 * time.Second, false},
		{"expires during backoff", delayedQueue{clearAfter: 4}, 5 * time.Second, 1, 5 * time.Second, false},
		{"persistent", delayedQueue{clearAfter: 7}, time.Minute, 6, 30 * time.Second, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				r := renewalRecovery{client: &tc.queue, proofs: market.QueueProofs{ExpiresAt: start.Add(tc.lifetime).Unix()}}
				if err := r.clear(t.Context()); (err == nil) != tc.success || tc.queue.deletes != tc.deletes || time.Since(start) != tc.elapsed {
					t.Fatalf("deletes=%d elapsed=%v err=%v", tc.queue.deletes, time.Since(start), err)
				}
			})
		})
	}
}
