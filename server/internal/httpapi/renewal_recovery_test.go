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

// Simulate one escrow output disappearing between Ark's queue deletion and
// the next coordinator observation. The initial preflight still sees both.
type changingRenewalQueue struct {
	*mockDisputeRefresher
	afterCancel func()
}

func (q *changingRenewalQueue) CancelQueuedRenewal(ctx context.Context, proof, message string) error {
	if err := q.mockDisputeRefresher.CancelQueuedRenewal(ctx, proof, message); err != nil {
		return err
	}
	q.afterCancel()
	return nil
}

func TestRenewalRechecksBothLocksAfterClaimAndQueueCancellation(t *testing.T) {
	f := fundedCancellation(t, "buyer", "payment_sent")
	ctx := t.Context()
	d, err := market.ReadDetails(f.trade)
	if err != nil {
		t.Fatal(err)
	}
	for i := range f.reader.coins {
		f.reader.coins[i].ExpiresAt = time.Now().Add(time.Hour)
	}
	api := f.buyer.api
	batch := &mockDisputeRefresher{reader: f.reader, locks: d.Locks, registrationLost: true}
	queue := &changingRenewalQueue{mockDisputeRefresher: batch}
	api.Offchain = queue
	if _, _, err := api.reviewEscrowFunding(ctx, f.trade, d); err != nil {
		t.Fatal(err)
	}
	api.WaitDisputeRenewals()
	if batch.calls != 1 || batch.queuedProof == "" {
		t.Fatal("expected one interrupted registration")
	}
	for i, action := range []string{"restart", "retire after a fee change"} {
		prior := expireRenewalSession(t, f.db, f.trade, d, batch)
		batch.queuedProof = prior.Signed.Proof
		if i == 1 {
			batch.minimumFee = 7
		}
		var ownerAtDeletion string
		queue.afterCancel = func() {
			saved, err := f.db.DisputeRefreshAttempt(ctx, f.trade, d)
			if err == nil && saved != nil {
				ownerAtDeletion = saved.Owner
			}
			f.reader.mu.Lock()
			f.reader.coins[i].Spent = true
			f.reader.mu.Unlock()
		}
		// The restart returns observation status, while retirement surfaces
		// the failed lock check. Neither may release or reuse the inputs.
		_, status, err := api.reviewEscrowFunding(ctx, f.trade, d)
		api.WaitDisputeRenewals()
		if i == 0 && (err != nil || status == "") || i == 1 && err == nil {
			t.Fatalf("%s: unexpected review outcome %q %v", action, status, err)
		}
		saved, err := f.db.DisputeRefreshAttempt(ctx, f.trade, d)
		if err != nil || saved == nil || saved.Stopped || saved.Owner == prior.Owner || saved.Owner != ownerAtDeletion ||
			saved.IntentID != "" || batch.calls != 1 || batch.queueCancels != i+1 {
			t.Fatalf("%s: did not retain the exact claim after losing escrow output %d: %v", action, i, err)
		}
		if _, err := f.db.SaveDisputeRefreshRegistration(ctx, f.trade, d, prior, "late"); err == nil {
			t.Fatalf("%s: the previous owner attached a late receipt", action)
		}
		f.reader.coins[i].Spent = false
	}
}
