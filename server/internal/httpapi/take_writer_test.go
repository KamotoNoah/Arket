package httpapi

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"testing"

	"arket/server/internal/market"
	"arket/server/internal/wire"
)

func TestTakePreparationGrantsOnlyTheSigningPersona(t *testing.T) {
	api, maker, taker, observer, listed, reader := fundedBuyerListing(t, nil)
	signed := signFixtureTrade(taker, listed, "match", taker.fundFixtureTake(t, listed, reader, "12346", nil))
	device := newWriter(t, taker.key)
	device.scope = scopedCommand(wire.WriterCommand{Key: device.key}, listed.Id).Scope
	device.scope.Generation = signed.Recovery.Generation
	claim := device.sign("claim", "0", "", "", "")
	request := wire.TakeRequest{Phase: "prepare", Signed: signed, Claim: &claim}
	observer.call(t, "take", request, 403, nil)

	var challenge wire.Challenge
	proof := func(persona *browser) *wire.SessionProof {
		message := market.SessionActorBytes(challenge.Nonce, observer.actor, persona.actor)
		return &wire.SessionProof{Nonce: challenge.Nonce, PublicKey: persona.actor, Signature: hex.EncodeToString(ed25519.Sign(persona.key, message))}
	}
	observer.call(t, "challenge", nil, 200, &challenge)
	request.Grant = proof(taker)
	if _, err := api.Store.Pool.Exec(t.Context(), "UPDATE arket_v1.challenges SET expires_at=now() WHERE nonce=$1", challenge.Nonce); err != nil {
		t.Fatal(err)
	}
	observer.call(t, "take", request, 401, nil)

	// None of these rejected requests may consume the nonce or grant access.
	observer.call(t, "challenge", nil, 200, &challenge)
	request.Grant = proof(maker)
	observer.call(t, "take", request, 400, nil)
	request.Grant = proof(taker)
	maker.call(t, "take", request, 403, nil)
	for _, phase := range []wire.TakeRequestPhase{"return", "status"} {
		observer.call(t, "take", wire.TakeRequest{Phase: phase, Signed: signed, Grant: request.Grant}, 400, nil)
	}
	wrong := request
	wrong.Signed.Command.Action = "publish"
	observer.call(t, "take", wrong, 400, nil)
	wrong = request
	wrong.Signed.Signature = claim.DeviceSignature
	observer.call(t, "take", wrong, 403, nil)
	invalid := claim
	invalid.DeviceSignature = signed.Signature
	wrong = request
	wrong.Claim = &invalid
	observer.call(t, "take", wrong, 403, nil)
	status := takeStatusRequest(signed)
	observer.call(t, "take", status, 403, nil)

	var prepared wire.TakePreparation
	observer.call(t, "take", request, 200, &prepared)
	if prepared.Signature == "" || prepared.Writer == nil || prepared.Writer.Device != device.public {
		t.Fatal("the combined grant and claim lost the admission receipt or writer")
	}
	observer.call(t, "take", request, 401, nil)
	observer.call(t, "take", status, 200, nil)
	maker.call(t, "take", status, 403, nil)
}

func TestTakePreparationClaimsOnlyTheAdmittedWriter(t *testing.T) {
	_, _, taker, other, listed, reader := fundedBuyerListing(t, nil)
	signed := signFixtureTrade(taker, listed, "match", taker.fundFixtureTake(t, listed, reader, "12346", nil))
	device := newWriter(t, taker.key)
	device.scope = scopedCommand(wire.WriterCommand{Key: device.key}, listed.Id).Scope
	device.scope.Generation = signed.Recovery.Generation
	claim := device.sign("claim", "0", "", "", "")
	request := wire.TakeRequest{Phase: "prepare", Signed: signed, Claim: &claim}

	wrong := newWriter(t, other.key)
	wrong.scope = device.scope
	unscoped := newWriter(t, taker.key)
	previous := device.otherDevice(t)
	previous.scope = scopedCommand(wire.WriterCommand{Key: device.key}, listed.Id).Scope
	for _, invalid := range []wire.SignedWriterCommand{
		unscoped.sign("claim", "0", "", "", ""),
		previous.sign("claim", "0", "", "", ""),
		wrong.sign("claim", "0", "", "", ""),
		device.sign("claim", "1", "", "", ""),
		device.sign("release", "0", "", "", ""),
		device.sign("status", "0", "", "", ""),
	} {
		taker.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signed, Claim: &invalid}, 400, nil)
	}
	for _, corrupt := range []func(*wire.SignedWriterCommand){
		func(w *wire.SignedWriterCommand) { w.ActorSignature = nil },
		func(w *wire.SignedWriterCommand) { w.CoordinationSignature = "" },
		func(w *wire.SignedWriterCommand) { w.DeviceSignature = "" },
	} {
		invalid := claim
		corrupt(&invalid)
		taker.call(t, "take", wire.TakeRequest{Phase: "prepare", Signed: signed, Claim: &invalid}, 403, nil)
	}
	read := takeStatusRequest(signed)
	read.Claim = &claim
	taker.call(t, "take", read, 400, nil)
	taker.call(t, "take", wire.TakeRequest{Phase: "return", Signed: signed, Claim: &claim}, 400, nil)
	var status wire.TakeStatus
	taker.call(t, "take", takeStatusRequest(signed), 200, &status)
	if status.State != "unknown" {
		t.Fatal("invalid writer claim admitted the take")
	}

	reads := reader.reads
	var prepared wire.TakePreparation
	first := taker.call(t, "take", request, 200, &prepared)
	if prepared.Signature == "" || prepared.WriterError != nil || prepared.Writer == nil ||
		prepared.Writer.Fence != "1" || prepared.Writer.Device != device.public || prepared.Writer.ActiveOperation != "" {
		t.Fatal("preparation requires the recovery receipt and an idle lease for the signing device")
	}
	if again := taker.call(t, "take", request, 200, nil); !bytes.Equal(again, first) || reader.reads != reads {
		t.Fatal("exact retry changed the receipt, renewed the lease or contacted Ark")
	}
	second := device.otherDevice(t).sign("claim", "0", "", "", "")
	request.Claim = &second
	var competing wire.TakePreparation
	taker.call(t, "take", request, 200, &competing)
	if competing.Signature != prepared.Signature || competing.Writer != nil ||
		competing.WriterError == nil || competing.WriterError.Code != "writer_stale" {
		t.Fatal("a stale writer must preserve the admission receipt without acquiring authority")
	}
	var current wire.WriterState
	taker.call(t, "writer", device.sign("status", "0", "", "", ""), 200, &current)
	if current != *prepared.Writer {
		t.Fatal("a competing device changed the initial writer lease")
	}
	coins := reader.coins
	reader.coins = coins[:1]
	taker.api.Service.watches = make(chan scriptWatch, 1)
	if worked, err := taker.api.checkPendingObservation(t.Context()); err != nil || !worked {
		t.Fatal("initial take check did not run", err)
	}
	reader.coins = coins
	coin := coins[len(coins)-1]
	taker.api.observationHint(t.Context(), requireScriptWatch(t, taker.api, coin.Txid, coin.Script))
	if worked, err := taker.api.checkPendingObservation(t.Context()); err != nil || !worked {
		t.Fatal("pending funding observation did not run", err)
	}
	taker.call(t, "take", takeStatusRequest(signed), 200, &status)
	if status.State != "matched" || status.Receipt == nil || status.Receipt.CommandId != signed.Command.CommandId {
		t.Fatal("offline funding observation lost its signed match receipt")
	}
}
