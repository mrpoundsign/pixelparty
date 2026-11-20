package store

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func TestSQLiteStoreChunkChatBookmark(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	mode, err := st.JournalMode(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.EqualFold(mode, "wal") {
		t.Fatalf("expected WAL journal mode, got %q", mode)
	}

	// Extreme 64-bit chunk coordinates
	extCX := int64(-36028797018963960)
	extCY := int64(36028797018963960)
	pngBytes := []byte{0x89, 'P', 'N', 'G', 1, 2, 3, 4}

	if err := st.UpsertChunks(ctx, []ChunkRecord{
		{CX: extCX, CY: extCY, Version: 1, UpdatedAt: 100, PNG: pngBytes},
		{CX: extCX + 1, CY: extCY, Version: 2, UpdatedAt: 101, PNG: []byte{9, 9}},
	}); err != nil {
		t.Fatal(err)
	}

	got, ok, err := st.GetChunk(ctx, extCX, extCY)
	if err != nil || !ok {
		t.Fatalf("GetChunk got ok=%v err=%v", ok, err)
	}
	if got.Version != 1 || !bytes.Equal(got.PNG, pngBytes) {
		t.Fatalf("GetChunk mismatch: %+v", got)
	}

	// Update existing chunk
	if err := st.UpsertChunks(ctx, []ChunkRecord{
		{CX: extCX, CY: extCY, Version: 3, UpdatedAt: 200, PNG: []byte{7, 7}},
	}); err != nil {
		t.Fatal(err)
	}
	got, ok, err = st.GetChunk(ctx, extCX, extCY)
	if err != nil || !ok || got.Version != 3 {
		t.Fatalf("updated GetChunk got (%+v, %v, %v)", got, ok, err)
	}

	list, err := st.GetChunksInRange(ctx, extCX, extCY, extCX+2, extCY)
	if err != nil || len(list) != 2 {
		t.Fatalf("GetChunksInRange got len=%d err=%v", len(list), err)
	}

	// Regional chat 3x3 neighborhood
	if _, err := st.InsertChat(ctx, ChatMessage{RX: 0, RY: 0, X: 10, Y: 10, Username: "a", Message: "center", CreatedAt: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.InsertChat(ctx, ChatMessage{RX: 1, RY: -1, X: 2050, Y: -10, Username: "b", Message: "neighbor", CreatedAt: 2}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.InsertChat(ctx, ChatMessage{RX: 5, RY: 0, X: 10500, Y: 0, Username: "c", Message: "far", CreatedAt: 3}); err != nil {
		t.Fatal(err)
	}

	hist, err := st.GetRegionalChatHistory(ctx, 0, 0, 50)
	if err != nil || len(hist) != 2 {
		t.Fatalf("GetRegionalChatHistory got len=%d err=%v", len(hist), err)
	}
	if hist[0].Message != "center" || hist[1].Message != "neighbor" {
		t.Fatalf("unexpected chat history order/content: %+v", hist)
	}

	// Bookmarks
	if err := st.RecordBookmarkVisit(ctx, "cats", -123, 456); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordBookmarkVisit(ctx, "cats", -123, 456); err != nil {
		t.Fatal(err)
	}
	if err := st.RecordBookmarkVisit(ctx, "dogs", 789, -101); err != nil {
		t.Fatal(err)
	}
	bms, err := st.ListBookmarks(ctx, 10)
	if err != nil || len(bms) != 2 {
		t.Fatalf("ListBookmarks got len=%d err=%v", len(bms), err)
	}
	if bms[0].Tag != "cats" || bms[0].Visits != 2 {
		t.Fatalf("unexpected top bookmark: %+v", bms[0])
	}

	// CommitChunks deletes + Checkpoint
	if err := st.CommitChunks(ctx, nil, []ChunkDelete{{CX: extCX, CY: extCY, MaxVersion: 3}}); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := st.GetChunk(ctx, extCX, extCY); err != nil || ok {
		t.Fatalf("expected deleted chunk to be absent, got ok=%v err=%v", ok, err)
	}
	if err := st.Checkpoint(ctx, true); err != nil {
		t.Fatalf("Checkpoint(TRUNCATE) failed: %v", err)
	}
}
