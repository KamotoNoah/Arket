package httpapi

import (
	"fmt"
	"strconv"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"arket/server/internal/wire"
	"fiatjaf.com/nostr"
)

// Read-only snapshot of retained identities and their charged bytes.
func (a *serviceAttempts) retention() (int, int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.results), a.bytes
}

func requireServiceWork(t *testing.T, attempts *serviceAttempts, request wire.ServiceRequestHeader, author nostr.PubKey) serviceWork {
	t.Helper()
	work, err := attempts.admit(request, author, serviceDigest(request.Id))
	if err != nil || work == nil {
		t.Fatalf("expected admission for %q: %v", request.Id, err)
	}
	return work
}

func finishServiceWork(work serviceWork, payload string) *serviceMessage {
	var reply *serviceMessage
	work(func() wire.ServiceResponse {
		return wire.ServiceResponse{Status: 200, Payload: payload}
	}, func(message *serviceMessage) { reply = message })
	return reply
}

func occupyServiceLane(t *testing.T, attempts *serviceAttempts, op wire.ServiceRequestHeaderOperation) func() {
	t.Helper()
	author := nostr.Generate().Public()
	var jobs [serviceLaneSize]serviceWork
	for i := range jobs {
		request := wire.ServiceRequestHeader{Id: fmt.Sprintf("held-%s-%d", op, i), Operation: op, Expires: time.Now().Unix() + 60}
		jobs[i] = requireServiceWork(t, attempts, request, author)
	}
	return func() {
		for _, work := range jobs {
			finishServiceWork(work, "finished")
		}
	}
}

func TestServiceRequestCoalescingBindsExactAuthenticatedContent(t *testing.T) {
	var attempts serviceAttempts
	author := nostr.Generate().Public()
	request := wire.ServiceRequestHeader{Id: "login", Operation: "authenticate", Expires: time.Now().Unix() + 60}
	fingerprint := serviceDigest(`{"session":"bound","operation":"authenticate"}`)
	const workers = 12
	owners := make(chan serviceWork, workers)
	var group sync.WaitGroup
	for range workers {
		group.Go(func() {
			work, err := attempts.admit(request, author, fingerprint)
			if err != nil {
				t.Error(err)
			}
			if work != nil {
				owners <- work
			}
		})
	}
	group.Wait()
	if len(owners) != 1 {
		t.Fatal("expected one execution owner", len(owners))
	}

	owner := <-owners
	var first *serviceMessage
	owner(func() wire.ServiceResponse {
		return wire.ServiceResponse{Status: 200, Payload: "same login"}
	}, func(message *serviceMessage) {
		first = message
		if work, err := attempts.admit(request, author, fingerprint); work != nil || err != nil {
			t.Error("duplicate during publication handoff did not share the reply", err)
		}
	})
	if _, err := attempts.admit(request, author, serviceDigest(`{"session":"changed","operation":"authenticate"}`)); err != serviceRequestConflict {
		t.Fatal("changed request reused a response", err)
	}
	replay, err := attempts.admit(request, author, fingerprint)
	if err != nil || replay == nil || finishServiceWork(replay, "changed") != first {
		t.Fatal("exact retry lost its original reply", err)
	}
	other, err := attempts.admit(request, nostr.Generate().Public(), fingerprint)
	if err != nil || other == nil || finishServiceWork(other, "other login") == first {
		t.Fatal("authors share a request identity", err)
	}
}

func TestServiceBusyLanePreservesReplayAndAllowsNewRetry(t *testing.T) {
	var attempts serviceAttempts
	author := nostr.Generate().Public()
	expires := time.Now().Unix() + 60
	effect := wire.ServiceRequestHeader{Id: "effect", Operation: "execute", Expires: expires}
	read := wire.ServiceRequestHeader{Id: "new", Operation: "configuration", Expires: expires}
	original := finishServiceWork(requireServiceWork(t, &attempts, effect, author), "result")

	release := occupyServiceLane(t, &attempts, "configuration")
	for _, request := range []wire.ServiceRequestHeader{read, effect} {
		if work, err := attempts.admit(request, author, serviceDigest(request.Id)); work != nil || err != serviceCapacityOccupied {
			t.Fatalf("expected busy read lane for %s: %v", request.Id, err)
		}
	}
	// Four reads still leave enough storage for one new effect. A leaked
	// reservation on the refused read would exhaust that budget.
	another := effect
	another.Id = "independent"
	finishServiceWork(requireServiceWork(t, &attempts, another, author), "ok")
	release()
	replay := requireServiceWork(t, &attempts, effect, author)
	replay(func() wire.ServiceResponse {
		t.Fatal("busy replay forgot its retained reply and ran the effect again")
		return wire.ServiceResponse{}
	}, func(message *serviceMessage) {
		if message != original {
			t.Fatal("replay changed the encoded reply")
		}
	})
	if finishServiceWork(requireServiceWork(t, &attempts, read, author), "new") == nil {
		t.Fatal("new read was not retryable")
	}
}

func TestServiceResponseRetentionBoundsAndExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var attempts serviceAttempts
		author := nostr.Generate().Public()
		request := wire.ServiceRequestHeader{Id: "one", Operation: "receipt", Expires: time.Now().Unix() + 60}
		release := occupyServiceLane(t, &attempts, "execute")
		effect := wire.ServiceRequestHeader{Id: "extra", Operation: "command", Expires: request.Expires}
		if work, err := attempts.admit(effect, author, serviceDigest(effect.Id)); work != nil || err != serviceCapacityOccupied {
			t.Fatal("a fifth effect occupied the read lane", err)
		}
		first := requireServiceWork(t, &attempts, request, author)
		overflow := request
		overflow.Id = "overflow"
		if work, err := attempts.admit(overflow, author, serviceDigest(overflow.Id)); work != nil || err != serviceCapacityOccupied {
			t.Fatal("unbounded in-flight response capacity", err)
		}
		// The first small result frees enough capacity for another full reply.
		original := finishServiceWork(first, "small")
		pending := requireServiceWork(t, &attempts, overflow, author)
		if finishServiceWork(requireServiceWork(t, &attempts, request, author), "changed") != original {
			t.Fatal("replay needed another reservation")
		}

		time.Sleep(60 * time.Second)
		if finishServiceWork(requireServiceWork(t, &attempts, request, author), "changed") != original {
			t.Fatal("reply expired during its last valid second")
		}
		time.Sleep(time.Second)
		request.Expires = time.Now().Unix() + 60
		if work, err := attempts.admit(request, author, "fresh"); work != nil || err != serviceCapacityOccupied {
			t.Fatal("sweep did not expire only the finished reply", err)
		}
		overflow.Expires = request.Expires
		if work, err := attempts.admit(overflow, author, "changed"); work != nil || err != serviceRequestConflict {
			t.Fatal("expired running attempt lost its owner", err)
		}
		finishServiceWork(pending, "late")
		release()
		time.Sleep(time.Second)
		work, err := attempts.admit(request, author, "fresh")
		if err != nil || work == nil {
			t.Fatal("expired result capacity not reclaimed", err)
		}
		fresh := finishServiceWork(work, "new reply")
		if count, retained := attempts.retention(); fresh == original || count != 1 || retained != len(fresh.text) {
			t.Fatal("sweep retained expired replies or charged the wrong bytes", count, retained)
		}
	})
}

func TestServiceRetainedIdentityLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var attempts serviceAttempts
		author := nostr.Generate().Public()
		request := wire.ServiceRequestHeader{Operation: "configuration", Expires: time.Now().Unix() + 60}
		for i := range serviceResultCount {
			request.Id = strconv.Itoa(i)
			finishServiceWork(requireServiceWork(t, &attempts, request, author), "ok")
		}
		request.Id = "overflow"
		if work, err := attempts.admit(request, author, serviceDigest(request.Id)); work != nil || err != serviceCapacityOccupied {
			t.Fatal("unbounded retained identities", err)
		}
		time.Sleep(61 * time.Second)
		request.Expires = time.Now().Unix() + 60
		finishServiceWork(requireServiceWork(t, &attempts, request, author), "ok")
	})
}

func TestServiceKeepsActiveRecipientsFreshAtCapacity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var attempts serviceAttempts
		author := nostr.Generate().Public()
		record := func(key nostr.PubKey) {
			request := wire.ServiceRequestHeader{Id: "active", Operation: "receipt", Expires: time.Now().Unix() + 60}
			finishServiceWork(requireServiceWork(t, &attempts, request, key), "ok")
		}
		record(author)
		for i := range 1023 {
			record(nostr.PubKey{byte(i), byte(i >> 8)})
		}
		time.Sleep(11 * time.Minute)
		record(author)
		unknown := nostr.Generate().Public()
		record(unknown)
		old := time.Now().Add(time.Hour)
		page := []notificationRecipient{{key: unknown.Hex(), expires: old}, {key: author.Hex(), expires: old}}
		if got := attempts.activeRecipients(page, false); len(got) != 2 || got[0].key != unknown.Hex() {
			t.Fatal("private notifications must reach an author outside the activity history")
		}
		if got := attempts.activeRecipients(page, true); len(got) != 1 || got[0].key != author.Hex() {
			t.Fatal("full activity history must refresh only the existing author")
		}
	})
}
