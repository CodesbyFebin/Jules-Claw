// The worker connects with a dedicated least-privilege role. URL equality is
// not proof of separation, so the role's actual attributes and grants are
// checked against the live server before any job is claimed.

export async function inspectWorkerDatabaseRole(pool) {
  const role = await pool.query(
    `SELECT current_user AS role_name, r.rolsuper, r.rolbypassrls
       FROM pg_roles r WHERE r.rolname = current_user`
  );
  if (role.rowCount !== 1) throw new Error('Could not resolve the worker database role');
  const { role_name: roleName, rolsuper: superuser, rolbypassrls: bypassRls } = role.rows[0];
  const grants = await pool.query(
    `SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS db_create,
            has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create,
            has_table_privilege(current_user, 'verification_jobs', 'INSERT') AS job_insert,
            has_table_privilege(current_user, 'verification_jobs', 'DELETE') AS job_delete,
            has_table_privilege(current_user, 'verification_jobs', 'TRUNCATE') AS job_truncate`
  );
  return { roleName, superuser, bypassRls, grants: grants.rows[0] };
}

export function databaseUsername(url) {
  try { return decodeURIComponent(new URL(url).username) || null; } catch { return null; }
}

export function roleProblems(identity, env = process.env) {
  const problems = [];
  if (env.JULES_AUTH_ENABLED !== 'true') return problems;
  const webRole = databaseUsername(env.DATABASE_URL);
  if (webRole && webRole === identity.roleName) problems.push('worker must not use the web application database role');
  if (identity.superuser) problems.push('worker must not use a superuser database role');
  if (!identity.bypassRls) problems.push('worker role requires BYPASSRLS to claim the shared verification queue');
  const g = identity.grants || {};
  if (g.db_create || g.schema_create) problems.push('worker role must not have CREATE on the database or public schema');
  if (g.job_insert || g.job_delete || g.job_truncate) problems.push('worker role must hold only SELECT and UPDATE on verification_jobs');
  return problems;
}

export async function assertWorkerDatabaseRole(pool, env = process.env) {
  const identity = await inspectWorkerDatabaseRole(pool);
  const problems = roleProblems(identity, env);
  if (problems.length) throw new Error('Worker database role is not separated: ' + problems.join('; '));
  return { ...identity, enforced: env.JULES_AUTH_ENABLED === 'true' };
}
