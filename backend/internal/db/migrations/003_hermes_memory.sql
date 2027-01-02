-- ============================================================================
-- PiNiance (Pecut Piti) — Hermes-Lite 2-Tier Self-Learning Memory Schema
-- Follows Supabase Postgres Best Practices:
--   * bigint GENERATED ALWAYS AS IDENTITY primary key
--   * Bounded 'core' tier (partial index for <1ms live session prompt load)
--   * Unlimited 'archive' tier with STORED tsvector + GIN full-text search index
--   * Row Level Security (RLS) enabled to block unauthorized anon PostgREST access
-- ============================================================================

CREATE TABLE IF NOT EXISTS user_memories (
    id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    key         TEXT NOT NULL UNIQUE,
    tier        TEXT NOT NULL DEFAULT 'core' CHECK (tier IN ('core', 'archive')),
    category    TEXT NOT NULL DEFAULT 'fact'
                CHECK (category IN ('profile', 'habit', 'preference', 'workflow', 'fact')),
    content     TEXT NOT NULL,
    confidence  SMALLINT NOT NULL DEFAULT 80 CHECK (confidence BETWEEN 1 AND 100),
    use_count   INTEGER NOT NULL DEFAULT 1,
    search_tsv  TSVECTOR GENERATED ALWAYS AS (
                    to_tsvector('simple', coalesce(key, '') || ' ' || coalesce(category, '') || ' ' || coalesce(content, ''))
                ) STORED,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fast <1ms retrieval of bounded Layer 1 Core memories at Live Voice session startup.
CREATE INDEX IF NOT EXISTS user_memories_core_idx
    ON user_memories (use_count DESC, updated_at DESC)
    WHERE tier = 'core';

-- Unlimited Layer 2 Archive + Core full-text recall via recall_memory(query).
CREATE INDEX IF NOT EXISTS user_memories_tsv_idx
    ON user_memories USING GIN (search_tsv);

ALTER TABLE user_memories ENABLE ROW LEVEL SECURITY;
