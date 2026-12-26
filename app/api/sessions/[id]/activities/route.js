import { jules, sessionId, failure } from '../../../../../lib/jules';
import { requireProviderAccess } from '../../../../../lib/provider-guard.mjs';

export async function GET(request, { params }) {
  try {
    await requireProviderAccess(request, 'jules', 'read');
    const q = new URLSearchParams({ pageSize: '50' });
    const token = new URL(request.url).searchParams.get('pageToken');
    if (token) q.set('pageToken', token);
    return Response.json(await jules('/sessions/' + sessionId(params.id) + '/activities?' + q));
  } catch (e) { return failure(e); }
}
