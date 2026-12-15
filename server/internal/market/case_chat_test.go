package market

import (
	"strings"
	"testing"

	"fiatjaf.com/nostr"
	"fiatjaf.com/nostr/nip44"
)

func TestCaseChatReplyIntegrityAndLimits(t *testing.T) {
	ctx := t.Context()
	priv := nostr.Generate()
	arbiter, err := AuthorityFromKey(priv[:])
	if err != nil {
		t.Fatal(err)
	}
	participant := nostr.Generate()
	key, err := arbiter.CaseChatKey(ctx, participant.Public().Hex())
	if err != nil {
		t.Fatal(err)
	}
	recipient, err := nip44.GenerateConversationKey(priv.Public(), participant)
	if err != nil || recipient != key {
		t.Fatal("reply key does not belong to participant")
	}
	thread := CaseThread{Trade: "521493e3-34dd-418f-8db4-3bd7f209fd81", Dispute: "b69fe449-4d16-4067-a9e5-e75b89bf5990",
		Participant: strings.Repeat("e", 64), Arbiter: arbiter.PublicKey}
	const id = "d10f76f7-c38c-4d69-a5f3-ea3a237dbe98"
	for _, text := range []string{"", "\n\ufeff", "a\x00b", "a\x7fb", strings.Repeat("頭", 667)} {
		if _, err := arbiter.SealCaseReply(ctx, thread, key, id, text); err == nil {
			t.Error("invalid text accepted")
		}
	}
	for _, text := range []string{strings.Repeat("<", 2000), strings.Repeat("ë", 1000), strings.Repeat("\\", 2000)} {
		msg, err := arbiter.SealCaseReply(ctx, thread, key, id, text)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := thread.OpenMessage(recipient, msg); err != nil || got != text {
			t.Fatal("private reply changed", err)
		}
		changed := thread
		changed.Dispute = thread.Trade
		if _, err = changed.OpenMessage(recipient, msg); err == nil {
			t.Fatal("message crossed disputes")
		}
		msg.Author = "trader"
		if _, err = thread.OpenMessage(recipient, msg); err == nil {
			t.Fatal("message author changed")
		}
	}
}
