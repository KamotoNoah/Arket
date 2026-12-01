package keyfile

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

func TestConcurrentCreateKeepsOneCompletePrivateKey(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "operator.key")
	var work sync.WaitGroup
	results := make(chan []byte, 8)
	for i := range 8 {
		work.Go(func() {
			data := bytes.Repeat([]byte{byte(i + 1)}, 32768)
			if err := Create(path, data); err == nil {
				results <- data
			} else if !errors.Is(err, os.ErrExist) {
				t.Errorf("create: %v", err)
			}
		})
	}
	work.Wait()
	close(results)
	if len(results) != 1 {
		t.Fatalf("got %d successful creators, want one", len(results))
	}
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, <-results) {
		t.Fatal("key differs from its successful creator")
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("key is not private")
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatal("temporary key files were not removed")
	}
}

func TestCreatePreservesEvenAnInvalidExistingKey(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "operator.key")
	if err := os.WriteFile(path, []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Create(path, bytes.Repeat([]byte{1}, 32768)); !errors.Is(err, os.ErrExist) {
		t.Fatalf("existing identity was not refused: %v", err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "partial" {
		t.Fatal("existing evidence was overwritten")
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatal("failed publication left temporary key files")
	}
}
