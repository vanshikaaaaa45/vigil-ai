-- ================================================================
-- VIGIL-AI — Migration 010: Security, Concurrency, and Agent Mode
-- ================================================================

ALTER TABLE ai_investigations
  ADD COLUMN IF NOT EXISTS execution_key VARCHAR(128),
  ADD COLUMN IF NOT EXISTS mode VARCHAR(20) NOT NULL DEFAULT 'pipeline',
  ADD COLUMN IF NOT EXISTS agent_trace JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS merge_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_ai_investigations_open_service
  ON ai_investigations(user_id, service_name, status, created_at DESC);
