package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"

	"arket/server/internal/store"
	"arket/server/internal/telegram"
)

// Credentials stay out of app configuration, process arguments and logs.
func configuredTelegram(ctx context.Context, db *store.Store, primaryOrigin string) (*telegram.Bot, error) {
	file, username := os.Getenv("ARKET_TELEGRAM_TOKEN_FILE"), os.Getenv("ARKET_TELEGRAM_BOT_USERNAME")
	if file == "" && username == "" {
		return nil, nil
	}
	if file == "" || username == "" {
		return nil, errors.New("set both ARKET_TELEGRAM_TOKEN_FILE and ARKET_TELEGRAM_BOT_USERNAME")
	}
	info, err := os.Stat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 256 || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("Telegram token must be a private readable file with mode 0600 or 0400")
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		return nil, errors.New("cannot read Telegram token file")
	}
	token := strings.TrimSpace(string(raw))
	clear(raw)
	bot, err := telegram.New(token, username, primaryOrigin)
	if err != nil {
		return nil, err
	}
	id, _, _ := strings.Cut(token, ":")
	if err = db.BindTelegramBot(ctx, id); err != nil {
		return nil, err
	}
	return bot, nil
}

func runTelegram(ctx context.Context, db *store.Store, bot *telegram.Bot) func() {
	var workers sync.WaitGroup
	if bot != nil {
		workers.Go(func() { db.MonitorTelegram(ctx) })
		workers.Go(func() { bot.Run(ctx, db) })
	}
	return workers.Wait
}
