package store

import (
	"bytes"
	"context"
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/coord"
)

func TestSQLiteStoreChunkChatBookmark(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "test.db")
	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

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

func TestSQLiteStoreUsersAndSessions(t *testing.T) {
	ctx := context.Background()
	st, err := Open(ctx, filepath.Join(t.TempDir(), "auth.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	u1, err := st.UpsertUser(ctx, UserRecord{
		TwitchID:    "12345",
		Login:       "streamer",
		DisplayName: "Streamer",
		AvatarURL:   "https://static-cdn.jtvnw.net/avatar1.png",
		CreatedAt:   100,
		UpdatedAt:   100,
	})
	if err != nil || u1.TwitchID != "12345" {
		t.Fatalf("UpsertUser failed: %+v err=%v", u1, err)
	}

	// Update existing user profile.
	if _, err := st.UpsertUser(ctx, UserRecord{
		TwitchID:    "12345",
		Login:       "streamer_new",
		DisplayName: "Streamer_New",
		AvatarURL:   "https://static-cdn.jtvnw.net/avatar2.png",
		UpdatedAt:   200,
	}); err != nil {
		t.Fatal(err)
	}

	if err := st.CreateSession(ctx, SessionRecord{
		TokenHash: "hash-active",
		TwitchID:  "12345",
		ExpiresAt: 500,
		CreatedAt: 200,
	}); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSession(ctx, SessionRecord{
		TokenHash: "hash-expired",
		TwitchID:  "12345",
		ExpiresAt: 250,
		CreatedAt: 200,
	}); err != nil {
		t.Fatal(err)
	}

	// Active lookup succeeds and returns updated user fields.
	got, ok, err := st.GetSessionUser(ctx, "hash-active", 300)
	if err != nil || !ok {
		t.Fatalf("GetSessionUser(active) got ok=%v err=%v", ok, err)
	}
	if got.Login != "streamer_new" || got.DisplayName != "Streamer_New" {
		t.Fatalf("unexpected user from session: %+v", got)
	}

	// Expired or unknown session lookup returns false.
	if _, ok, err := st.GetSessionUser(ctx, "hash-expired", 300); err != nil || ok {
		t.Fatalf("expected expired session to be rejected, ok=%v err=%v", ok, err)
	}
	if _, ok, err := st.GetSessionUser(ctx, "missing", 300); err != nil || ok {
		t.Fatalf("expected missing session to be rejected, ok=%v err=%v", ok, err)
	}

	// Prune removes expired session while keeping active one.
	pruned, err := st.PruneExpiredSessions(ctx, 300)
	if err != nil || pruned != 1 {
		t.Fatalf("PruneExpiredSessions got pruned=%d err=%v", pruned, err)
	}
	if _, ok, err := st.GetSessionUser(ctx, "hash-active", 300); err != nil || !ok {
		t.Fatalf("active session should remain after prune: ok=%v err=%v", ok, err)
	}

	// DeleteSession revokes active session.
	if err := st.DeleteSession(ctx, "hash-active"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := st.GetSessionUser(ctx, "hash-active", 300); err != nil || ok {
		t.Fatalf("deleted session should be rejected: ok=%v err=%v", ok, err)
	}
}

func TestStoreLastVisitedMigrationAndStaleListing(t *testing.T) {
	ctx := t.Context()
	dbPath := filepath.Join(t.TempDir(), "legacy.db")

	// Simulate an older DB before last_visited existed.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.ExecContext(ctx, `
		CREATE TABLE chunks (
			cx INTEGER NOT NULL,
			cy INTEGER NOT NULL,
			version INTEGER NOT NULL DEFAULT 1,
			updated_at INTEGER NOT NULL,
			png BLOB NOT NULL,
			PRIMARY KEY (cx, cy)
		) WITHOUT ROWID;
		INSERT INTO chunks (cx, cy, version, updated_at, png) VALUES (5, 6, 3, 1000, X'505053310000');
	`); err != nil {
		_ = rawDB.Close()
		t.Fatal(err)
	}
	if err := rawDB.Close(); err != nil {
		t.Fatal(err)
	}

	beforeOpen := time.Now().Unix()
	st, err := Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	// Migrated chunk should be backfilled with a current last_visited so upgrade doesn't purge immediately.
	migrated, ok, err := st.GetChunk(ctx, 5, 6)
	if err != nil || !ok {
		t.Fatalf("GetChunk migrated = (%v, %v, %v)", migrated, ok, err)
	}
	if migrated.LastVisited < beforeOpen {
		t.Fatalf("expected backfilled LastVisited >= %d, got %d", beforeOpen, migrated.LastVisited)
	}

	// Seed chunks with explicit timestamps for stale listing + touch tests.
	if err := st.UpsertChunks(ctx, []ChunkRecord{
		{CX: 10, CY: 10, Version: 2, UpdatedAt: 100, LastVisited: 100, PNG: []byte("a")},
		{CX: 11, CY: 10, Version: 1, UpdatedAt: 200, LastVisited: 200, PNG: []byte("b")},
		{CX: 12, CY: 10, Version: 4, UpdatedAt: 150, LastVisited: 5000, PNG: []byte("c")},
		{CX: 13, CY: 10, Version: 1, UpdatedAt: 5000, LastVisited: 150, PNG: []byte("d")},
	}); err != nil {
		t.Fatal(err)
	}

	// Touch (10, 10) forward to 3000; also test monotonic guard (attempting 500 must not decrease 5000 on 12,10).
	if err := st.TouchChunksVisited(ctx, map[coord.ChunkKey]int64{
		{CX: 10, CY: 10}: 3000,
		{CX: 12, CY: 10}: 500,
		{CX: 99, CY: 99}: 9999, // nonexistent chunk should be harmlessly ignored
	}); err != nil {
		t.Fatal(err)
	}

	c12, ok, err := st.GetChunk(ctx, 12, 10)
	if err != nil || !ok || c12.LastVisited != 5000 {
		t.Fatalf("expected (12,10) LastVisited to stay 5000, got %d (ok=%v err=%v)", c12.LastVisited, ok, err)
	}

	// At cutoff=1000, only (11,10) has both updated_at < 1000 and last_visited < 1000.
	stale, err := st.ListStaleChunks(ctx, 1000, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(stale) != 1 || stale[0] != (StaleChunk{CX: 11, CY: 10, Version: 1}) {
		t.Fatalf("unexpected stale chunks at cutoff 1000: %+v", stale)
	}

	// At cutoff=4000, both (11,10) and (10,10) are returned ordered by last_visited ASC.
	stale2, err := st.ListStaleChunks(ctx, 4000, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(stale2) != 2 || stale2[0].CX != 11 || stale2[1].CX != 10 {
		t.Fatalf("unexpected stale chunks at cutoff 4000: %+v", stale2)
	}
}
