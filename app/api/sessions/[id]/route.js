import { jules, sessionId, failure } from '../../../../lib/jules';
import { requireProviderAccess } from '../../../../lib/provider-guard.mjs';

export async function GET(request, { params }) {
  try {
    await requireProviderAccess(request, 'jules', 'read');
    return Response.json(await jules('/sessions/' + sessionId(params.id)));
  }
  catch (e) { return failure(e); }
}
