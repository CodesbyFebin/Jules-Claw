-- Apply before deploying the scoped quota helper.
-- Quota buckets are scoped: (operation, scope, window_start). Existing rows
-- become the 'global' scope; new callers must pass a tenant, user or provider
-- scope instead of sharing one operation bucket across every caller.
-- Safe to re-run: the primary key is replaced only while it is still
-- (operation, window_start).
ALTER TABLE request_quotas ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'global';
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'request_quotas'::regclass AND contype = 'p' AND array_length(conkey, 1) = 2
  ) THEN
    ALTER TABLE request_quotas DROP CONSTRAINT request_quotas_pkey;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'request_quotas'::regclass AND contype = 'p') THEN
    ALTER TABLE request_quotas ADD CONSTRAINT request_quotas_pkey PRIMARY KEY (operation, scope, window_start);
  END IF;
END $$;
