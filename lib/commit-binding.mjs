import { createHash } from 'node:crypto';

// Independent commit binding: the commit SHA is not trusted from the request.
// It must exist in the named GitHub repository and the file at `path` in that
// commit must hash to the pinned source digest the approval authorised.
export async function verifyCommitBinding({
  owner, repo, sha, path, expectedSha256, fetchImpl = globalThis.fetch, token = null, timeoutMs = 15000,
}) {
  if (typeof fetchImpl !== 'function') throw new Error('Commit binding requires fetch');
  if (!/^[A-Za-z0-9_.-]+$/.test(owner || '') || !/^[A-Za-z0-9_.-]+$/.test(repo || '')) throw new Error('Invalid repository');
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid commit SHA');
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.includes('..') || path.length > 300) throw new Error('Invalid repository path');
  if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) throw new Error('Invalid expected digest');

  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'open-web-llm',
    ...(token ? { Authorization: 'Bearer ' + token } : {}),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const commitRes = await fetchImpl('https://api.github.com/repos/' + owner + '/' + repo + '/commits/' + sha, {
      headers, cache: 'no-store', signal: controller.signal,
    });
    if (!commitRes.ok) throw new Error('Commit not found in repository (status ' + commitRes.status + ')');
    const commit = await commitRes.json();
    if (commit?.sha !== sha) throw new Error('GitHub returned a different commit SHA');

    const fileRes = await fetchImpl(
      'https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + path.split('/').map(encodeURIComponent).join('/') + '?ref=' + sha,
      { headers: { ...headers, Accept: 'application/vnd.github.raw+json' }, cache: 'no-store', signal: controller.signal }
    );
    if (!fileRes.ok) throw new Error('Commit does not contain ' + path + ' (status ' + fileRes.status + ')');
    const content = Buffer.from(await fileRes.arrayBuffer());
    const digest = createHash('sha256').update(content).digest('hex');
    if (digest !== expectedSha256) throw new Error('Commit file digest does not match the pinned source digest');
    return { owner, repo, sha, path, sha256: digest, verified: true };
  } finally { clearTimeout(timer); }
}
