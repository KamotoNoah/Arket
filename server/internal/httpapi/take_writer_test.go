package httpapi

import (
	"bytes"
	"testing"

	"arket/server/internal/wire"
)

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
	if worked, err := taker.api.checkPendingObservation(t.Context()); err != nil || !worked {
		t.Fatal("pending funding observation did not run", err)
	}
	taker.call(t, "take", takeStatusRequest(signed), 200, &status)
	if status.State != "matched" || status.Receipt == nil || status.Receipt.CommandId != signed.Command.CommandId {
		t.Fatal("offline funding observation lost its signed match receipt")
	}
}
