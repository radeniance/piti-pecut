-- ============================================================================
-- PiNiance v3 (Phase 2C) — Persisted Male Voice & Jarvis-Satire Persona Settings
-- Idempotent migration applied automatically on Brain startup.
-- ============================================================================

ALTER TABLE user_settings
    ADD COLUMN IF NOT EXISTS voice_name TEXT NOT NULL DEFAULT 'Puck';

ALTER TABLE user_settings
    ADD COLUMN IF NOT EXISTS persona_prompt TEXT NOT NULL DEFAULT '';
