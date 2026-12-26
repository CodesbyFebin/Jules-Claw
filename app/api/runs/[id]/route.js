import { getPool } from '../../../../lib/desk';
import { withTenantTransaction } from '../../../../lib/tenant-db.mjs';
import { requestIdentity, assertPermission } from '../../../../lib/request-identity.mjs';
import { getRun, cancelRun } from '../../../../lib/orchestration.mjs';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function fail(e) {
  if ([400, 401, 403, 404].includes(e.status)) return Response.json({ error: e.message }, { status: e.status });
  return Response.json({ error: e.status === 503 ? e.message : 'Run storage unavailable' }, { status: e.status || 503 });
}

export async function GET(request, { params }) {
  try {
    const { id } = await params;
    const identity = assertPermission(await requestIdentity(request), 'read');
    if (!ID.test(id)) return Response.json({ error: 'Invalid run id' }, { status: 400 });
    const result = await withTenantTransaction(getPool(), identity.tenantId, client => getRun(client, identity.tenantId, id));
    if (!result) return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e); }
}

export async function DELETE(request, { params }) {
  try {
    const { id } = await params;
    const identity = assertPermission(await requestIdentity(request), 'execute');
    if (!ID.test(id)) return Response.json({ error: 'Invalid run id' }, { status: 400 });
    const run = await withTenantTransaction(getPool(), identity.tenantId, client => cancelRun(client, identity.tenantId, id));
    if (!run) return Response.json({ error: 'Not found' }, { status: 404 });
    return Response.json({ run }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) { return fail(e); }
}
