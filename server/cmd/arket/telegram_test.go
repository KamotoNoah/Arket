package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTelegramConfigurationIsOptIn(t *testing.T) {
	t.Setenv("ARKET_TELEGRAM_TOKEN_FILE", "")
	t.Setenv("ARKET_TELEGRAM_BOT_USERNAME", "")
	bot, err := configuredTelegram(t.Context(), nil, "")
	if err != nil || bot != nil {
		t.Fatal("bot started without configuration")
	}
	t.Setenv("ARKET_TELEGRAM_BOT_USERNAME", "ArketFixtureBot")
	if _, err = configuredTelegram(t.Context(), nil, ""); err == nil {
		t.Fatal("missing token accepted")
	}
	file := filepath.Join(t.TempDir(), "bot")
	t.Setenv("ARKET_TELEGRAM_TOKEN_FILE", file)
	const secret = "invalid-private-token"
	if err = os.WriteFile(file, []byte(secret), 0600); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []os.FileMode{0644, 0600} {
		if err = os.Chmod(file, mode); err != nil {
			t.Fatal(err)
		}
		if _, err = configuredTelegram(t.Context(), nil, ""); err == nil || strings.Contains(err.Error(), secret) {
			t.Fatal("bad secret accepted or exposed")
		}
	}
}
