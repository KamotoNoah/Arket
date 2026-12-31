package httpapi

import (
	"context"
	"log/slog"
	"slices"
	"time"

	arkv1 "github.com/arkade-os/arkd/api-spec/protobuf/gen/ark/v1"
)

// Only escrow scripts already admitted by the coordinator. A notification
// can advance an existing read, never stand in for one or authorize a spend.
type scriptWatch struct {
	operation, script string
	pairing           *pairingCheck
}

func (a *API) watchScript(w scriptWatch) {
	if a.Service == nil || w.script == "" {
		return
	}
	select {
	case a.Service.watches <- w:
	default: // The durable schedule covers a full queue or a polling-only indexer.
	}
}

// One short-lived stream for overlapping operations. Close as soon as the
// final hint arrives. Bound both the number of topics and their lifetime,
// even if a reply or an event is lost. There is no event replay.
func (a *API) runObservationStream(ctx context.Context, watches <-chan scriptWatch) {
	var retry time.Time
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case first := <-watches:
			if time.Now().Before(retry) {
				continue
			}
			if !observeScripts(ctx, a.Ark.Notifications, first, watches, a.observationHint) && ctx.Err() == nil {
				// An operator can serve ordinary queries without supporting streams.
				slog.Warn("Ark observation stream unavailable, continuing scheduled checks")
				retry = time.Now().Add(time.Minute)
			}
		}
	}
}

func observeScripts(ctx context.Context, source arkv1.IndexerServiceClient, first scriptWatch, watches <-chan scriptWatch, hint func(context.Context, scriptWatch)) bool {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	subscribe := func(id string, scripts []string) (string, error) {
		call, done := context.WithTimeout(ctx, 3*time.Second)
		defer done()
		sub, err := source.SubscribeForScripts(call, &arkv1.SubscribeForScriptsRequest{SubscriptionId: id, Scripts: scripts})
		return sub.GetSubscriptionId(), err
	}
	id, err := subscribe("", []string{first.script})
	if err != nil || id == "" {
		return false
	}
	// Closing the stream alone leaves its server-side listener available
	// for reconnection. Explicitly release all topics, even on shutdown.
	defer func() {
		cancel()
		cleanup, done := context.WithTimeout(context.WithoutCancel(ctx), time.Second)
		defer done()
		_, _ = source.UnsubscribeForScripts(cleanup, &arkv1.UnsubscribeForScriptsRequest{SubscriptionId: id})
	}()
	stream, err := source.GetSubscription(ctx, &arkv1.GetSubscriptionRequest{SubscriptionId: id})
	if err != nil {
		return false
	}
	events := scriptEvents(ctx, stream)
	pending := map[string]scriptWatch{first.operation: first}
	topics := map[string]bool{first.script: true}
	for len(pending) != 0 {
		select {
		case <-ctx.Done():
			return true
		case watch := <-watches:
			// One consumer. Fold work queued during the previous RPC into
			// this update without waiting to fill a batch.
			var scripts []string
			add := func(w scriptWatch) {
				if _, found := pending[w.operation]; found || len(pending) >= cap(watches) {
					return
				}
				if !topics[w.script] {
					if len(topics) >= cap(watches) {
						return
					}
					topics[w.script] = true
					scripts = append(scripts, w.script)
				}
				pending[w.operation] = w
			}
			add(watch)
			for range len(watches) {
				add(<-watches)
			}
			if len(scripts) != 0 {
				if updated, err := subscribe(id, scripts); err != nil || updated != id {
					return ctx.Err() != nil
				}
			}
		case e, ok := <-events:
			if !ok {
				return ctx.Err() != nil
			}
			watch, ok := pending[e.Txid]
			if ok && slices.Contains(e.Scripts, watch.script) {
				delete(pending, watch.operation)
				hint(ctx, watch)
			}
		}
	}
	return true
}

// Stop on cancellation even when the consumer has already accepted its
// last hint and a second notification is filling the delivery channel.
func scriptEvents(ctx context.Context, stream arkv1.IndexerService_GetSubscriptionClient) <-chan *arkv1.IndexerSubscriptionEvent {
	events := make(chan *arkv1.IndexerSubscriptionEvent, 1)
	go func() {
		defer close(events)
		for ctx.Err() == nil {
			msg, err := stream.Recv()
			if err != nil {
				return
			}
			if event := msg.GetEvent(); event != nil {
				select {
				case events <- event:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return events
}

func (a *API) observationHint(ctx context.Context, watch scriptWatch) {
	if watch.pairing != nil {
		select {
		case a.Service.pairingChecks <- watch.pairing:
		default:
		}
		return
	}
	wake, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	a.wakePendingObservation(wake, watch.operation)
}

func (a *API) wakePendingObservation(ctx context.Context, operation string) {
	if pending, err := a.Store.WakePendingObservation(ctx, operation); err != nil {
		slog.Warn("could not advance pending trade observation", "error", err)
	} else if pending {
		select {
		case a.Service.observationWake <- struct{}{}:
		default:
		}
	}
}
