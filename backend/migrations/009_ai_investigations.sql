-- ================================================================
-- VIGIL-AI — Migration 009: AI Investigations & Episodic Memory
-- Requires pgvector/pgvector:pg16 (or PostgreSQL with pgvector)
-- ================================================================

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS ai_investigations (
  id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  thread_id         VARCHAR(128) NOT NULL UNIQUE,
  trigger_type      VARCHAR(30) NOT NULL CHECK (
                      trigger_type IN (
                        'watch_down',
                        'watch_slow',
                        'stream_alert',
                        'relay_failed',
                        'manual',
                        'simulated'
                      )
                    ),
  trigger_ref_id    UUID,
  service_name      VARCHAR(255),
  title             VARCHAR(500) NOT NULL,
  severity          VARCHAR(20) NOT NULL DEFAULT 'high'
                      CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  status            VARCHAR(30) NOT NULL DEFAULT 'investigating'
                      CHECK (
                        status IN (
                          'investigating',
                          'awaiting_approval',
                          'approved',
                          'rejected',
                          'completed',
                          'failed'
                        )
                      ),
  root_cause        TEXT,
  confidence        DOUBLE PRECISION NOT NULL DEFAULT 0.0,
  blast_radius      JSONB NOT NULL DEFAULT '[]',
  evidence          JSONB NOT NULL DEFAULT '{}',
  mcp_tool_calls    JSONB NOT NULL DEFAULT '[]',
  timeline          JSONB NOT NULL DEFAULT '[]',
  similar_incidents JSONB NOT NULL DEFAULT '[]',
  proposed_action   JSONB,
  human_decision    VARCHAR(20) CHECK (human_decision IN ('approved', 'rejected')),
  human_comment     TEXT,
  decided_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  decided_at        TIMESTAMPTZ,
  action_result     JSONB,
  postmortem_md     TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_investigations_user_status
  ON ai_investigations(user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_investigations_service
  ON ai_investigations(user_id, service_name, created_at DESC);

CREATE TABLE IF NOT EXISTS incident_memory_vectors (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  investigation_id UUID NOT NULL REFERENCES ai_investigations(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service_name     VARCHAR(255),
  summary_text     TEXT NOT NULL,
  resolution_text  TEXT,
  embedding        vector(384) NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_incident_memory_user
  ON incident_memory_vectors(user_id, created_at DESC);

DO $$ BEGIN
  CREATE TRIGGER trg_ai_investigations_updated_at
    BEFORE UPDATE ON ai_investigations
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

