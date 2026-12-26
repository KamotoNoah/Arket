package httpapi

import (
	"errors"
	"sync"
	"sync/atomic"
	"time"

	"arket/server/internal/wire"
	"fiatjaf.com/nostr"
)

const (
	serviceLaneSize    = 4
	serviceResultBytes = 64 << 20
	serviceResultCount = 4096
)

var serviceRequestConflict = errors.New("conflicting service request")
var serviceCapacityOccupied = errors.New("service response capacity occupied")

type serviceRequestKey struct {
	author nostr.PubKey
	id     string
}

type serviceAttempt struct {
	fingerprint string
	expires     int64
	response    *serviceMessage
	running     bool
}

// An attempt lasts only as long as its authenticated envelope. The durable
// command receipt, if any, belongs to the application.
type serviceAttempts struct {
	mu             sync.Mutex
	results        map[serviceRequestKey]*serviceAttempt
	bytes          int // Maximum for each execution, actual encoded size for each reply.
	reads, effects int
	sweptAt        int64
	seen           map[string]time.Time
	duplicates     atomic.Int64
}

// Run once in a worker. Both fresh and retained replies stay busy until
// handed to the publisher. Relay writes have their own capacity and lifetime.
type serviceWork func(execute func() wire.ServiceResponse, publish func(*serviceMessage))

// The reader has authenticated the author and verified the group fingerprint
// over the exact encoded request. A nil job without error shares a running reply.
func (a *serviceAttempts) admit(request wire.ServiceRequestHeader, author nostr.PubKey, fingerprint string) (serviceWork, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.observeLocked(author, time.Now())

	key := serviceRequestKey{author, request.Id}
	entry := a.results[key]
	if entry != nil {
		a.duplicates.Add(1)
		if entry.fingerprint != fingerprint {
			return nil, serviceRequestConflict
		}
		if entry.running {
			return nil, nil
		}
	} else if len(a.results) >= serviceResultCount || a.bytes+serviceMessageChars > serviceResultBytes {
		return nil, serviceCapacityOccupied
	}

	// Replays use the control lane even for effects. Check before reserving
	// anything so a busy lane leaves both new and retained identities intact.
	lane := &a.reads
	if entry == nil {
		switch request.Operation {
		case "configuration", "rates", "challenge", "authenticate", "authorize", "snapshot", "listing", "trade", "receipt", "changes", "notices", "chat", "case_chat", "telegram", "web_push", "admin":
		default:
			lane = &a.effects
		}
	}
	if *lane >= serviceLaneSize {
		return nil, serviceCapacityOccupied
	}
	*lane++
	if entry == nil {
		entry = &serviceAttempt{fingerprint: fingerprint, expires: request.Expires}
		a.results[key] = entry
		a.bytes += serviceMessageChars
	}
	entry.running = true

	return func(execute func() wire.ServiceResponse, publish func(*serviceMessage)) {
		defer func() {
			a.mu.Lock()
			*lane--
			entry.running = false
			a.mu.Unlock()
		}()

		message := entry.response
		if message == nil {
			message = serviceReply(execute(), entry.expires)
			a.mu.Lock()
			a.bytes += len(message.text) - serviceMessageChars
			entry.response = message
			a.mu.Unlock()
		}
		publish(message)
	}, nil
}

// Refresh the author's activity even on a duplicate or refusal. Expiries
// have whole-second resolution, so one sweep per active second suffices.
func (a *serviceAttempts) observeLocked(author nostr.PubKey, now time.Time) {
	if a.results == nil {
		a.results = make(map[serviceRequestKey]*serviceAttempt)
		a.seen = make(map[string]time.Time)
	}
	if second := now.Unix(); second != a.sweptAt {
		a.sweptAt = second
		for key, entry := range a.results {
			if !entry.running && entry.expires < second {
				delete(a.results, key)
				a.bytes -= len(entry.response.text)
			}
		}
		if len(a.seen) >= 1024 {
			cutoff := now.Add(-15 * time.Minute)
			for key, last := range a.seen {
				if last.Before(cutoff) {
					delete(a.seen, key)
				}
			}
		}
	}
	if id := author.Hex(); len(a.seen) < 1024 || !a.seen[id].IsZero() {
		a.seen[id] = now
	}
}

func (a *serviceAttempts) activeRecipients(recipients []notificationRecipient, filterInactive bool) []notificationRecipient {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	recentSessionCutoff := now.Add(8*time.Hour - 5*time.Minute)
	filtered := recipients[:0]
	for _, r := range recipients {
		r.seen = a.seen[r.key]
		if filterInactive && len(a.seen) > 0 && (r.seen.IsZero() || now.Sub(r.seen) > 10*time.Minute) && r.expires.Before(recentSessionCutoff) {
			continue
		}
		filtered = append(filtered, r)
	}
	return filtered
}
