package httpapi

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	arkv1 "github.com/arkade-os/arkd/api-spec/protobuf/gen/ark/v1"
	"google.golang.org/grpc"
)

type testScriptStream struct {
	arkv1.IndexerServiceClient
	grpc.ClientStream
	events   chan *arkv1.GetSubscriptionResponse
	ctx      context.Context
	watched  []string
	closed   bool
	onUpdate func()
}

func (s *testScriptStream) SubscribeForScripts(_ context.Context, req *arkv1.SubscribeForScriptsRequest, _ ...grpc.CallOption) (*arkv1.SubscribeForScriptsResponse, error) {
	if req.SubscriptionId != "" && req.SubscriptionId != "one" {
		return nil, errors.New("wrong subscription")
	}
	s.watched = append(s.watched, req.Scripts...)
	if req.SubscriptionId != "" {
		s.onUpdate()
	}
	return &arkv1.SubscribeForScriptsResponse{SubscriptionId: "one"}, nil
}

func (s *testScriptStream) GetSubscription(ctx context.Context, _ *arkv1.GetSubscriptionRequest, _ ...grpc.CallOption) (arkv1.IndexerService_GetSubscriptionClient, error) {
	s.ctx = ctx
	return s, nil
}

func (s *testScriptStream) Recv() (*arkv1.GetSubscriptionResponse, error) {
	select {
	case msg := <-s.events:
		if msg == nil {
			return nil, errors.New("interrupted")
		}
		return msg, nil
	case <-s.ctx.Done():
		return nil, s.ctx.Err()
	}
}

func (s *testScriptStream) UnsubscribeForScripts(ctx context.Context, req *arkv1.UnsubscribeForScriptsRequest, _ ...grpc.CallOption) (*arkv1.UnsubscribeForScriptsResponse, error) {
	_, bounded := ctx.Deadline()
	s.closed = bounded && ctx.Err() == nil && s.ctx.Err() != nil && req.SubscriptionId == "one" && len(req.Scripts) == 0
	return &arkv1.UnsubscribeForScriptsResponse{}, nil
}

func scriptMessage(txid, script string) *arkv1.GetSubscriptionResponse {
	return &arkv1.GetSubscriptionResponse{Data: &arkv1.GetSubscriptionResponse_Event{Event: &arkv1.IndexerSubscriptionEvent{Txid: txid, Scripts: []string{script}}}}
}

func TestObservationStreamRequiresOperationAndScriptAndClosesWhenIdle(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	first := scriptWatch{operation: "a", script: "deposit"}
	second := scriptWatch{operation: "b", script: "escrow"}
	third := scriptWatch{operation: "c", script: "pair"}
	watches := make(chan scriptWatch, 3)
	watches <- first
	watches <- second
	watches <- third
	stream := &testScriptStream{events: make(chan *arkv1.GetSubscriptionResponse, 7)}
	stream.onUpdate = func() {
		if len(stream.watched) != 3 {
			t.Fatal("expected one update for the queued scripts")
		}
		stream.events <- &arkv1.GetSubscriptionResponse{} // heartbeat
		for _, event := range [][2]string{{"other", "escrow"}, {"a", "escrow"}, {"b", "escrow"}, {"b", "escrow"}, {"a", "deposit"}, {"c", "pair"}} {
			stream.events <- scriptMessage(event[0], event[1])
		}
	}
	var hints []scriptWatch
	ok := observeScripts(ctx, stream, first, watches, func(_ context.Context, w scriptWatch) {
		hints = append(hints, w)
	})
	if !ok || ctx.Err() != nil || !stream.closed || !slices.Equal(stream.watched, []string{"deposit", "escrow", "pair"}) || !slices.Equal(hints, []scriptWatch{second, first, third}) {
		t.Fatal("expected one wake per matching transaction, no duplicate topics and immediate shutdown", hints)
	}
}

func TestObservationStreamFailureDoesNotWakeOrBlock(t *testing.T) {
	api := &API{Service: &ServiceChannel{watches: make(chan scriptWatch, 1)}}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	w := scriptWatch{operation: "a", script: "lock"}
	api.watchScript(w)
	api.watchScript(w)
	stream := &testScriptStream{events: make(chan *arkv1.GetSubscriptionResponse, 1)}
	stream.events <- nil
	if observeScripts(ctx, stream, w, api.Service.watches, func(context.Context, scriptWatch) { t.Fatal("false hint") }) || !stream.closed {
		t.Fatal("failed subscription was not released")
	}
}

func TestObservationStreamCancelsWhenDeliveryIsFull(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		stream := &testScriptStream{ctx: ctx, events: make(chan *arkv1.GetSubscriptionResponse, 2)}
		for range 2 {
			stream.events <- scriptMessage("a", "b")
		}
		events := scriptEvents(ctx, stream)
		synctest.Wait()
		cancel()
		synctest.Wait()
		if len(stream.events) != 0 || len(events) != 1 {
			t.Fatal("expected the second delivery to block")
		}
		<-events
		if _, ok := <-events; ok {
			t.Fatal("receiver still active after cancellation")
		}
	})
}

func requireScriptWatch(t *testing.T, api *API, operation, script string) scriptWatch {
	t.Helper()
	select {
	case watch := <-api.Service.watches:
		if watch.operation != operation || watch.script != script || watch.pairing != nil || len(api.Service.watches) != 0 {
			t.Fatal("expected just the pending operation's escrow script")
		}
		return watch
	case <-time.After(2 * time.Second):
		t.Fatal("missing escrow watch")
		return scriptWatch{}
	}
}
