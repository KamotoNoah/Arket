package ark

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"time"

	"arket/server/internal/deployment"
	arkv1 "github.com/arkade-os/arkd/api-spec/protobuf/gen/ark/v1"
	"google.golang.org/protobuf/encoding/protojson"
)

var ErrQueueUnavailable = errors.New("Ark renewal queue unavailable")

// The pinned client exposes DeleteIntent but not lookup by proof. Keep the
// proof out of URLs and never forward it to another host via a redirect.
func (t *Transport) QueuedRenewal(ctx context.Context, lookupProof, lookupMessage, proof, message string) (bool, error) {
	if err := t.Ready(ctx); err != nil {
		return false, err
	}
	return LookupQueuedRenewal(ctx, deployment.ArkURL, lookupProof, lookupMessage, proof, message)
}

func (t *Transport) CancelQueuedRenewal(ctx context.Context, proof, message string) error {
	if err := t.Ready(ctx); err != nil {
		return err
	}
	return t.client.DeleteIntent(ctx, proof, message)
}

// LookupQueuedRenewal queries the configured Ark server for a single exact
// registration. A successful empty reply says nothing about in-flight batches.
func LookupQueuedRenewal(ctx context.Context, endpoint, lookupProof, lookupMessage, proof, message string) (bool, error) {
	data, err := protojson.Marshal(&arkv1.GetIntentRequest{Filter: &arkv1.GetIntentRequest_Intent{
		Intent: &arkv1.Intent{Proof: lookupProof, Message: lookupMessage},
	}})
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint+"/v1/intent", bytes.NewReader(data))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return false, ErrQueueUnavailable
	}
	defer resp.Body.Close()
	const maxSize = 256 << 10
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxSize+1))
	// An empty protobuf result may encode as {}. Nothing about such a
	// response tells us whether a registration entered an active batch.
	if err != nil || resp.StatusCode != http.StatusOK || len(body) > maxSize || len(bytes.TrimSpace(body)) == 0 || bytes.TrimSpace(body)[0] != '{' {
		return false, ErrQueueUnavailable
	}
	// Use Ark's schema. Duplicate fields must never hide a conflicting intent.
	var result arkv1.GetIntentResponse
	if protojson.Unmarshal(body, &result) != nil || result.Intent != nil {
		return false, errors.New("invalid Ark renewal queue response")
	}
	if len(result.Intents) == 0 {
		return false, nil
	}
	// Ark deletes ALL intents overlapping any proof input. A different
	// request, a partial overlap or multiple matches must remain untouched.
	if len(result.Intents) != 1 || result.Intents[0].GetProof() != proof || result.Intents[0].GetMessage() != message {
		return false, errors.New("Ark renewal queue has a conflicting registration")
	}
	return true, nil
}
