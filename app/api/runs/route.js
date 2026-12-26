import { getPool } from '../../../lib/desk';
import { withTenantTransaction } from '../../../lib/tenant-db.mjs';
import { requestIdentity, assertPermission } from '../../../lib/request-identity.mjs';
import { createRun, listRuns, validateRunInput } from '../../../lib/orchestration.mjs';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(e) {
  if ([400, 401, 403, 409].includes(e.status)) return Response.json({ error: e.message }, { status: e.status });
  return Response.json({ error: e.status === 503 ? e.message : 'Run storage unavailable' }, { status: e.status || 503 });
}

export async function GET(request) {
  try {
    const identity = assertPermission(await requestIdentity(request), 'read');
    const runs = await withTenantTransaction(getPool(), identity.tenantId, client => listRuns(client, identity.tenantId));
    return Response.json({ runs }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e); }
}

export async function POST(request) {
  try {
    const identity = assertPermission(await requestIdentity(request), 'execute');
    let body;
    try { body = await request.json(); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
    const problem = validateRunInput(body?.kind, body?.input);
    if (problem) return Response.json({ error: problem }, { status: 400 });
    const run = await withTenantTransaction(getPool(), identity.tenantId, client =>
      createRun(client, identity.tenantId, { kind: body.kind, input: body.input }));
    return Response.json({ run }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e); }
}
