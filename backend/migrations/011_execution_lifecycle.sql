-- ================================================================
-- VIGIL-AI — Migration 011: Durable Action Executions & Lifecycle
-- ================================================================

ALTER TABLE ai_investigations
  DROP CONSTRAINT IF EXISTS ai_investigations_status_check;

ALTER TABLE ai_investigations
  ADD CONSTRAINT ai_investigations_status_check CHECK (
    status IN (
      'investigating',
      'awaiting_approval',
      'approved',
      'executing',
      'completed',
      'execution_failed',
      'rejected',
      'failed',
      'budget_exhausted'
    )
  );

ALTER TABLE ai_investigations
  ADD COLUMN IF NOT EXISTS diagnosis_mode VARCHAR(32) NOT NULL DEFAULT 'pipeline_heuristic',
  ADD COLUMN IF NOT EXISTS fallback_reason TEXT,
  ADD COLUMN IF NOT EXISTS incomplete BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS budget_exhausted BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS action_executions (
  id               UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  investigation_id UUID NOT NULL REFERENCES ai_investigations(id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  execution_key    VARCHAR(128) NOT NULL,
  action_type      VARCHAR(64) NOT NULL,
  target_id        TEXT NOT NULL DEFAULT '',
  status           VARCHAR(32) NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'executing', 'completed', 'execution_failed')),
  attempt_count    INTEGER NOT NULL DEFAULT 0,
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  last_error       TEXT,
  result           JSONB,
  UNIQUE (investigation_id, execution_key)
);

CREATE INDEX IF NOT EXISTS idx_action_executions_recoverable
  ON action_executions(status, requested_at DESC);
