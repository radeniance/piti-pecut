package db

import (
	"context"
	"encoding/json"
	"sort"
	"sync"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/domain"
)

// MemoryStore is a concurrency-safe in-memory Store for unit tests and local dev without Supabase.
type MemoryStore struct {
	mu           sync.RWMutex
	settings     domain.UserSettings
	tokens       map[string]domain.OAuthToken
	items        map[int64]domain.TrackedItem
	itemsByExtID map[string]int64
	drafts       map[int64]domain.DraftReply
	logs         []domain.EscalationLog
	nextItemID   int64
	nextDraftID  int64
	nextLogID    int64
}

func NewMemoryStore() *MemoryStore {
	return &MemoryStore{
		settings: domain.UserSettings{
			ID:              1,
			PresenceState:   domain.PresenceAway,
			IsMuted:         false,
			QuietHoursStart: "23:00",
			QuietHoursEnd:   "06:00",
			LaptopOnline:    false,
			VoiceName:       "Puck",
			PersonaPrompt:   "",
			UpdatedAt:       time.Now(),
		},
		tokens:       make(map[string]domain.OAuthToken),
		items:        make(map[int64]domain.TrackedItem),
		itemsByExtID: make(map[string]int64),
		drafts:       make(map[int64]domain.DraftReply),
		nextItemID:   1,
		nextDraftID:  1,
		nextLogID:    1,
	}
}

func (m *MemoryStore) Close() {}

func (m *MemoryStore) GetSettings(_ context.Context) (domain.UserSettings, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.settings, nil
}

func (m *MemoryStore) UpdatePresence(_ context.Context, state domain.PresenceState) (domain.UserSettings, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings.PresenceState = state
	m.settings.UpdatedAt = time.Now()
	return m.settings, nil
}

func (m *MemoryStore) SetMuted(_ context.Context, muted bool) (domain.UserSettings, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings.IsMuted = muted
	m.settings.UpdatedAt = time.Now()
	return m.settings, nil
}

func (m *MemoryStore) SetQuietHours(_ context.Context, startHHMM, endHHMM string) (domain.UserSettings, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings.QuietHoursStart = startHHMM
	m.settings.QuietHoursEnd = endHHMM
	m.settings.UpdatedAt = time.Now()
	return m.settings, nil
}

func (m *MemoryStore) SetLaptopOnline(_ context.Context, online bool) (domain.UserSettings, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.settings.LaptopOnline = online
	m.settings.UpdatedAt = time.Now()
	return m.settings, nil
}

func (m *MemoryStore) UpdateVoicePersona(_ context.Context, voiceName, personaPrompt string) (domain.UserSettings, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if voiceName != "" {
		m.settings.VoiceName = voiceName
	}
	m.settings.PersonaPrompt = personaPrompt
	m.settings.UpdatedAt = time.Now()
	return m.settings, nil
}

func (m *MemoryStore) SaveOAuthToken(_ context.Context, token domain.OAuthToken) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if existing, ok := m.tokens[token.Provider]; ok && token.RefreshToken == "" {
		token.RefreshToken = existing.RefreshToken
	}
	token.UpdatedAt = time.Now()
	m.tokens[token.Provider] = token
	return nil
}

func (m *MemoryStore) GetOAuthToken(_ context.Context, provider string) (*domain.OAuthToken, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	tok, ok := m.tokens[provider]
	if !ok {
		return nil, nil
	}
	cp := tok
	return &cp, nil
}

func (m *MemoryStore) UpsertTrackedItem(_ context.Context, item domain.TrackedItem) (domain.TrackedItem, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	now := time.Now()
	if id, ok := m.itemsByExtID[item.ExternalID]; ok {
		existing := m.items[id]
		existing.Title = item.Title
		existing.Summary = item.Summary
		if item.MeetingURL != "" {
			existing.MeetingURL = item.MeetingURL
		}
		if item.EventTime != nil {
			existing.EventTime = item.EventTime
		}
		existing.IsEmergency = existing.IsEmergency || item.IsEmergency
		existing.UpdatedAt = now
		m.items[id] = existing
		return existing, false, nil
	}

	item.ID = m.nextItemID
	m.nextItemID++
	if item.Status == "" {
		item.Status = domain.StatusPending
	}
	if item.NextNotifAt.IsZero() {
		item.NextNotifAt = now
	}
	item.CreatedAt = now
	item.UpdatedAt = now
	m.items[item.ID] = item
	m.itemsByExtID[item.ExternalID] = item.ID
	return item, true, nil
}

func (m *MemoryStore) GetTrackedItem(_ context.Context, id int64) (*domain.TrackedItem, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	item, ok := m.items[id]
	if !ok {
		return nil, nil
	}
	cp := item
	return &cp, nil
}

func (m *MemoryStore) ListTrackedItems(_ context.Context, limit int) ([]domain.TrackedItem, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if limit <= 0 {
		limit = 50
	}
	out := make([]domain.TrackedItem, 0, len(m.items))
	for _, it := range m.items {
		out = append(out, it)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *MemoryStore) ListDueItems(_ context.Context, now time.Time) ([]domain.TrackedItem, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []domain.TrackedItem
	for _, it := range m.items {
		if (it.Status == domain.StatusPending || it.Status == domain.StatusNotifying) && !it.NextNotifAt.After(now) {
			out = append(out, it)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Tier != out[j].Tier {
			return out[i].Tier > out[j].Tier
		}
		return out[i].NextNotifAt.Before(out[j].NextNotifAt)
	})
	return out, nil
}

func (m *MemoryStore) FindActiveMeetingForHome(_ context.Context) (*domain.TrackedItem, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var candidates []domain.TrackedItem
	for _, it := range m.items {
		if it.MeetingURL != "" && (it.Status == domain.StatusOTW || it.Status == domain.StatusConfirmed || it.Status == domain.StatusNotifying) {
			candidates = append(candidates, it)
		}
	}
	if len(candidates) == 0 {
		return nil, nil
	}
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].Status == domain.StatusOTW && candidates[j].Status != domain.StatusOTW {
			return true
		}
		if candidates[j].Status == domain.StatusOTW && candidates[i].Status != domain.StatusOTW {
			return false
		}
		if candidates[i].EventTime != nil && candidates[j].EventTime != nil {
			return candidates[i].EventTime.Before(*candidates[j].EventTime)
		}
		return candidates[i].ID < candidates[j].ID
	})
	cp := candidates[0]
	return &cp, nil
}

func (m *MemoryStore) UpdateTrackedItem(_ context.Context, item domain.TrackedItem) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	item.UpdatedAt = time.Now()
	m.items[item.ID] = item
	return nil
}

func (m *MemoryStore) CreateDraftReply(_ context.Context, draft domain.DraftReply) (domain.DraftReply, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	now := time.Now()
	draft.ID = m.nextDraftID
	m.nextDraftID++
	if draft.Status == "" {
		draft.Status = domain.DraftPendingConfirm
	}
	draft.CreatedAt = now
	draft.UpdatedAt = now
	m.drafts[draft.ID] = draft
	return draft, nil
}

func (m *MemoryStore) GetDraftReply(_ context.Context, id int64) (*domain.DraftReply, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	d, ok := m.drafts[id]
	if !ok {
		return nil, nil
	}
	cp := d
	return &cp, nil
}

func (m *MemoryStore) ListDraftReplies(_ context.Context, limit int) ([]domain.DraftReply, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if limit <= 0 {
		limit = 30
	}
	out := make([]domain.DraftReply, 0, len(m.drafts))
	for _, d := range m.drafts {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].CreatedAt.After(out[j].CreatedAt)
	})
	if len(out) > limit {
		out = out[:limit]
	}
	return out, nil
}

func (m *MemoryStore) UpdateDraftReply(_ context.Context, draft domain.DraftReply) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	draft.UpdatedAt = time.Now()
	m.drafts[draft.ID] = draft
	return nil
}

func (m *MemoryStore) AppendLog(_ context.Context, itemID *int64, action string, details any) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	raw, err := json.Marshal(details)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		raw = []byte("{}")
	}
	m.logs = append(m.logs, domain.EscalationLog{
		ID:            m.nextLogID,
		TrackedItemID: itemID,
		Action:        action,
		Details:       raw,
		CreatedAt:     time.Now(),
	})
	m.nextLogID++
	return nil
}

func (m *MemoryStore) ListLogs(_ context.Context, limit int) ([]domain.EscalationLog, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if limit <= 0 {
		limit = 50
	}
	n := len(m.logs)
	out := make([]domain.EscalationLog, 0, min(n, limit))
	for i := n - 1; i >= 0 && len(out) < limit; i-- {
		out = append(out, m.logs[i])
	}
	return out, nil
}
