package claims

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"

	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

func TestClaimLifecycleMaxSizeOverlapAndSearch(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "claims.db")
	st, err := store.Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	mgr, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}

	// Reject oversized claim (> 512x512) and huge 64-bit spans safely without overflow.
	if _, err := mgr.Create(ctx, "Alice", 0, 0, 512, 10); !errors.Is(err, ErrClaimTooLarge) {
		t.Fatalf("513-wide claim got err=%v, want ErrClaimTooLarge", err)
	}
	if _, err := mgr.Create(ctx, "Alice", 0, 0, 10, 512); !errors.Is(err, ErrClaimTooLarge) {
		t.Fatalf("513-tall claim got err=%v, want ErrClaimTooLarge", err)
	}
	if _, err := mgr.Create(ctx, "Alice", coord.MinWorld, 0, coord.MaxWorld, 0); !errors.Is(err, ErrClaimTooLarge) {
		t.Fatalf("huge 64-bit span got err=%v, want ErrClaimTooLarge", err)
	}

	// Exact max 512x512 (0..511, 0..511) at negative 64-bit coords succeeds.
	baseX := int64(-9000000000000000000)
	cAlice, err := mgr.Create(ctx, "Alice", baseX+511, 511, baseX, 0)
	if err != nil {
		t.Fatalf("create max 512x512 claim: %v", err)
	}
	if cAlice.MinX != baseX || cAlice.MaxX != baseX+511 || cAlice.MaxY != 511 {
		t.Fatalf("normalized bounds = [%d..%d, %d..%d], want [%d..%d, 0..511]", cAlice.MinX, cAlice.MaxX, cAlice.MinY, cAlice.MaxY, baseX, baseX+511)
	}

	// 1 claim per user (case-insensitive).
	if _, err := mgr.Create(ctx, "alice", 1000, 1000, 1020, 1020); !errors.Is(err, store.ErrAlreadyHasClaim) {
		t.Fatalf("second claim for alice got %v, want ErrAlreadyHasClaim", err)
	}

	// Overlapping claim rejected with OverlapError naming Alice.
	_, err = mgr.Create(ctx, "Bob", baseX+511, 511, baseX+600, 600)
	var oe *store.OverlapError
	if !errors.As(err, &oe) || oe.Owner != "Alice" {
		t.Fatalf("overlap claim got (%v, %+v), want OverlapError{Owner:Alice}", err, oe)
	}

	// Edge-adjacent non-overlapping claim succeeds.
	cBob, err := mgr.Create(ctx, "Bob", baseX+512, 0, baseX+600, 100)
	if err != nil {
		t.Fatalf("adjacent claim failed: %v", err)
	}
	cMal, err := mgr.Create(ctx, "Malory", baseX+700, 0, baseX+750, 50)
	if err != nil {
		t.Fatalf("create Malory claim: %v", err)
	}
	cAl2, err := mgr.Create(ctx, "Calib", baseX+800, 0, baseX+820, 20)
	if err != nil {
		t.Fatalf("create Calib claim: %v", err)
	}
	_ = cBob
	_ = cMal
	_ = cAl2

	// Type-ahead search ranks prefix matches ahead of substring matches.
	res := mgr.SearchByOwner("al", 10)
	if len(res) != 3 || res[0].OwnerName != "Alice" || res[1].OwnerName != "Calib" || res[2].OwnerName != "Malory" {
		t.Fatalf("SearchByOwner('al') order = %+v", res)
	}

	// Reload from SQLite in a fresh Manager and verify persistence.
	mgr2, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	owned, _ := mgr2.ForUser("ALICE")
	if owned == nil || owned.ID != cAlice.ID {
		t.Fatalf("reloaded Alice claim = %+v, want ID=%d", owned, cAlice.ID)
	}

	// Deleting claim allows Alice to create a new claim elsewhere.
	if err := mgr2.Delete(ctx, cAlice.ID, "Bob"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("Bob deleting Alice's claim got %v, want ErrForbidden", err)
	}
	if err := mgr2.Delete(ctx, cAlice.ID, "alice"); err != nil {
		t.Fatalf("Alice delete claim failed: %v", err)
	}
	if _, err := mgr2.Create(ctx, "Alice", 5000, 5000, 5020, 5020); err != nil {
		t.Fatalf("Alice re-claim after delete failed: %v", err)
	}
}

func TestRBACPermissionsAndDrawingEnforcement(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "rbac.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	mgr, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}

	cl, err := mgr.Create(ctx, "OwnerUser", 0, 0, 50, 50)
	if err != nil {
		t.Fatal(err)
	}

	// Owner cannot add self as collaborator.
	if _, err := mgr.SetMember(ctx, cl.ID, "OwnerUser", "owneruser", RoleEditor); !errors.Is(err, ErrInvalidMember) {
		t.Fatalf("adding owner as member got %v, want ErrInvalidMember", err)
	}

	// Owner adds Admin1 (admin) and Ed1 (editor).
	if _, err := mgr.SetMember(ctx, cl.ID, "OwnerUser", "Admin1", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetMember(ctx, cl.ID, "OwnerUser", "Ed1", RoleEditor); err != nil {
		t.Fatal(err)
	}

	// Admin1 CAN add Ed2 as editor, CANNOT promote Ed2 to admin, CANNOT remove Admin1 peer or Owner.
	if _, err := mgr.SetMember(ctx, cl.ID, "admin1", "Ed2", RoleEditor); err != nil {
		t.Fatalf("admin adding editor failed: %v", err)
	}
	if _, err := mgr.SetMember(ctx, cl.ID, "admin1", "Ed2", RoleAdmin); !errors.Is(err, ErrForbidden) {
		t.Fatalf("admin promoting to admin got %v, want ErrForbidden", err)
	}
	if _, err := mgr.SetMember(ctx, cl.ID, "OwnerUser", "Admin2", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.RemoveMember(ctx, cl.ID, "admin1", "admin2"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("admin removing peer admin got %v, want ErrForbidden", err)
	}

	// Editor CANNOT add members or remove others, CAN leave self.
	if _, err := mgr.SetMember(ctx, cl.ID, "ed1", "Stranger", RoleEditor); !errors.Is(err, ErrForbidden) {
		t.Fatalf("editor adding member got %v, want ErrForbidden", err)
	}
	if _, err := mgr.RemoveMember(ctx, cl.ID, "ed1", "ed2"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("editor removing other got %v, want ErrForbidden", err)
	}
	if _, err := mgr.RemoveMember(ctx, cl.ID, "ed1", "ed1"); err != nil {
		t.Fatalf("editor leaving claim failed: %v", err)
	}

	// CheckBlocked enforces RBAC across pixel ops.
	inClaimOps := []world.PixelOp{{X: 25, Y: 25, R: 1, G: 2, B: 3}}
	outClaimOps := []world.PixelOp{{X: 51, Y: 25, R: 1, G: 2, B: 3}}

	if _, blocked := mgr.CheckBlocked("OwnerUser", inClaimOps); blocked {
		t.Fatal("owner unexpectedly blocked")
	}
	if _, blocked := mgr.CheckBlocked("admin1", inClaimOps); blocked {
		t.Fatal("admin unexpectedly blocked")
	}
	if _, blocked := mgr.CheckBlocked("ed2", inClaimOps); blocked {
		t.Fatal("editor unexpectedly blocked")
	}
	if owner, blocked := mgr.CheckBlocked("ed1", inClaimOps); !blocked || owner != "OwnerUser" {
		t.Fatalf("removed editor should be blocked: got (%q, %v)", owner, blocked)
	}
	if owner, blocked := mgr.CheckBlocked("Stranger", inClaimOps); !blocked || owner != "OwnerUser" {
		t.Fatalf("stranger should be blocked: got (%q, %v)", owner, blocked)
	}
	if _, blocked := mgr.CheckBlocked("Stranger", outClaimOps); blocked {
		t.Fatal("stranger drawing outside claim should be allowed")
	}

	// ForUser returns collaborator claim for Ed2.
	owned, collab := mgr.ForUser("ed2")
	if owned != nil || len(collab) != 1 || collab[0].ID != cl.ID {
		t.Fatalf("ForUser(ed2) = (%+v, %+v)", owned, collab)
	}
}

func TestClaimsReplaceAtomic(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "replace.db")
	st, err := store.Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	mgr, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}

	cAlice, err := mgr.Create(ctx, "Alice", 0, 0, 511, 511)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetMember(ctx, cAlice.ID, "Alice", "Ed1", RoleEditor); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.Create(ctx, "Bob", 600, 0, 700, 100); err != nil {
		t.Fatal(err)
	}

	// Attempting to overwrite onto Bob's claim fails without deleting Alice's existing claim or collaborator.
	_, err = mgr.Replace(ctx, "alice", 550, 0, 650, 100)
	var oe *store.OverlapError
	if !errors.As(err, &oe) || oe.Owner != "Bob" {
		t.Fatalf("replace overlapping Bob got (%v, %+v), want OverlapError{Owner:Bob}", err, oe)
	}
	stillOwned, _ := mgr.ForUser("Alice")
	if stillOwned == nil || stillOwned.ID != cAlice.ID || len(stillOwned.Members) != 1 {
		t.Fatalf("Alice's original claim/collaborators damaged on failed replace: %+v", stillOwned)
	}

	// Overwriting onto an area overlapping only Alice's prior claim (shifted down/left) succeeds atomically.
	replaced, err := mgr.Replace(ctx, "alice", -100, -100, 411, 411)
	if err != nil {
		t.Fatalf("valid self-overlapping replace failed: %v", err)
	}
	if replaced.ID == cAlice.ID || replaced.MinX != -100 || replaced.MaxX != 411 || len(replaced.Members) != 0 {
		t.Fatalf("unexpected replaced claim: %+v", replaced)
	}
	// Old exclusive corner (500, 500) is no longer claimed by Alice.
	if res := mgr.QueryRect(500, 500, 511, 511); len(res) != 0 {
		t.Fatalf("old claim remnant still indexed at 500..511: %+v", res)
	}

	// Reload from SQLite and verify replacement persisted cleanly.
	mgr2, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	reloaded, _ := mgr2.ForUser("Alice")
	if reloaded == nil || reloaded.ID != replaced.ID || reloaded.MinX != -100 || len(reloaded.Members) != 0 {
		t.Fatalf("reloaded replaced claim = %+v, want %+v", reloaded, replaced)
	}
	if _, collab := mgr2.ForUser("Ed1"); len(collab) != 0 {
		t.Fatalf("old collaborator survived replacement: %+v", collab)
	}
}

func TestClaimsPublicEditAndMigration(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "legacy_claims.db")

	// Simulate an existing database created before public_edit existed.
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = rawDB.ExecContext(ctx, `
		CREATE TABLE claims (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			owner_key TEXT NOT NULL UNIQUE,
			owner_name TEXT NOT NULL,
			min_x INTEGER NOT NULL,
			min_y INTEGER NOT NULL,
			max_x INTEGER NOT NULL,
			max_y INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		);
		INSERT INTO claims (owner_key, owner_name, min_x, min_y, max_x, max_y, created_at, updated_at)
		VALUES ('alice', 'Alice', 0, 0, 50, 50, 1000, 1000);
	`)
	_ = rawDB.Close()
	if err != nil {
		t.Fatal(err)
	}

	st, err := store.Open(ctx, dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	mgr, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}

	cl, _ := mgr.ForUser("Alice")
	if cl == nil || cl.PublicEdit {
		t.Fatalf("migrated claim = %+v, want PublicEdit=false", cl)
	}

	if _, err := mgr.SetMember(ctx, cl.ID, "Alice", "Admin1", RoleAdmin); err != nil {
		t.Fatal(err)
	}
	if _, err := mgr.SetMember(ctx, cl.ID, "Alice", "Ed1", RoleEditor); err != nil {
		t.Fatal(err)
	}

	inOps := []world.PixelOp{{X: 10, Y: 10, R: 1, G: 2, B: 3}}
	if _, blocked := mgr.CheckBlocked("Stranger", inOps); !blocked {
		t.Fatal("stranger should be blocked initially")
	}

	// Editor and outsider cannot toggle public edit.
	if _, err := mgr.SetPublicEdit(ctx, cl.ID, "Ed1", true); !errors.Is(err, ErrForbidden) {
		t.Fatalf("editor SetPublicEdit got %v, want ErrForbidden", err)
	}
	if _, err := mgr.SetPublicEdit(ctx, cl.ID, "Stranger", true); !errors.Is(err, ErrForbidden) {
		t.Fatalf("stranger SetPublicEdit got %v, want ErrForbidden", err)
	}

	// Owner enables public edit -> named/authenticated user is allowed, empty/unauthenticated user is still blocked.
	updated, err := mgr.SetPublicEdit(ctx, cl.ID, "alice", true)
	if err != nil || !updated.PublicEdit {
		t.Fatalf("owner SetPublicEdit(true) = (%+v, %v)", updated, err)
	}
	if _, blocked := mgr.CheckBlocked("Stranger", inOps); blocked {
		t.Fatal("stranger should be allowed when PublicEdit=true")
	}
	if _, blocked := mgr.CheckBlocked("", inOps); !blocked {
		t.Fatal("empty/unauthenticated user should remain blocked even when PublicEdit=true")
	}

	// Persists across reload.
	mgr2, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	reloaded, _ := mgr2.ForUser("Alice")
	if reloaded == nil || !reloaded.PublicEdit {
		t.Fatalf("reloaded claim = %+v, want PublicEdit=true", reloaded)
	}
	if _, blocked := mgr2.CheckBlocked("Stranger", inOps); blocked {
		t.Fatal("stranger should remain allowed after reload")
	}

	// Admin disables public edit -> stranger is blocked again.
	locked, err := mgr2.SetPublicEdit(ctx, cl.ID, "admin1", false)
	if err != nil || locked.PublicEdit {
		t.Fatalf("admin SetPublicEdit(false) = (%+v, %v)", locked, err)
	}
	if _, blocked := mgr2.CheckBlocked("Stranger", inOps); !blocked {
		t.Fatal("stranger should be blocked after PublicEdit=false")
	}
}

func TestNoClaimStarterAreaProtection(t *testing.T) {
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "claims-noclaim.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.Close() }()

	mgr, err := New(ctx, st)
	if err != nil {
		t.Fatal(err)
	}
	sb, _, _, _, ok := coord.StarterBoundsForTag("welcome", 1024)
	if !ok {
		t.Fatal("StarterBoundsForTag failed")
	}
	mgr.SetNoClaimBounds(sb)

	// Inside starter area rejected.
	if _, err := mgr.Create(ctx, "Alice", sb.MinX, sb.MinY, sb.MinX+10, sb.MinY+10); !errors.Is(err, ErrProtectedArea) {
		t.Fatalf("inside starter area got err=%v, want ErrProtectedArea", err)
	}
	// Partially overlapping edge rejected.
	if _, err := mgr.Create(ctx, "Alice", sb.MaxX, sb.MaxY, sb.MaxX+50, sb.MaxY+50); !errors.Is(err, ErrProtectedArea) {
		t.Fatalf("overlapping starter area got err=%v, want ErrProtectedArea", err)
	}

	// Edge-adjacent outside starter area succeeds.
	cl, err := mgr.Create(ctx, "Alice", sb.MaxX+1, sb.MinY, sb.MaxX+100, sb.MinY+99)
	if err != nil {
		t.Fatalf("adjacent outside starter area failed: %v", err)
	}

	// Replace onto starter area is rejected without removing Alice's existing claim.
	if _, err := mgr.Replace(ctx, "Alice", sb.MinX-10, sb.MinY-10, sb.MinX, sb.MinY); !errors.Is(err, ErrProtectedArea) {
		t.Fatalf("replace overlapping starter area got err=%v, want ErrProtectedArea", err)
	}
	owned, _ := mgr.ForUser("Alice")
	if owned == nil || owned.ID != cl.ID {
		t.Fatalf("existing claim lost after rejected Replace: %+v", owned)
	}
}
