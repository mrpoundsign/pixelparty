package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/mrpoundsign/pixelparty/internal/coord"
	_ "modernc.org/sqlite"
)

const schemaSQL = `
CREATE TABLE IF NOT EXISTS chunks (
	cx           INTEGER NOT NULL,
	cy           INTEGER NOT NULL,
	version      INTEGER NOT NULL DEFAULT 1,
	updated_at   INTEGER NOT NULL,
	last_visited INTEGER NOT NULL DEFAULT 0,
	png          BLOB NOT NULL,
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

CREATE TABLE IF NOT EXISTS claims (
	id          INTEGER PRIMARY KEY AUTOINCREMENT,
	owner_key   TEXT NOT NULL UNIQUE,
	owner_name  TEXT NOT NULL,
	min_x       INTEGER NOT NULL,
	min_y       INTEGER NOT NULL,
	max_x       INTEGER NOT NULL,
	max_y       INTEGER NOT NULL,
	public_edit INTEGER NOT NULL DEFAULT 0,
	created_at  INTEGER NOT NULL,
	updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_claims_bounds ON claims (min_x, max_x, min_y, max_y);

CREATE TABLE IF NOT EXISTS claim_members (
	claim_id    INTEGER NOT NULL,
	user_key    TEXT NOT NULL,
	username    TEXT NOT NULL,
	role        TEXT NOT NULL CHECK (role IN ('admin', 'editor')),
	added_by    TEXT NOT NULL,
	created_at  INTEGER NOT NULL,
	PRIMARY KEY (claim_id, user_key),
	FOREIGN KEY (claim_id) REFERENCES claims(id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS users (
	twitch_id    TEXT PRIMARY KEY,
	login        TEXT NOT NULL,
	display_name TEXT NOT NULL,
	avatar_url   TEXT NOT NULL,
	created_at   INTEGER NOT NULL,
	updated_at   INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sessions (
	token_hash TEXT PRIMARY KEY,
	twitch_id  TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	FOREIGN KEY (twitch_id) REFERENCES users(twitch_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_twitch_id ON sessions (twitch_id);
`

var (
	ErrAlreadyHasClaim = errors.New("user already owns an active claim")
	ErrClaimNotFound   = errors.New("claim not found")
)

type OverlapError struct {
	Owner string
}

func (e *OverlapError) Error() string {
	return fmt.Sprintf("area overlaps existing claim owned by %s", e.Owner)
}

type ClaimRecord struct {
	ID         int64
	OwnerKey   string
	OwnerName  string
	MinX       int64
	MinY       int64
	MaxX       int64
	MaxY       int64
	PublicEdit bool
	CreatedAt  int64
	UpdatedAt  int64
}

type ClaimMemberRecord struct {
	ClaimID   int64
	UserKey   string
	Username  string
	Role      string
	AddedBy   string
	CreatedAt int64
}

type ChunkRecord struct {
	CX          int64
	CY          int64
	Version     uint64
	UpdatedAt   int64
	LastVisited int64
	PNG         []byte
}

type StaleChunk struct {
	CX      int64
	CY      int64
	Version uint64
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

type UserRecord struct {
	TwitchID    string
	Login       string
	DisplayName string
	AvatarURL   string
	CreatedAt   int64
	UpdatedAt   int64
}

type SessionRecord struct {
	TokenHash string
	TwitchID  string
	ExpiresAt int64
	CreatedAt int64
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
		"PRAGMA foreign_keys = ON;",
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
	if err := ensureClaimsPublicEditColumn(ctx, db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate claims schema: %w", err)
	}
	if err := ensureChunksLastVisitedColumn(ctx, db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate chunks schema: %w", err)
	}

	return &Store{db: db}, nil
}

func tableHasColumn(ctx context.Context, db *sql.DB, tableName, columnName string) (bool, error) {
	rows, err := db.QueryContext(ctx, `PRAGMA table_info(`+tableName+`);`)
	if err != nil {
		return false, err
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var (
			cid        int
			name       string
			colType    string
			notNull    int
			defaultVal sql.NullString
			pk         int
		)
		if err := rows.Scan(&cid, &name, &colType, &notNull, &defaultVal, &pk); err != nil {
			return false, err
		}
		if name == columnName {
			return true, nil
		}
	}
	return false, rows.Err()
}

func ensureClaimsPublicEditColumn(ctx context.Context, db *sql.DB) error {
	hasCol, err := tableHasColumn(ctx, db, "claims", "public_edit")
	if err != nil || hasCol {
		return err
	}
	_, err = db.ExecContext(ctx, `ALTER TABLE claims ADD COLUMN public_edit INTEGER NOT NULL DEFAULT 0;`)
	return err
}

func ensureChunksLastVisitedColumn(ctx context.Context, db *sql.DB) error {
	hasCol, err := tableHasColumn(ctx, db, "chunks", "last_visited")
	if err != nil {
		return err
	}
	if !hasCol {
		if _, err := db.ExecContext(ctx, `ALTER TABLE chunks ADD COLUMN last_visited INTEGER NOT NULL DEFAULT 0;`); err != nil {
			return err
		}
		// Give pre-existing chunks a full expiration window starting from upgrade time.
		if _, err := db.ExecContext(ctx, `UPDATE chunks SET last_visited = ? WHERE last_visited = 0;`, time.Now().Unix()); err != nil {
			return err
		}
	}
	_, err = db.ExecContext(ctx, `CREATE INDEX IF NOT EXISTS idx_chunks_last_visited ON chunks (last_visited);`)
	return err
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
		"SELECT cx, cy, version, updated_at, last_visited, png FROM chunks WHERE cx = ? AND cy = ?",
		cx, cy,
	).Scan(&rec.CX, &rec.CY, &ver, &rec.UpdatedAt, &rec.LastVisited, &rec.PNG)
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
		"SELECT cx, cy, version, updated_at, last_visited, png FROM chunks WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?",
		minCX, maxCX, minCY, maxCY,
	)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []ChunkRecord
	for rows.Next() {
		var rec ChunkRecord
		var ver int64
		if err := rows.Scan(&rec.CX, &rec.CY, &ver, &rec.UpdatedAt, &rec.LastVisited, &rec.PNG); err != nil {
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
			INSERT INTO chunks (cx, cy, version, updated_at, last_visited, png)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT(cx, cy) DO UPDATE SET
				version      = excluded.version,
				updated_at   = excluded.updated_at,
				last_visited = MAX(chunks.last_visited, excluded.last_visited),
				png          = excluded.png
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
			lastVisited := r.LastVisited
			if lastVisited == 0 {
				lastVisited = updatedAt
			}
			if _, err := stmt.ExecContext(ctx, r.CX, r.CY, int64(r.Version), updatedAt, lastVisited, r.PNG); err != nil {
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

// TouchChunksVisited monotonically advances last_visited for existing chunk rows.
func (s *Store) TouchChunksVisited(ctx context.Context, visits map[coord.ChunkKey]int64) error {
	if len(visits) == 0 {
		return nil
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	stmt, err := tx.PrepareContext(ctx, `UPDATE chunks SET last_visited = MAX(last_visited, ?) WHERE cx = ? AND cy = ?`)
	if err != nil {
		return err
	}
	for k, ts := range visits {
		if _, err := stmt.ExecContext(ctx, ts, k.CX, k.CY); err != nil {
			_ = stmt.Close()
			return err
		}
	}
	if err := stmt.Close(); err != nil {
		return err
	}
	return tx.Commit()
}

// ListStaleChunks returns stored chunks whose last_visited and updated_at are older than cutoffUnix.
func (s *Store) ListStaleChunks(ctx context.Context, cutoffUnix int64, limit int) ([]StaleChunk, error) {
	if limit <= 0 {
		limit = 256
	}
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT cx, cy, version FROM chunks WHERE last_visited < ? AND updated_at < ? ORDER BY last_visited ASC, cx ASC, cy ASC LIMIT ?`,
		cutoffUnix, cutoffUnix, limit,
	)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()

	var out []StaleChunk
	for rows.Next() {
		var sc StaleChunk
		var ver int64
		if err := rows.Scan(&sc.CX, &sc.CY, &ver); err != nil {
			return nil, err
		}
		sc.Version = uint64(ver)
		out = append(out, sc)
	}
	return out, rows.Err()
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
	defer func() { _ = rows.Close() }()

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
	defer func() { _ = rows.Close() }()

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

func (s *Store) ListAllClaims(ctx context.Context) ([]ClaimRecord, []ClaimMemberRecord, error) {
	rows, err := s.db.QueryContext(
		ctx,
		`SELECT id, owner_key, owner_name, min_x, min_y, max_x, max_y, public_edit, created_at, updated_at
		 FROM claims ORDER BY id ASC`,
	)
	if err != nil {
		return nil, nil, err
	}
	var claimsOut []ClaimRecord
	for rows.Next() {
		var r ClaimRecord
		var pubInt int
		if err := rows.Scan(&r.ID, &r.OwnerKey, &r.OwnerName, &r.MinX, &r.MinY, &r.MaxX, &r.MaxY, &pubInt, &r.CreatedAt, &r.UpdatedAt); err != nil {
			_ = rows.Close()
			return nil, nil, err
		}
		r.PublicEdit = pubInt != 0
		claimsOut = append(claimsOut, r)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, nil, err
	}
	_ = rows.Close()

	mrows, err := s.db.QueryContext(
		ctx,
		`SELECT claim_id, user_key, username, role, added_by, created_at
		 FROM claim_members ORDER BY claim_id ASC, created_at ASC, user_key ASC`,
	)
	if err != nil {
		return nil, nil, err
	}
	defer func() { _ = mrows.Close() }()

	var membersOut []ClaimMemberRecord
	for mrows.Next() {
		var m ClaimMemberRecord
		if err := mrows.Scan(&m.ClaimID, &m.UserKey, &m.Username, &m.Role, &m.AddedBy, &m.CreatedAt); err != nil {
			return nil, nil, err
		}
		membersOut = append(membersOut, m)
	}
	return claimsOut, membersOut, mrows.Err()
}

func (s *Store) CreateClaim(ctx context.Context, rec ClaimRecord) (ClaimRecord, error) {
	return s.createClaim(ctx, rec, false)
}

func (s *Store) ReplaceClaim(ctx context.Context, rec ClaimRecord) (ClaimRecord, error) {
	return s.createClaim(ctx, rec, true)
}

func (s *Store) createClaim(ctx context.Context, rec ClaimRecord, replace bool) (ClaimRecord, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return ClaimRecord{}, err
	}
	defer func() { _ = tx.Rollback() }()

	var existingID int64
	var hasExisting bool
	err = tx.QueryRowContext(ctx, `SELECT id FROM claims WHERE owner_key = ? LIMIT 1`, rec.OwnerKey).Scan(&existingID)
	if err == nil {
		if !replace {
			return ClaimRecord{}, ErrAlreadyHasClaim
		}
		hasExisting = true
	} else if !errors.Is(err, sql.ErrNoRows) {
		return ClaimRecord{}, err
	}

	// Verify there is no overlap with another artist's claim before deleting an existing claim.
	var existingOwner string
	if replace {
		err = tx.QueryRowContext(
			ctx,
			`SELECT owner_name FROM claims WHERE owner_key != ? AND min_x <= ? AND max_x >= ? AND min_y <= ? AND max_y >= ? LIMIT 1`,
			rec.OwnerKey, rec.MaxX, rec.MinX, rec.MaxY, rec.MinY,
		).Scan(&existingOwner)
	} else {
		err = tx.QueryRowContext(
			ctx,
			`SELECT owner_name FROM claims WHERE min_x <= ? AND max_x >= ? AND min_y <= ? AND max_y >= ? LIMIT 1`,
			rec.MaxX, rec.MinX, rec.MaxY, rec.MinY,
		).Scan(&existingOwner)
	}
	if err == nil {
		return ClaimRecord{}, &OverlapError{Owner: existingOwner}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return ClaimRecord{}, err
	}

	if hasExisting {
		if _, err := tx.ExecContext(ctx, `DELETE FROM claim_members WHERE claim_id = ?`, existingID); err != nil {
			return ClaimRecord{}, err
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM claims WHERE id = ?`, existingID); err != nil {
			return ClaimRecord{}, err
		}
	}

	now := time.Now().Unix()
	if rec.CreatedAt == 0 {
		rec.CreatedAt = now
	}
	if rec.UpdatedAt == 0 {
		rec.UpdatedAt = rec.CreatedAt
	}

	pubInt := 0
	if rec.PublicEdit {
		pubInt = 1
	}
	res, err := tx.ExecContext(
		ctx,
		`INSERT INTO claims (owner_key, owner_name, min_x, min_y, max_x, max_y, public_edit, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		rec.OwnerKey, rec.OwnerName, rec.MinX, rec.MinY, rec.MaxX, rec.MaxY, pubInt, rec.CreatedAt, rec.UpdatedAt,
	)
	if err != nil {
		return ClaimRecord{}, err
	}
	id, err := res.LastInsertId()
	if err != nil {
		return ClaimRecord{}, err
	}
	if err := tx.Commit(); err != nil {
		return ClaimRecord{}, err
	}
	rec.ID = id
	return rec, nil
}

func (s *Store) UpdateClaimPublicEdit(ctx context.Context, id int64, publicEdit bool, updatedAt int64) error {
	pubInt := 0
	if publicEdit {
		pubInt = 1
	}
	if updatedAt == 0 {
		updatedAt = time.Now().Unix()
	}
	res, err := s.db.ExecContext(
		ctx,
		`UPDATE claims SET public_edit = ?, updated_at = ? WHERE id = ?`,
		pubInt, updatedAt, id,
	)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrClaimNotFound
	}
	return nil
}

func (s *Store) DeleteClaim(ctx context.Context, id int64) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	if _, err := tx.ExecContext(ctx, `DELETE FROM claim_members WHERE claim_id = ?`, id); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `DELETE FROM claims WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrClaimNotFound
	}
	return tx.Commit()
}

func (s *Store) UpsertClaimMember(ctx context.Context, m ClaimMemberRecord) error {
	now := time.Now().Unix()
	createdAt := m.CreatedAt
	if createdAt == 0 {
		createdAt = now
	}
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO claim_members (claim_id, user_key, username, role, added_by, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(claim_id, user_key) DO UPDATE SET
			username = excluded.username,
			role     = excluded.role,
			added_by = excluded.added_by`,
		m.ClaimID, m.UserKey, m.Username, m.Role, m.AddedBy, createdAt,
	)
	return err
}

func (s *Store) DeleteClaimMember(ctx context.Context, claimID int64, userKey string) (bool, error) {
	res, err := s.db.ExecContext(
		ctx,
		`DELETE FROM claim_members WHERE claim_id = ? AND user_key = ?`,
		claimID, userKey,
	)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

func (s *Store) UpsertUser(ctx context.Context, u UserRecord) (UserRecord, error) {
	now := time.Now().Unix()
	if u.CreatedAt == 0 {
		u.CreatedAt = now
	}
	if u.UpdatedAt == 0 {
		u.UpdatedAt = now
	}
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO users (twitch_id, login, display_name, avatar_url, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(twitch_id) DO UPDATE SET
			login        = excluded.login,
			display_name = excluded.display_name,
			avatar_url   = excluded.avatar_url,
			updated_at   = excluded.updated_at`,
		u.TwitchID, u.Login, u.DisplayName, u.AvatarURL, u.CreatedAt, u.UpdatedAt,
	)
	if err != nil {
		return UserRecord{}, err
	}
	return u, nil
}

func (s *Store) CreateSession(ctx context.Context, sess SessionRecord) error {
	now := time.Now().Unix()
	if sess.CreatedAt == 0 {
		sess.CreatedAt = now
	}
	_, err := s.db.ExecContext(
		ctx,
		`INSERT INTO sessions (token_hash, twitch_id, expires_at, created_at) VALUES (?, ?, ?, ?)`,
		sess.TokenHash, sess.TwitchID, sess.ExpiresAt, sess.CreatedAt,
	)
	return err
}

func (s *Store) GetSessionUser(ctx context.Context, tokenHash string, now int64) (UserRecord, bool, error) {
	if tokenHash == "" {
		return UserRecord{}, false, nil
	}
	if now == 0 {
		now = time.Now().Unix()
	}
	var u UserRecord
	err := s.db.QueryRowContext(
		ctx,
		`SELECT u.twitch_id, u.login, u.display_name, u.avatar_url, u.created_at, u.updated_at
		 FROM sessions s
		 INNER JOIN users u ON u.twitch_id = s.twitch_id
		 WHERE s.token_hash = ? AND s.expires_at > ?`,
		tokenHash, now,
	).Scan(&u.TwitchID, &u.Login, &u.DisplayName, &u.AvatarURL, &u.CreatedAt, &u.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return UserRecord{}, false, nil
	}
	if err != nil {
		return UserRecord{}, false, err
	}
	return u, true, nil
}

func (s *Store) DeleteSession(ctx context.Context, tokenHash string) error {
	if tokenHash == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE token_hash = ?`, tokenHash)
	return err
}

func (s *Store) PruneExpiredSessions(ctx context.Context, now int64) (int64, error) {
	if now == 0 {
		now = time.Now().Unix()
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE expires_at <= ?`, now)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
