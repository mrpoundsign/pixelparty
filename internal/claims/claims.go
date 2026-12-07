package claims

import (
	"context"
	"errors"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/mrpoundsign/pixelparty/internal/coord"
	"github.com/mrpoundsign/pixelparty/internal/store"
	"github.com/mrpoundsign/pixelparty/internal/world"
)

const (
	RoleOwner  = "owner"
	RoleAdmin  = "admin"
	RoleEditor = "editor"

	MaxMembersPerClaim = 64
)

var (
	ErrInvalidUsername = errors.New("invalid username")
	ErrInvalidBounds   = errors.New("claim coordinates outside world bounds")
	ErrClaimTooLarge   = errors.New("claim exceeds maximum size of 512x512")
	ErrForbidden       = errors.New("insufficient claim permissions")
	ErrInvalidRole     = errors.New("role must be admin or editor")
	ErrInvalidMember   = errors.New("cannot assign claim owner as a collaborator")
	ErrMemberNotFound  = errors.New("claim member not found")
	ErrTooManyMembers  = errors.New("claim member limit reached")
	ErrProtectedArea   = errors.New("cannot claim inside the starter area")
)

type Member struct {
	UserKey  string
	Username string
	Role     string
}

type Claim struct {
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
	Members    []Member
}

func (c *Claim) RoleFor(userKey string) string {
	if c == nil || userKey == "" {
		return ""
	}
	if c.OwnerKey == userKey {
		return RoleOwner
	}
	for _, m := range c.Members {
		if m.UserKey == userKey {
			return m.Role
		}
	}
	return ""
}

func (c *Claim) CanDraw(userKey string) bool {
	if c == nil || userKey == "" {
		return false
	}
	if c.PublicEdit {
		return true
	}
	r := c.RoleFor(userKey)
	return r == RoleOwner || r == RoleAdmin || r == RoleEditor
}

func (c *Claim) clone() *Claim {
	if c == nil {
		return nil
	}
	cp := *c
	cp.Members = slices.Clone(c.Members)
	return &cp
}

// NormalizeUser strips control characters, enforces the 25-rune display limit,
// and returns the cleaned display name paired with its lowercase lookup key.
func NormalizeUser(raw string) (display, key string) {
	s := strings.TrimSpace(raw)
	var b strings.Builder
	count := 0
	for _, r := range s {
		if unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
		count++
		if count >= 25 {
			break
		}
	}
	display = strings.TrimSpace(b.String())
	key = strings.ToLower(display)
	return display, key
}

// Manager holds active land claims indexed by ID, owner, and 256x256 chunks for lock-free/fast RBAC checks.
type Manager struct {
	store *store.Store

	mu               sync.RWMutex
	nextID           int64
	hasNoClaimBounds bool
	noClaimBounds    coord.Bounds
	byID             map[int64]*Claim
	byOwner          map[string]*Claim
	byChunk          map[coord.ChunkKey][]*Claim
}

// SetNoClaimBounds configures a protected rectangle (such as the starter area)
// where no claims may be created or placed.
func (m *Manager) SetNoClaimBounds(b coord.Bounds) {
	m.mu.Lock()
	m.hasNoClaimBounds = true
	m.noClaimBounds = b
	m.mu.Unlock()
}

// New initializes a Manager from SQLite (if non-nil) and indexes all persisted claims into RAM.
func New(ctx context.Context, st *store.Store) (*Manager, error) {
	m := &Manager{
		store:   st,
		nextID:  1,
		byID:    make(map[int64]*Claim),
		byOwner: make(map[string]*Claim),
		byChunk: make(map[coord.ChunkKey][]*Claim),
	}
	if st == nil {
		return m, nil
	}

	recs, members, err := st.ListAllClaims(ctx)
	if err != nil {
		return nil, err
	}
	memberMap := make(map[int64][]Member)
	for _, mr := range members {
		memberMap[mr.ClaimID] = append(memberMap[mr.ClaimID], Member{
			UserKey:  mr.UserKey,
			Username: mr.Username,
			Role:     mr.Role,
		})
	}
	for _, r := range recs {
		cl := &Claim{
			ID:         r.ID,
			OwnerKey:   r.OwnerKey,
			OwnerName:  r.OwnerName,
			MinX:       r.MinX,
			MinY:       r.MinY,
			MaxX:       r.MaxX,
			MaxY:       r.MaxY,
			PublicEdit: r.PublicEdit,
			CreatedAt:  r.CreatedAt,
			UpdatedAt:  r.UpdatedAt,
			Members:    memberMap[r.ID],
		}
		if r.ID >= m.nextID {
			m.nextID = r.ID + 1
		}
		m.indexClaimLocked(cl)
	}
	return m, nil
}

func (m *Manager) indexClaimLocked(cl *Claim) {
	m.byID[cl.ID] = cl
	m.byOwner[cl.OwnerKey] = cl
	minCX, maxCX := coord.ChunkOf(cl.MinX), coord.ChunkOf(cl.MaxX)
	minCY, maxCY := coord.ChunkOf(cl.MinY), coord.ChunkOf(cl.MaxY)
	for cy := minCY; cy <= maxCY; cy++ {
		for cx := minCX; cx <= maxCX; cx++ {
			ck := coord.ChunkKey{CX: cx, CY: cy}
			m.byChunk[ck] = append(m.byChunk[ck], cl)
		}
	}
}

func (m *Manager) unindexClaimLocked(cl *Claim) {
	delete(m.byID, cl.ID)
	delete(m.byOwner, cl.OwnerKey)
	minCX, maxCX := coord.ChunkOf(cl.MinX), coord.ChunkOf(cl.MaxX)
	minCY, maxCY := coord.ChunkOf(cl.MinY), coord.ChunkOf(cl.MaxY)
	for cy := minCY; cy <= maxCY; cy++ {
		for cx := minCX; cx <= maxCX; cx++ {
			ck := coord.ChunkKey{CX: cx, CY: cy}
			list := m.byChunk[ck]
			for i := 0; i < len(list); i++ {
				if list[i].ID == cl.ID {
					list[i] = list[len(list)-1]
					list[len(list)-1] = nil
					list = list[:len(list)-1]
					break
				}
			}
			if len(list) == 0 {
				delete(m.byChunk, ck)
			} else {
				m.byChunk[ck] = list
			}
		}
	}
}

func rectsOverlap(minAX, minAY, maxAX, maxAY, minBX, minBY, maxBX, maxBY int64) bool {
	return minAX <= maxBX && maxAX >= minBX && minAY <= maxBY && maxAY >= minBY
}

// Create validates bounds (<= 512x512), 1-claim-per-user, and non-overlap, then persists and indexes a new claim.
func (m *Manager) Create(ctx context.Context, rawOwner string, x0, y0, x1, y1 int64) (*Claim, error) {
	return m.create(ctx, rawOwner, x0, y0, x1, y1, false)
}

// Replace atomically creates or replaces the caller's single claim (<= 512x512) without losing their old claim if validation or overlap checks fail.
func (m *Manager) Replace(ctx context.Context, rawOwner string, x0, y0, x1, y1 int64) (*Claim, error) {
	return m.create(ctx, rawOwner, x0, y0, x1, y1, true)
}

func (m *Manager) create(ctx context.Context, rawOwner string, x0, y0, x1, y1 int64, replace bool) (*Claim, error) {
	ownerName, ownerKey := NormalizeUser(rawOwner)
	if ownerKey == "" {
		return nil, ErrInvalidUsername
	}
	if !coord.InWorldBounds(x0) || !coord.InWorldBounds(y0) || !coord.InWorldBounds(x1) || !coord.InWorldBounds(y1) {
		return nil, ErrInvalidBounds
	}

	minX, maxX := x0, x1
	if minX > maxX {
		minX, maxX = maxX, minX
	}
	minY, maxY := y0, y1
	if minY > maxY {
		minY, maxY = maxY, minY
	}

	// Compare unsigned difference before int64 arithmetic to prevent overflow across 64-bit space.
	if uint64(maxX-minX) >= coord.MaxClaimW || uint64(maxY-minY) >= coord.MaxClaimH {
		return nil, ErrClaimTooLarge
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if m.hasNoClaimBounds && rectsOverlap(minX, minY, maxX, maxY, m.noClaimBounds.MinX, m.noClaimBounds.MinY, m.noClaimBounds.MaxX, m.noClaimBounds.MaxY) {
		return nil, ErrProtectedArea
	}

	old, hasOld := m.byOwner[ownerKey]
	if hasOld && !replace {
		return nil, store.ErrAlreadyHasClaim
	}

	minCX, maxCX := coord.ChunkOf(minX), coord.ChunkOf(maxX)
	minCY, maxCY := coord.ChunkOf(minY), coord.ChunkOf(maxY)
	for cy := minCY; cy <= maxCY; cy++ {
		for cx := minCX; cx <= maxCX; cx++ {
			for _, existing := range m.byChunk[coord.ChunkKey{CX: cx, CY: cy}] {
				if replace && existing.OwnerKey == ownerKey {
					continue
				}
				if rectsOverlap(minX, minY, maxX, maxY, existing.MinX, existing.MinY, existing.MaxX, existing.MaxY) {
					return nil, &store.OverlapError{Owner: existing.OwnerName}
				}
			}
		}
	}

	now := time.Now().Unix()
	cl := &Claim{
		OwnerKey:  ownerKey,
		OwnerName: ownerName,
		MinX:      minX,
		MinY:      minY,
		MaxX:      maxX,
		MaxY:      maxY,
		CreatedAt: now,
		UpdatedAt: now,
	}

	if m.store != nil {
		rec := store.ClaimRecord{
			OwnerKey:  ownerKey,
			OwnerName: ownerName,
			MinX:      minX,
			MinY:      minY,
			MaxX:      maxX,
			MaxY:      maxY,
			CreatedAt: now,
			UpdatedAt: now,
		}
		var saved store.ClaimRecord
		var err error
		if replace {
			saved, err = m.store.ReplaceClaim(ctx, rec)
		} else {
			saved, err = m.store.CreateClaim(ctx, rec)
		}
		if err != nil {
			return nil, err
		}
		cl.ID = saved.ID
		cl.CreatedAt = saved.CreatedAt
		cl.UpdatedAt = saved.UpdatedAt
	} else {
		cl.ID = m.nextID
		m.nextID++
	}

	if hasOld {
		m.unindexClaimLocked(old)
	}
	m.indexClaimLocked(cl)
	return cl.clone(), nil
}

// Delete removes a claim; only the claim owner can delete their claim.
func (m *Manager) Delete(ctx context.Context, id int64, rawCaller string) error {
	_, callerKey := NormalizeUser(rawCaller)
	if callerKey == "" {
		return ErrForbidden
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	cl, ok := m.byID[id]
	if !ok {
		return store.ErrClaimNotFound
	}
	if cl.OwnerKey != callerKey {
		return ErrForbidden
	}

	if m.store != nil {
		if err := m.store.DeleteClaim(ctx, id); err != nil {
			return err
		}
	}
	m.unindexClaimLocked(cl)
	return nil
}

// SetPublicEdit toggles whether anyone (not just collaborators) can draw inside a claim.
// Owners and admins may update this setting.
func (m *Manager) SetPublicEdit(ctx context.Context, claimID int64, rawCaller string, publicEdit bool) (*Claim, error) {
	_, callerKey := NormalizeUser(rawCaller)
	if callerKey == "" {
		return nil, ErrForbidden
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	cl, ok := m.byID[claimID]
	if !ok {
		return nil, store.ErrClaimNotFound
	}
	callerRole := cl.RoleFor(callerKey)
	if callerRole != RoleOwner && callerRole != RoleAdmin {
		return nil, ErrForbidden
	}

	now := time.Now().Unix()
	if m.store != nil {
		if err := m.store.UpdateClaimPublicEdit(ctx, claimID, publicEdit, now); err != nil {
			return nil, err
		}
	}
	cl.PublicEdit = publicEdit
	cl.UpdatedAt = now
	return cl.clone(), nil
}

// SetMember grants or updates an RBAC role (admin or editor) on a claim.
// Owners may manage admins and editors; admins may manage editors only.
func (m *Manager) SetMember(ctx context.Context, claimID int64, rawCaller, rawTarget, role string) (*Claim, error) {
	role = strings.ToLower(strings.TrimSpace(role))
	if role != RoleAdmin && role != RoleEditor {
		return nil, ErrInvalidRole
	}
	_, callerKey := NormalizeUser(rawCaller)
	if callerKey == "" {
		return nil, ErrForbidden
	}
	targetName, targetKey := NormalizeUser(rawTarget)
	if targetKey == "" {
		return nil, ErrInvalidUsername
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	cl, ok := m.byID[claimID]
	if !ok {
		return nil, store.ErrClaimNotFound
	}
	if targetKey == cl.OwnerKey {
		return nil, ErrInvalidMember
	}

	callerRole := cl.RoleFor(callerKey)
	if callerRole != RoleOwner && callerRole != RoleAdmin {
		return nil, ErrForbidden
	}
	existingIdx := -1
	for i := range cl.Members {
		if cl.Members[i].UserKey == targetKey {
			existingIdx = i
			break
		}
	}
	if callerRole == RoleAdmin {
		if role != RoleEditor {
			return nil, ErrForbidden
		}
		if existingIdx >= 0 && cl.Members[existingIdx].Role == RoleAdmin {
			return nil, ErrForbidden
		}
	}
	if existingIdx < 0 && len(cl.Members) >= MaxMembersPerClaim {
		return nil, ErrTooManyMembers
	}

	if m.store != nil {
		if err := m.store.UpsertClaimMember(ctx, store.ClaimMemberRecord{
			ClaimID:  claimID,
			UserKey:  targetKey,
			Username: targetName,
			Role:     role,
			AddedBy:  callerKey,
		}); err != nil {
			return nil, err
		}
	}

	entry := Member{UserKey: targetKey, Username: targetName, Role: role}
	if existingIdx >= 0 {
		cl.Members[existingIdx] = entry
	} else {
		cl.Members = append(cl.Members, entry)
	}
	return cl.clone(), nil
}

// RemoveMember removes a collaborator from a claim.
// Owners can remove any member; admins can remove editors or themselves; editors can remove themselves.
func (m *Manager) RemoveMember(ctx context.Context, claimID int64, rawCaller, rawTarget string) (*Claim, error) {
	_, callerKey := NormalizeUser(rawCaller)
	if callerKey == "" {
		return nil, ErrForbidden
	}
	_, targetKey := NormalizeUser(rawTarget)
	if targetKey == "" {
		return nil, ErrInvalidUsername
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	cl, ok := m.byID[claimID]
	if !ok {
		return nil, store.ErrClaimNotFound
	}
	callerRole := cl.RoleFor(callerKey)
	if callerRole == "" {
		return nil, ErrForbidden
	}

	idx := -1
	for i := range cl.Members {
		if cl.Members[i].UserKey == targetKey {
			idx = i
			break
		}
	}

	switch callerRole {
	case RoleOwner:
		// Owner may remove any member.
	case RoleAdmin:
		if targetKey != callerKey {
			if idx >= 0 && cl.Members[idx].Role == RoleAdmin {
				return nil, ErrForbidden
			}
		}
	case RoleEditor:
		if targetKey != callerKey {
			return nil, ErrForbidden
		}
	default:
		return nil, ErrForbidden
	}

	if idx < 0 {
		return nil, ErrMemberNotFound
	}

	if m.store != nil {
		if _, err := m.store.DeleteClaimMember(ctx, claimID, targetKey); err != nil {
			return nil, err
		}
	}
	cl.Members = append(cl.Members[:idx], cl.Members[idx+1:]...)
	return cl.clone(), nil
}

// QueryRect returns all claims overlapping [minX..maxX] x [minY..maxY].
func (m *Manager) QueryRect(minX, minY, maxX, maxY int64) []*Claim {
	if minX > maxX {
		minX, maxX = maxX, minX
	}
	if minY > maxY {
		minY, maxY = maxY, minY
	}

	minCX, maxCX := coord.ChunkOf(minX), coord.ChunkOf(maxX)
	minCY, maxCY := coord.ChunkOf(minY), coord.ChunkOf(maxY)

	m.mu.RLock()
	defer m.mu.RUnlock()

	if len(m.byID) == 0 {
		return nil
	}

	var out []*Claim
	seen := make(map[int64]struct{})
	spanChunks := uint64(maxCX-minCX+1) * uint64(maxCY-minCY+1)
	if maxCX >= minCX && maxCY >= minCY && spanChunks <= 64 {
		for cy := minCY; cy <= maxCY; cy++ {
			for cx := minCX; cx <= maxCX; cx++ {
				for _, cl := range m.byChunk[coord.ChunkKey{CX: cx, CY: cy}] {
					if _, ok := seen[cl.ID]; ok {
						continue
					}
					if rectsOverlap(minX, minY, maxX, maxY, cl.MinX, cl.MinY, cl.MaxX, cl.MaxY) {
						seen[cl.ID] = struct{}{}
						out = append(out, cl.clone())
					}
				}
			}
		}
	} else {
		for _, cl := range m.byID {
			if rectsOverlap(minX, minY, maxX, maxY, cl.MinX, cl.MinY, cl.MaxX, cl.MaxY) {
				out = append(out, cl.clone())
			}
		}
	}

	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out
}

// ForUser returns the user's own claim (if any) and all claims where they hold an RBAC collaborator role.
func (m *Manager) ForUser(rawUser string) (owned *Claim, collaborating []*Claim) {
	_, key := NormalizeUser(rawUser)
	if key == "" {
		return nil, nil
	}

	m.mu.RLock()
	defer m.mu.RUnlock()

	if cl, ok := m.byOwner[key]; ok {
		owned = cl.clone()
	}
	for _, cl := range m.byID {
		if cl.OwnerKey == key {
			continue
		}
		if r := cl.RoleFor(key); r == RoleAdmin || r == RoleEditor {
			collaborating = append(collaborating, cl.clone())
		}
	}
	sort.Slice(collaborating, func(i, j int) bool {
		return collaborating[i].OwnerKey < collaborating[j].OwnerKey
	})
	return owned, collaborating
}

// SearchByOwner performs a case-insensitive type-ahead search by claim owner username,
// ranking prefix matches ahead of substring matches.
func (m *Manager) SearchByOwner(query string, limit int) []*Claim {
	if limit <= 0 {
		limit = 10
	} else if limit > 50 {
		limit = 50
	}
	_, qKey := NormalizeUser(query)

	m.mu.RLock()
	var prefixMatches []*Claim
	var subMatches []*Claim
	for _, cl := range m.byOwner {
		if qKey == "" {
			prefixMatches = append(prefixMatches, cl.clone())
		} else if strings.HasPrefix(cl.OwnerKey, qKey) {
			prefixMatches = append(prefixMatches, cl.clone())
		} else if strings.Contains(cl.OwnerKey, qKey) {
			subMatches = append(subMatches, cl.clone())
		}
	}
	m.mu.RUnlock()

	sort.Slice(prefixMatches, func(i, j int) bool {
		return prefixMatches[i].OwnerKey < prefixMatches[j].OwnerKey
	})
	sort.Slice(subMatches, func(i, j int) bool {
		return subMatches[i].OwnerKey < subMatches[j].OwnerKey
	})

	combined := append(prefixMatches, subMatches...)
	if len(combined) > limit {
		combined = combined[:limit]
	}
	return combined
}

// CheckBlocked reports whether any op falls inside a claim that rawUser is not permitted to draw in.
func (m *Manager) CheckBlocked(rawUser string, ops []world.PixelOp) (blockedOwner string, blocked bool) {
	_, userKey := NormalizeUser(rawUser)

	m.mu.RLock()
	defer m.mu.RUnlock()

	if len(m.byChunk) == 0 {
		return "", false
	}

	var (
		hasCK     bool
		lastCK    coord.ChunkKey
		chunkList []*Claim
	)
	for _, op := range ops {
		ck := coord.ChunkKey{CX: coord.ChunkOf(op.X), CY: coord.ChunkOf(op.Y)}
		if !hasCK || ck != lastCK {
			lastCK = ck
			hasCK = true
			chunkList = m.byChunk[ck]
		}
		for _, cl := range chunkList {
			if op.X >= cl.MinX && op.X <= cl.MaxX && op.Y >= cl.MinY && op.Y <= cl.MaxY {
				if !cl.CanDraw(userKey) {
					return cl.OwnerName, true
				}
			}
		}
	}
	return "", false
}
