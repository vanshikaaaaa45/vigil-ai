-- ================================================================
-- VIGIL-AI — Migration 012: Canonical Proposal Hash & Execution Leases
-- ================================================================

ALTER TABLE ai_investigations
  ADD COLUMN IF NOT EXISTS proposal_version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS proposal_hash VARCHAR(64),
  ADD COLUMN IF NOT EXISTS canonical_proposal JSONB;

ALTER TABLE action_executions
  DROP CONSTRAINT IF EXISTS action_executions_status_check;

ALTER TABLE action_executions
  ADD CONSTRAINT action_executions_status_check CHECK (
    status IN ('pending', 'executing', 'completed', 'execution_failed', 'uncertain')
  );

ALTER TABLE action_executions
  ADD COLUMN IF NOT EXISTS lease_owner VARCHAR(128),
  ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_action_executions_lease
  ON action_executions(status, lease_expires_at);
