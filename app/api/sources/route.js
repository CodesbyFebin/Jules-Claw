import { jules, failure } from '../../../lib/jules';
import { requireProviderAccess } from '../../../lib/provider-guard.mjs';

export async function GET(request) {
  try {
    await requireProviderAccess(request, 'jules', 'read');
    return Response.json(await jules('/sources'));
  }
  catch (e) { return failure(e); }
}
