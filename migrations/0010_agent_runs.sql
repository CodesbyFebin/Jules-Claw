-- Durable agent workflow runs. A run is a small state machine stored in
-- PostgreSQL so a worker can be restarted mid-run and resume from the last
-- completed step. Tenant-scoped with RLS like every other tenant table.
CREATE TABLE IF NOT EXISTS agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES jules_tenants(id),
  kind text NOT NULL CHECK (kind IN ('verify.pr')),
  input_json jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  lease_owner uuid,
  heartbeat_at timestamptz,
  cancel_requested boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  error text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS agent_runs_status_created_idx ON agent_runs (status, created_at);
CREATE INDEX IF NOT EXISTS agent_runs_tenant_recent_idx ON agent_runs (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_run_steps (
  run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  seq integer NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','failed')),
  detail_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz,
  finished_at timestamptz,
  PRIMARY KEY (run_id, seq)
);

ALTER TABLE agent_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_runs_tenant_policy ON agent_runs;
CREATE POLICY agent_runs_tenant_policy ON agent_runs
  USING (tenant_id = nullif(current_setting('jules.tenant_id', true),'')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('jules.tenant_id', true),'')::uuid);

ALTER TABLE agent_run_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_run_steps FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS agent_run_steps_tenant_policy ON agent_run_steps;
CREATE POLICY agent_run_steps_tenant_policy ON agent_run_steps
  USING (EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = agent_run_steps.run_id
                  AND r.tenant_id = nullif(current_setting('jules.tenant_id', true),'')::uuid))
  WITH CHECK (EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = agent_run_steps.run_id
                  AND r.tenant_id = nullif(current_setting('jules.tenant_id', true),'')::uuid));
