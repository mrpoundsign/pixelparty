package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"time"

	_ "modernc.org/sqlite"
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS chunks (
	cx         INTEGER NOT NULL,
	cy         INTEGER NOT NULL,
	version    INTEGER NOT NULL DEFAULT 1,
	updated_at INTEGER NOT NULL,
	png        BLOB NOT NULL,
	PRIMARY KEY (cx, cy)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS chat_messages (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	rx         INTEGER NOT NULL,
	ry         INTEGER NOT NULL,
	x          INTEGER NOT NULL,
	y          INTEGER NOT NULL,
	username   TEXT NOT NULL,
	message    TEXT NOT NULL,
	created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chat_region ON chat_messages (rx, ry, id DESC);

CREATE TABLE IF NOT EXISTS bookmarks (
	tag          TEXT PRIMARY KEY,
	x            INTEGER NOT NULL,
	y            INTEGER NOT NULL,
	visits       INTEGER NOT NULL DEFAULT 1,
	last_visited INTEGER NOT NULL
) WITHOUT ROWID;
`

type ChunkRecord struct {
	CX        int64
	CY        int64
	Version   uint64
	UpdatedAt int64
	PNG       []byte
}

type ChunkDelete struct {
	CX         int64
	CY         int64
	MaxVersion uint64 // If > 0, only delete when stored version <= MaxVersion.
}

type ChatMessage struct {
	ID        int64
	RX        int64
	RY        int64
	X         int64
	Y         int64
	Username  string
	Message   string
	CreatedAt int64
}

type Bookmark struct {
	Tag         string
	X           int64
	Y           int64
	Visits      int64
	LastVisited int64
}

// Store wraps an embedded SQLite database configured for WAL-mode chunk, chat, and bookmark storage.
type Store struct {
	db *sql.DB
}

func Open(ctx context.Context, path string) (*Store, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)

	pragmas := []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA temp_store = MEMORY;",
		"PRAGMA cache_size = -16000;",
		"PRAGMA wal_autocheckpoint = 200;",
	}
	for _, p := range pragmas {
		if _, err := db.ExecContext(ctx, p); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("exec %q: %w", p, err)
		}
	}

	if _, err := db.ExecContext(ctx, schemaSQL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("apply schema: %w", err)
	}

	return &Store{db: db}, nil
}

func (s *Store) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *Store) JournalMode(ctx context.Context) (string, error) {
	var mode string
	if err := s.db.QueryRowContext(ctx, "PRAGMA journal_mode;").Scan(&mode); err != nil {
		return "", err
	}
	return mode, nil
}

func (s *Store) GetChunk(ctx context.Context, cx, cy int64) (ChunkRecord, bool, error) {
	var rec ChunkRecord
	var ver int64
	err := s.db.QueryRowContext(
		ctx,
		"SELECT cx, cy, version, updated_at, png FROM chunks WHERE cx = ? AND cy = ?",
		cx, cy,
	).Scan(&rec.CX, &rec.CY, &ver, &rec.UpdatedAt, &rec.PNG)
	if errors.Is(err, sql.ErrNoRows) {
		return ChunkRecord{}, false, nil
	}
	if err != nil {
		return ChunkRecord{}, false, err
	}
	rec.Version = uint64(ver)
	return rec, true, nil
}

func (s *Store) GetChunksInRange(ctx context.Context, minCX, minCY, maxCX, maxCY int64) ([]ChunkRecord, error) {
	if minCX > maxCX || minCY > maxCY {
		return nil, nil
	}
	rows, err := s.db.QueryContext(
		ctx,
		"SELECT cx, cy, version, updated_at, png FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?",
		minCX, maxCX, minCY, maxCY,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []ChunkRecord
	for rows.Next() {
		var rec ChunkRecord
		var ver int64
		if err := rows.Scan(&rec.CX, &rec.CY, &ver, &rec.UpdatedAt, &rec.PNG); err != nil {
			return nil, err
		}
		rec.Version = uint64(ver)
		out = append(out, rec)
	}
	return out, rows.Err()
}

func (s *Store) UpsertChunks(ctx context.Context, records []ChunkRecord) error {
	return s.CommitChunks(ctx, records, nil)
}

// CommitChunks atomically applies chunk upserts and deletes (e.g., blank-erased chunks) in one transaction.
func (s *Store) CommitChunks(ctx context.Context, upserts []ChunkRecord, deletes []ChunkDelete) error {
	if len(upserts) == 0 && len(deletes) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if len(upserts) > 0 {
		stmt, err := tx.PrepareContext(ctx, `
			INSERT INTO chunks (cx, cy, version, updated_at, png)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(cx, cy) DO UPDATE SET
				version    = excluded.version,
				updated_at = excluded.updated_at,
				png        = excluded.png
			WHERE excluded.version >= chunks.version
		`)
		if err != nil {
			return err
		}
		now := time.Now().Unix()
		for _, r := range upserts {
			updatedAt := r.UpdatedAt
			if updatedAt == 0 {
				updatedAt = now
			}
			if _, err := stmt.ExecContext(ctx, r.CX, r.CY, int64(r.Version), updatedAt, r.PNG); err != nil {
				_ = stmt.Close()
				return err
			}
		}
		if err := stmt.Close(); err != nil {
			return err
		}
	}

	if len(deletes) > 0 {
		delUncond, err := tx.PrepareContext(ctx, `DELETE FROM chunks WHERE cx = ? AND cy = ?`)
		if err != nil {
			return err
		}
		delCond, err := tx.PrepareContext(ctx, `DELETE FROM chunks WHERE cx = ? AND cy = ? AND version <= ?`)
		if err != nil {
			_ = delUncond.Close()
			return err
		}
		for _, d := range deletes {
			var execErr error
			if d.MaxVersion > 0 {
				_, execErr = delCond.ExecContext(ctx, d.CX, d.CY, int64(d.MaxVersion))
			} else {
				_, execErr = delUncond.ExecContext(ctx, d.CX, d.CY)
			}
			if execErr != nil {
				_ = delUncond.Close()
				_ = delCond.Close()
				return execErr
			}
		}
		if err := delUncond.Close(); err != nil {
			_ = delCond.Close()
			return err
		}
		if err := delCond.Close(); err != nil {
			return err
		}
	}

	return tx.Commit()
}

// Checkpoint flushes WAL pages back into the main SQLite database file.
func (s *Store) Checkpoint(ctx context.Context, truncate bool) error {
	mode := "PASSIVE"
	if truncate {
		mode = "TRUNCATE"
	}
	_, err := s.db.ExecContext(ctx, "PRAGMA wal_checkpoint("+mode+");")
	return err
}

func (s *Store) InsertChat(ctx context.Context, msg ChatMessage) (int64, error) {
	createdAt := msg.CreatedAt
	if createdAt == 0 {
		createdAt = time.Now().Unix()
	}
	res, err := s.db.ExecContext(
		ctx,
		`INSERT INTO chat_messages (rx, ry, x, y, username, message, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
		msg.RX, msg.RY, msg.X, msg.Y, msg.Username, msg.Message, createdAt,
	)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func (s *Store) GetRegionalChatHistory(ctx context.Context, rx, ry int64, limit int) ([]ChatMessage, error) {
	if limit <= 0 {
		limit = 50
	}
	minRX, maxRX := neighborRange(rx)
	minRY, maxRY := neighborRange(ry)

	rows, err := s.db.QueryContext(
		ctx,
		`SELECT id, rx, ry, x, y, username, message, created_at
		 FROM chat_messages
		 WHERE rx BETWEEN ? AND ? AND ry BETWEEN ? AND ?
		 ORDER BY id DESC
		 LIMIT ?`,
		minRX, maxRX, minRY, maxRY, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var msgs []ChatMessage
	for rows.Next() {
		var m ChatMessage
		if err := rows.Scan(&m.ID, &m.RX, &m.RY, &m.X, &m.Y, &m.Username, &m.Message, &m.CreatedAt); err != nil {
			return nil, err
		}
		msgs = append(msgs, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// Reverse to chronological ascending order.
	for i, j := 0, len(msgs)-1; i < j; i, j = i+1, j-1 {
		msgs[i], msgs[j] = msgs[j], msgs[i]
	}
	return msgs, nil
}

func neighborRange(r int64) (int64, int64) {
	lo := r - 1
	if r == math.MinInt64 {
		lo = math.MinInt64
	}
	hi := r + 1
	if r == math.MaxInt64 {
		hi = math.MaxInt64
	}
	return lo, hi
}

func (s *Store) RecordBookmarkVisit(ctx context.Context, tag string, x, y int64) error {
	now := time.Now().Unix()
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO bookmarks (tag, x, y, visits, last_visited)
		 VALUES (?, ?, ?, 1, ?)
		 ON CONFLICT(tag) DO UPDATE SET
			visits       = bookmarks.visits + 1,
			last_visited = excluded.last_visited`,
		tag, x, y, now,
	)
	return err
}

func (s *Store) ListBookmarks(ctx context.Context, limit int) ([]Bookmark, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT tag, x, y, visits, last_visited
		 FROM bookmarks
		 ORDER BY visits DESC, last_visited DESC
		 LIMIT ?`,
		limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []Bookmark
	for rows.Next() {
		var b Bookmark
		if err := rows.Scan(&b.Tag, &b.X, &b.Y, &b.Visits, &b.LastVisited); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}
