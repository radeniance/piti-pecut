package db

import (
	"context"
	"time"

	"github.com/radeniance/piti-pecut/backend/internal/domain"
)

// Store defines the persistence contract for PiNiance Brain.
// Implemented by PostgresStore (Supabase) and MemoryStore (tests / local dev).
type Store interface {
	Close()

	// Settings & presence
	GetSettings(ctx context.Context) (domain.UserSettings, error)
	UpdatePresence(ctx context.Context, state domain.PresenceState) (domain.UserSettings, error)
	SetMuted(ctx context.Context, muted bool) (domain.UserSettings, error)
	SetQuietHours(ctx context.Context, startHHMM, endHHMM string) (domain.UserSettings, error)
	SetLaptopOnline(ctx context.Context, online bool) (domain.UserSettings, error)
	UpdateVoicePersona(ctx context.Context, voiceName, personaPrompt string) (domain.UserSettings, error)

	// OAuth tokens
	SaveOAuthToken(ctx context.Context, token domain.OAuthToken) error
	GetOAuthToken(ctx context.Context, provider string) (*domain.OAuthToken, error)

	// Tracked items
	UpsertTrackedItem(ctx context.Context, item domain.TrackedItem) (domain.TrackedItem, bool, error)
	GetTrackedItem(ctx context.Context, id int64) (*domain.TrackedItem, error)
	ListTrackedItems(ctx context.Context, limit int) ([]domain.TrackedItem, error)
	ListDueItems(ctx context.Context, now time.Time) ([]domain.TrackedItem, error)
	FindActiveMeetingForHome(ctx context.Context) (*domain.TrackedItem, error)
	UpdateTrackedItem(ctx context.Context, item domain.TrackedItem) error

	// Draft replies (mandatory send confirmation gate)
	CreateDraftReply(ctx context.Context, draft domain.DraftReply) (domain.DraftReply, error)
	GetDraftReply(ctx context.Context, id int64) (*domain.DraftReply, error)
	ListDraftReplies(ctx context.Context, limit int) ([]domain.DraftReply, error)
	UpdateDraftReply(ctx context.Context, draft domain.DraftReply) error

	// Audit logs
	AppendLog(ctx context.Context, itemID *int64, action string, details any) error
	ListLogs(ctx context.Context, limit int) ([]domain.EscalationLog, error)

	// Hermes-Lite 2-Tier Memory (bounded Core + unlimited searchable Archive)
	UpsertMemory(ctx context.Context, mem domain.UserMemory) (domain.UserMemory, error)
	ListMemories(ctx context.Context, tier string, limit int) ([]domain.UserMemory, error)
	SearchMemories(ctx context.Context, query string, limit int) ([]domain.UserMemory, error)
	DeleteMemory(ctx context.Context, id int64) error
	CountMemories(ctx context.Context) (coreCount int, archiveCount int, err error)
}
