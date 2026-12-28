-- ============================================================================
-- PiNiance (Pecut Piti) — Initial Supabase PostgreSQL Schema
-- Follows Supabase Postgres Best Practices:
--   * bigint GENERATED ALWAYS AS IDENTITY primary keys (zero UUIDv4 fragmentation)
--   * timestamptz everywhere
--   * Partial indexes tuned to active escalation queries
--   * Row Level Security (RLS) enabled on all tables to block anon PostgREST access
-- ============================================================================

CREATE TABLE IF NOT EXISTS user_settings (
    id                BIGINT PRIMARY KEY CHECK (id = 1),
    presence_state    TEXT NOT NULL DEFAULT 'AWAY' CHECK (presence_state IN ('AWAY', 'OTW', 'HOME')),
    is_muted          BOOLEAN NOT NULL DEFAULT FALSE,
    quiet_hours_start TEXT NOT NULL DEFAULT '23:00',
    quiet_hours_end   TEXT NOT NULL DEFAULT '06:00',
    laptop_online     BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO user_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS oauth_tokens (
    provider      TEXT PRIMARY KEY,
    access_token  TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    token_type    TEXT NOT NULL DEFAULT 'Bearer',
    expiry        TIMESTAMPTZ NOT NULL,
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tracked_items (
    id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    source         TEXT NOT NULL CHECK (source IN ('calendar', 'gmail', 'whatsapp')),
    external_id    TEXT NOT NULL UNIQUE,
    thread_id      TEXT NOT NULL DEFAULT '',
    title          TEXT NOT NULL,
    summary        TEXT NOT NULL DEFAULT '',
    meeting_url    TEXT NOT NULL DEFAULT '',
    sender_email   TEXT NOT NULL DEFAULT '',
    event_time     TIMESTAMPTZ NULL,
    tier           SMALLINT NOT NULL CHECK (tier IN (1, 2, 3)),
    is_emergency   BOOLEAN NOT NULL DEFAULT FALSE,
    status         TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (status IN ('PENDING', 'NOTIFYING', 'ESCALATED_CALL', 'CONFIRMED', 'OTW', 'DECLINED', 'EXPIRED')),
    notif_count    INTEGER NOT NULL DEFAULT 0,
    next_notif_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    call_attempts  INTEGER NOT NULL DEFAULT 0,
    call_answered  BOOLEAN NOT NULL DEFAULT FALSE,
    last_call_at   TIMESTAMPTZ NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Partial index: scheduler only queries active PENDING/NOTIFYING items due for dispatch.
CREATE INDEX IF NOT EXISTS tracked_items_active_due_idx
    ON tracked_items (next_notif_at)
    WHERE status IN ('PENDING', 'NOTIFYING');

-- Partial index: quick lookup of OTW meeting links when user arrives home.
CREATE INDEX IF NOT EXISTS tracked_items_otw_meet_idx
    ON tracked_items (event_time)
    WHERE status IN ('OTW', 'CONFIRMED', 'NOTIFYING') AND meeting_url <> '';

CREATE TABLE IF NOT EXISTS draft_replies (
    id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tracked_item_id   BIGINT NOT NULL REFERENCES tracked_items (id) ON DELETE CASCADE,
    channel           TEXT NOT NULL CHECK (channel IN ('gmail', 'whatsapp')),
    recipient_email   TEXT NOT NULL,
    subject           TEXT NOT NULL DEFAULT '',
    thread_id         TEXT NOT NULL DEFAULT '',
    tone              TEXT NOT NULL CHECK (tone IN ('FORMAL_ACADEMIC', 'FORMAL_BUSINESS', 'CASUAL_POLITE')),
    user_instruction  TEXT NOT NULL,
    draft_body        TEXT NOT NULL,
    status            TEXT NOT NULL DEFAULT 'PENDING_CONFIRM'
                      CHECK (status IN ('PENDING_CONFIRM', 'SENT', 'SAVED_DRAFT', 'DISCARDED')),
    external_draft_id TEXT NOT NULL DEFAULT '',
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS draft_replies_pending_idx
    ON draft_replies (created_at DESC)
    WHERE status = 'PENDING_CONFIRM';

CREATE TABLE IF NOT EXISTS escalation_logs (
    id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    tracked_item_id BIGINT NULL REFERENCES tracked_items (id) ON DELETE SET NULL,
    action          TEXT NOT NULL,
    details         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS escalation_logs_created_idx
    ON escalation_logs (created_at DESC);

-- Enable Row Level Security on every table (blocks unauthorized anon PostgREST reads/writes).
-- The Go backend connects with the server Postgres credentials (table owner / service role).
ALTER TABLE user_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE tracked_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE draft_replies ENABLE ROW LEVEL SECURITY;
ALTER TABLE escalation_logs ENABLE ROW LEVEL SECURITY;
