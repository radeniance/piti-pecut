package db

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/radeniance/piti-pecut/backend/internal/domain"
)

//go:embed migrations/001_init.sql
var initMigrationSQL string

//go:embed migrations/002_persona_settings.sql
var personaMigrationSQL string

//go:embed migrations/003_hermes_memory.sql
var hermesMemoryMigrationSQL string

const maxCoreMemories = 35

// PostgresStore persists PiNiance Brain state to Supabase PostgreSQL via pgxpool.
type PostgresStore struct {
	pool *pgxpool.Pool
}

// NewPostgresStore connects to PostgreSQL and applies the idempotent schema migration.
func NewPostgresStore(ctx context.Context, databaseURL string) (*PostgresStore, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, fmt.Errorf("parse database url: %w", err)
	}
	// Keep pool compact for Supabase Free Tier session/transaction poolers.
	cfg.MaxConns = 8
	cfg.MinConns = 1
	cfg.MaxConnLifetime = 30 * time.Minute
	cfg.MaxConnIdleTime = 5 * time.Minute

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("connect postgres: %w", err)
	}

	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}

	if _, err := pool.Exec(ctx, initMigrationSQL); err != nil {
		pool.Close()
		return nil, fmt.Errorf("apply initial migration: %w", err)
	}
	if _, err := pool.Exec(ctx, personaMigrationSQL); err != nil {
		pool.Close()
		return nil, fmt.Errorf("apply persona migration: %w", err)
	}
	if _, err := pool.Exec(ctx, hermesMemoryMigrationSQL); err != nil {
		pool.Close()
		return nil, fmt.Errorf("apply hermes memory migration: %w", err)
	}

	return &PostgresStore{pool: pool}, nil
}

func (s *PostgresStore) Close() {
	if s.pool != nil {
		s.pool.Close()
	}
}

func (s *PostgresStore) GetSettings(ctx context.Context) (domain.UserSettings, error) {
	var out domain.UserSettings
	err := s.pool.QueryRow(ctx, `
		SELECT id, presence_state, is_muted, quiet_hours_start, quiet_hours_end, laptop_online, voice_name, persona_prompt, updated_at
		FROM user_settings
		WHERE id = 1
	`).Scan(
		&out.ID, &out.PresenceState, &out.IsMuted,
		&out.QuietHoursStart, &out.QuietHoursEnd, &out.LaptopOnline,
		&out.VoiceName, &out.PersonaPrompt, &out.UpdatedAt,
	)
	return out, err
}

func (s *PostgresStore) UpdatePresence(ctx context.Context, state domain.PresenceState) (domain.UserSettings, error) {
	var out domain.UserSettings
	err := s.pool.QueryRow(ctx, `
		UPDATE user_settings
		SET presence_state = $1, updated_at = NOW()
		WHERE id = 1
		RETURNING id, presence_state, is_muted, quiet_hours_start, quiet_hours_end, laptop_online, voice_name, persona_prompt, updated_at
	`, state).Scan(
		&out.ID, &out.PresenceState, &out.IsMuted,
		&out.QuietHoursStart, &out.QuietHoursEnd, &out.LaptopOnline,
		&out.VoiceName, &out.PersonaPrompt, &out.UpdatedAt,
	)
	return out, err
}

func (s *PostgresStore) SetMuted(ctx context.Context, muted bool) (domain.UserSettings, error) {
	var out domain.UserSettings
	err := s.pool.QueryRow(ctx, `
		UPDATE user_settings
		SET is_muted = $1, updated_at = NOW()
		WHERE id = 1
		RETURNING id, presence_state, is_muted, quiet_hours_start, quiet_hours_end, laptop_online, voice_name, persona_prompt, updated_at
	`, muted).Scan(
		&out.ID, &out.PresenceState, &out.IsMuted,
		&out.QuietHoursStart, &out.QuietHoursEnd, &out.LaptopOnline,
		&out.VoiceName, &out.PersonaPrompt, &out.UpdatedAt,
	)
	return out, err
}

func (s *PostgresStore) SetQuietHours(ctx context.Context, startHHMM, endHHMM string) (domain.UserSettings, error) {
	var out domain.UserSettings
	err := s.pool.QueryRow(ctx, `
		UPDATE user_settings
		SET quiet_hours_start = $1, quiet_hours_end = $2, updated_at = NOW()
		WHERE id = 1
		RETURNING id, presence_state, is_muted, quiet_hours_start, quiet_hours_end, laptop_online, voice_name, persona_prompt, updated_at
	`, startHHMM, endHHMM).Scan(
		&out.ID, &out.PresenceState, &out.IsMuted,
		&out.QuietHoursStart, &out.QuietHoursEnd, &out.LaptopOnline,
		&out.VoiceName, &out.PersonaPrompt, &out.UpdatedAt,
	)
	return out, err
}

func (s *PostgresStore) SetLaptopOnline(ctx context.Context, online bool) (domain.UserSettings, error) {
	var out domain.UserSettings
	err := s.pool.QueryRow(ctx, `
		UPDATE user_settings
		SET laptop_online = $1, updated_at = NOW()
		WHERE id = 1
		RETURNING id, presence_state, is_muted, quiet_hours_start, quiet_hours_end, laptop_online, voice_name, persona_prompt, updated_at
	`, online).Scan(
		&out.ID, &out.PresenceState, &out.IsMuted,
		&out.QuietHoursStart, &out.QuietHoursEnd, &out.LaptopOnline,
		&out.VoiceName, &out.PersonaPrompt, &out.UpdatedAt,
	)
	return out, err
}

func (s *PostgresStore) UpdateVoicePersona(ctx context.Context, voiceName, personaPrompt string) (domain.UserSettings, error) {
	var out domain.UserSettings
	err := s.pool.QueryRow(ctx, `
		UPDATE user_settings
		SET voice_name = $1, persona_prompt = $2, updated_at = NOW()
		WHERE id = 1
		RETURNING id, presence_state, is_muted, quiet_hours_start, quiet_hours_end, laptop_online, voice_name, persona_prompt, updated_at
	`, voiceName, personaPrompt).Scan(
		&out.ID, &out.PresenceState, &out.IsMuted,
		&out.QuietHoursStart, &out.QuietHoursEnd, &out.LaptopOnline,
		&out.VoiceName, &out.PersonaPrompt, &out.UpdatedAt,
	)
	return out, err
}

func (s *PostgresStore) SaveOAuthToken(ctx context.Context, token domain.OAuthToken) error {
	_, err := s.pool.Exec(ctx, `
		INSERT INTO oauth_tokens (provider, access_token, refresh_token, token_type, expiry, updated_at)
		VALUES ($1, $2, $3, $4, $5, NOW())
		ON CONFLICT (provider) DO UPDATE SET
			access_token = EXCLUDED.access_token,
			refresh_token = CASE WHEN EXCLUDED.refresh_token <> '' THEN EXCLUDED.refresh_token ELSE oauth_tokens.refresh_token END,
			token_type = EXCLUDED.token_type,
			expiry = EXCLUDED.expiry,
			updated_at = NOW()
	`, token.Provider, token.AccessToken, token.RefreshToken, token.TokenType, token.Expiry)
	return err
}

func (s *PostgresStore) GetOAuthToken(ctx context.Context, provider string) (*domain.OAuthToken, error) {
	var tok domain.OAuthToken
	err := s.pool.QueryRow(ctx, `
		SELECT provider, access_token, refresh_token, token_type, expiry, updated_at
		FROM oauth_tokens
		WHERE provider = $1
	`, provider).Scan(&tok.Provider, &tok.AccessToken, &tok.RefreshToken, &tok.TokenType, &tok.Expiry, &tok.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &tok, nil
}

func (s *PostgresStore) UpsertTrackedItem(ctx context.Context, item domain.TrackedItem) (domain.TrackedItem, bool, error) {
	if item.Status == "" {
		item.Status = domain.StatusPending
	}
	if item.NextNotifAt.IsZero() {
		item.NextNotifAt = time.Now()
	}

	var out domain.TrackedItem
	var inserted bool
	err := s.pool.QueryRow(ctx, `
		INSERT INTO tracked_items (
			source, external_id, thread_id, title, summary, meeting_url, sender_email,
			event_time, tier, is_emergency, status, notif_count, next_notif_at
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
		ON CONFLICT (external_id) DO UPDATE SET
			title = EXCLUDED.title,
			summary = EXCLUDED.summary,
			meeting_url = CASE WHEN EXCLUDED.meeting_url <> '' THEN EXCLUDED.meeting_url ELSE tracked_items.meeting_url END,
			event_time = COALESCE(EXCLUDED.event_time, tracked_items.event_time),
			is_emergency = tracked_items.is_emergency OR EXCLUDED.is_emergency,
			updated_at = NOW()
		RETURNING
			id, source, external_id, thread_id, title, summary, meeting_url, sender_email,
			event_time, tier, is_emergency, status, notif_count, next_notif_at,
			call_attempts, call_answered, last_call_at, created_at, updated_at,
			(xmax = 0) AS inserted
	`,
		item.Source, item.ExternalID, item.ThreadID, item.Title, item.Summary,
		item.MeetingURL, item.SenderEmail, item.EventTime, item.Tier,
		item.IsEmergency, item.Status, item.NotifCount, item.NextNotifAt,
	).Scan(
		&out.ID, &out.Source, &out.ExternalID, &out.ThreadID, &out.Title, &out.Summary,
		&out.MeetingURL, &out.SenderEmail, &out.EventTime, &out.Tier, &out.IsEmergency,
		&out.Status, &out.NotifCount, &out.NextNotifAt, &out.CallAttempts,
		&out.CallAnswered, &out.LastCallAt, &out.CreatedAt, &out.UpdatedAt, &inserted,
	)
	return out, inserted, err
}

func (s *PostgresStore) GetTrackedItem(ctx context.Context, id int64) (*domain.TrackedItem, error) {
	var out domain.TrackedItem
	err := s.pool.QueryRow(ctx, `
		SELECT id, source, external_id, thread_id, title, summary, meeting_url, sender_email,
		       event_time, tier, is_emergency, status, notif_count, next_notif_at,
		       call_attempts, call_answered, last_call_at, created_at, updated_at
		FROM tracked_items
		WHERE id = $1
	`, id).Scan(
		&out.ID, &out.Source, &out.ExternalID, &out.ThreadID, &out.Title, &out.Summary,
		&out.MeetingURL, &out.SenderEmail, &out.EventTime, &out.Tier, &out.IsEmergency,
		&out.Status, &out.NotifCount, &out.NextNotifAt, &out.CallAttempts,
		&out.CallAnswered, &out.LastCallAt, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *PostgresStore) ListTrackedItems(ctx context.Context, limit int) ([]domain.TrackedItem, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, source, external_id, thread_id, title, summary, meeting_url, sender_email,
		       event_time, tier, is_emergency, status, notif_count, next_notif_at,
		       call_attempts, call_answered, last_call_at, created_at, updated_at
		FROM tracked_items
		ORDER BY created_at DESC
		LIMIT $1
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanTrackedItems(rows)
}

func (s *PostgresStore) ListDueItems(ctx context.Context, now time.Time) ([]domain.TrackedItem, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, source, external_id, thread_id, title, summary, meeting_url, sender_email,
		       event_time, tier, is_emergency, status, notif_count, next_notif_at,
		       call_attempts, call_answered, last_call_at, created_at, updated_at
		FROM tracked_items
		WHERE status IN ('PENDING', 'NOTIFYING') AND next_notif_at <= $1
		ORDER BY tier DESC, next_notif_at ASC
	`, now)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanTrackedItems(rows)
}

func (s *PostgresStore) FindActiveMeetingForHome(ctx context.Context) (*domain.TrackedItem, error) {
	var out domain.TrackedItem
	err := s.pool.QueryRow(ctx, `
		SELECT id, source, external_id, thread_id, title, summary, meeting_url, sender_email,
		       event_time, tier, is_emergency, status, notif_count, next_notif_at,
		       call_attempts, call_answered, last_call_at, created_at, updated_at
		FROM tracked_items
		WHERE status IN ('OTW', 'CONFIRMED', 'NOTIFYING') AND meeting_url <> ''
		ORDER BY CASE WHEN status = 'OTW' THEN 0 ELSE 1 END, event_time ASC NULLS LAST
		LIMIT 1
	`).Scan(
		&out.ID, &out.Source, &out.ExternalID, &out.ThreadID, &out.Title, &out.Summary,
		&out.MeetingURL, &out.SenderEmail, &out.EventTime, &out.Tier, &out.IsEmergency,
		&out.Status, &out.NotifCount, &out.NextNotifAt, &out.CallAttempts,
		&out.CallAnswered, &out.LastCallAt, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *PostgresStore) UpdateTrackedItem(ctx context.Context, item domain.TrackedItem) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE tracked_items
		SET status = $2,
		    notif_count = $3,
		    next_notif_at = $4,
		    call_attempts = $5,
		    call_answered = $6,
		    last_call_at = $7,
		    updated_at = NOW()
		WHERE id = $1
	`, item.ID, item.Status, item.NotifCount, item.NextNotifAt, item.CallAttempts, item.CallAnswered, item.LastCallAt)
	return err
}

func (s *PostgresStore) CreateDraftReply(ctx context.Context, draft domain.DraftReply) (domain.DraftReply, error) {
	if draft.Status == "" {
		draft.Status = domain.DraftPendingConfirm
	}
	var out domain.DraftReply
	err := s.pool.QueryRow(ctx, `
		INSERT INTO draft_replies (
			tracked_item_id, channel, recipient_email, subject, thread_id,
			tone, user_instruction, draft_body, status, external_draft_id
		) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
		RETURNING id, tracked_item_id, channel, recipient_email, subject, thread_id,
		          tone, user_instruction, draft_body, status, external_draft_id, created_at, updated_at
	`,
		draft.TrackedItemID, draft.Channel, draft.RecipientEmail, draft.Subject, draft.ThreadID,
		draft.Tone, draft.UserInstruction, draft.DraftBody, draft.Status, draft.ExternalDraftID,
	).Scan(
		&out.ID, &out.TrackedItemID, &out.Channel, &out.RecipientEmail, &out.Subject, &out.ThreadID,
		&out.Tone, &out.UserInstruction, &out.DraftBody, &out.Status, &out.ExternalDraftID,
		&out.CreatedAt, &out.UpdatedAt,
	)
	return out, err
}

func (s *PostgresStore) GetDraftReply(ctx context.Context, id int64) (*domain.DraftReply, error) {
	var out domain.DraftReply
	err := s.pool.QueryRow(ctx, `
		SELECT id, tracked_item_id, channel, recipient_email, subject, thread_id,
		       tone, user_instruction, draft_body, status, external_draft_id, created_at, updated_at
		FROM draft_replies
		WHERE id = $1
	`, id).Scan(
		&out.ID, &out.TrackedItemID, &out.Channel, &out.RecipientEmail, &out.Subject, &out.ThreadID,
		&out.Tone, &out.UserInstruction, &out.DraftBody, &out.Status, &out.ExternalDraftID,
		&out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *PostgresStore) ListDraftReplies(ctx context.Context, limit int) ([]domain.DraftReply, error) {
	if limit <= 0 {
		limit = 30
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, tracked_item_id, channel, recipient_email, subject, thread_id,
		       tone, user_instruction, draft_body, status, external_draft_id, created_at, updated_at
		FROM draft_replies
		ORDER BY created_at DESC
		LIMIT $1
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []domain.DraftReply
	for rows.Next() {
		var d domain.DraftReply
		if err := rows.Scan(
			&d.ID, &d.TrackedItemID, &d.Channel, &d.RecipientEmail, &d.Subject, &d.ThreadID,
			&d.Tone, &d.UserInstruction, &d.DraftBody, &d.Status, &d.ExternalDraftID,
			&d.CreatedAt, &d.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *PostgresStore) UpdateDraftReply(ctx context.Context, draft domain.DraftReply) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE draft_replies
		SET draft_body = $2, status = $3, external_draft_id = $4, updated_at = NOW()
		WHERE id = $1
	`, draft.ID, draft.DraftBody, draft.Status, draft.ExternalDraftID)
	return err
}

func (s *PostgresStore) AppendLog(ctx context.Context, itemID *int64, action string, details any) error {
	raw, err := json.Marshal(details)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		raw = []byte("{}")
	}
	_, err = s.pool.Exec(ctx, `
		INSERT INTO escalation_logs (tracked_item_id, action, details)
		VALUES ($1, $2, $3::jsonb)
	`, itemID, action, string(raw))
	return err
}

func (s *PostgresStore) ListLogs(ctx context.Context, limit int) ([]domain.EscalationLog, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, tracked_item_id, action, details, created_at
		FROM escalation_logs
		ORDER BY created_at DESC
		LIMIT $1
	`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []domain.EscalationLog
	for rows.Next() {
		var l domain.EscalationLog
		if err := rows.Scan(&l.ID, &l.TrackedItemID, &l.Action, &l.Details, &l.CreatedAt); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func (s *PostgresStore) UpsertMemory(ctx context.Context, mem domain.UserMemory) (domain.UserMemory, error) {
	if mem.Tier == "" {
		mem.Tier = domain.MemoryTierCore
	}
	if mem.Category == "" {
		mem.Category = domain.MemoryCategoryFact
	}
	if mem.Confidence <= 0 || mem.Confidence > 100 {
		mem.Confidence = 80
	}

	var out domain.UserMemory
	err := s.pool.QueryRow(ctx, `
		INSERT INTO user_memories (key, tier, category, content, confidence, use_count, updated_at)
		VALUES ($1, $2, $3, $4, $5, 1, NOW())
		ON CONFLICT (key) DO UPDATE SET
			tier       = EXCLUDED.tier,
			category   = EXCLUDED.category,
			content    = EXCLUDED.content,
			confidence = GREATEST(user_memories.confidence, EXCLUDED.confidence),
			use_count  = user_memories.use_count + 1,
			updated_at = NOW()
		RETURNING id, key, tier, category, content, confidence, use_count, created_at, updated_at
	`, mem.Key, mem.Tier, mem.Category, mem.Content, mem.Confidence).Scan(
		&out.ID, &out.Key, &out.Tier, &out.Category, &out.Content,
		&out.Confidence, &out.UseCount, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		return out, err
	}

	// Keep Layer 1 Core bounded (<= maxCoreMemories) by demoting least-used oldest entries to unlimited Archive.
	if out.Tier == domain.MemoryTierCore {
		_, _ = s.pool.Exec(ctx, `
			UPDATE user_memories
			SET tier = 'archive', updated_at = NOW()
			WHERE id IN (
				SELECT id FROM user_memories
				WHERE tier = 'core'
				ORDER BY use_count DESC, updated_at DESC
				OFFSET $1
			)
		`, maxCoreMemories)
	}
	return out, nil
}

func (s *PostgresStore) ListMemories(ctx context.Context, tier string, limit int) ([]domain.UserMemory, error) {
	if limit <= 0 {
		limit = 50
	}
	var rows pgx.Rows
	var err error
	if tier == "core" || tier == "archive" {
		rows, err = s.pool.Query(ctx, `
			SELECT id, key, tier, category, content, confidence, use_count, created_at, updated_at
			FROM user_memories
			WHERE tier = $1
			ORDER BY use_count DESC, updated_at DESC
			LIMIT $2
		`, tier, limit)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT id, key, tier, category, content, confidence, use_count, created_at, updated_at
			FROM user_memories
			ORDER BY CASE WHEN tier = 'core' THEN 0 ELSE 1 END, use_count DESC, updated_at DESC
			LIMIT $1
		`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMemories(rows)
}

func (s *PostgresStore) SearchMemories(ctx context.Context, query string, limit int) ([]domain.UserMemory, error) {
	if limit <= 0 {
		limit = 8
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id, key, tier, category, content, confidence, use_count, created_at, updated_at
		FROM user_memories
		WHERE search_tsv @@ plainto_tsquery('simple', $1)
		   OR key ILIKE '%' || $1 || '%'
		   OR content ILIKE '%' || $1 || '%'
		ORDER BY ts_rank(search_tsv, plainto_tsquery('simple', $1)) DESC, use_count DESC, updated_at DESC
		LIMIT $2
	`, query, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanMemories(rows)
}

func (s *PostgresStore) DeleteMemory(ctx context.Context, id int64) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM user_memories WHERE id = $1`, id)
	return err
}

func (s *PostgresStore) CountMemories(ctx context.Context) (int, int, error) {
	var coreCount, archiveCount int
	err := s.pool.QueryRow(ctx, `
		SELECT
			COALESCE(SUM(CASE WHEN tier = 'core' THEN 1 ELSE 0 END), 0),
			COALESCE(SUM(CASE WHEN tier = 'archive' THEN 1 ELSE 0 END), 0)
		FROM user_memories
	`).Scan(&coreCount, &archiveCount)
	return coreCount, archiveCount, err
}

func scanMemories(rows pgx.Rows) ([]domain.UserMemory, error) {
	var out []domain.UserMemory
	for rows.Next() {
		var m domain.UserMemory
		if err := rows.Scan(
			&m.ID, &m.Key, &m.Tier, &m.Category, &m.Content,
			&m.Confidence, &m.UseCount, &m.CreatedAt, &m.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func scanTrackedItems(rows pgx.Rows) ([]domain.TrackedItem, error) {
	var out []domain.TrackedItem
	for rows.Next() {
		var item domain.TrackedItem
		if err := rows.Scan(
			&item.ID, &item.Source, &item.ExternalID, &item.ThreadID, &item.Title, &item.Summary,
			&item.MeetingURL, &item.SenderEmail, &item.EventTime, &item.Tier, &item.IsEmergency,
			&item.Status, &item.NotifCount, &item.NextNotifAt, &item.CallAttempts,
			&item.CallAnswered, &item.LastCallAt, &item.CreatedAt, &item.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}
