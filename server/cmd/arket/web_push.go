package main

import (
	"errors"
	"os"

	"arket/server/internal/webpush"
)

func configuredWebPush() (*webpush.Sender, error) {
	path, contact := os.Getenv("ARKET_WEB_PUSH_KEY_FILE"), os.Getenv("ARKET_WEB_PUSH_CONTACT")
	if path == "" && contact == "" {
		return nil, nil
	}
	if path == "" || contact == "" {
		return nil, errors.New("set both ARKET_WEB_PUSH_KEY_FILE and ARKET_WEB_PUSH_CONTACT")
	}
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 4096 || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("Web Push key must be a private readable file with mode 0600 or 0400")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, errors.New("cannot read Web Push key file")
	}
	defer clear(raw)
	return webpush.New(raw, contact)
}
