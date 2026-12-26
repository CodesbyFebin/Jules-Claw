-- Apply before deploying the tenant-scoped provider guards.
-- Default deny: a tenant may call an external provider API (Jules, the
-- gateway, GitHub, NVIDIA skill scanning, skill preflight) only after an
-- explicit grant recorded here. Grants are per tenant and per provider.
CREATE TABLE IF NOT EXISTS tenant_provider_authorizations (
  tenant_id uuid NOT NULL REFERENCES jules_tenants(id),
  provider text NOT NULL CHECK (provider IN ('jules','gateway','github','nvidia','skills')),
  authorized_by text NOT NULL,
  authorized_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  PRIMARY KEY (tenant_id, provider)
);
CREATE INDEX IF NOT EXISTS tenant_provider_authorizations_tenant_idx
  ON tenant_provider_authorizations (tenant_id) WHERE revoked_at IS NULL;
ALTER TABLE tenant_provider_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant_provider_authorizations FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_provider_authorizations_policy ON tenant_provider_authorizations;
CREATE POLICY tenant_provider_authorizations_policy ON tenant_provider_authorizations
  USING (tenant_id = nullif(current_setting('jules.tenant_id', true),'')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('jules.tenant_id', true),'')::uuid);
