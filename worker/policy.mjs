// Pure worker policy helpers: fenced container names, the restricted git
// environment, repository budgets and digest-pinned execution images.
// Kept free of I/O so the rules can be unit-tested without Docker.

export const DEFAULT_EXECUTION_TIMEOUT_MS = 150000;

// Every attempt gets its own container name, so a stale-attempt cleanup can
// never remove a container that belongs to a newer attempt of the same job.
export function containerNameFor(job) {
  if (!job || typeof job.id !== 'string' || !Number.isInteger(job.attempts) || job.attempts < 1) {
    throw new Error('Fenced job attempt required for container naming');
  }
  return 'open-jules-' + job.id + '-a' + job.attempts;
}

// Git runs with an explicit allowlist of variables. The worker database URL,
// provider tokens and inherited git configuration must never reach the child.
export function gitEnvironment(home, baseEnv = process.env) {
  return {
    PATH: baseEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ALLOW_PROTOCOL: 'https',
    GIT_HTTP_LOW_SPEED_LIMIT: '1000',
    GIT_HTTP_LOW_SPEED_TIME: '20',
  };
}

export function parseRepositoryBudget(env = process.env) {
  const bytes = Number(env.VERIFIER_MAX_REPO_BYTES || 256 * 1024 * 1024);
  const objects = Number(env.VERIFIER_MAX_REPO_OBJECTS || 100000);
  if (!Number.isSafeInteger(bytes) || bytes < 1024 * 1024) throw new Error('VERIFIER_MAX_REPO_BYTES must be an integer of at least 1 MiB');
  if (!Number.isSafeInteger(objects) || objects < 100) throw new Error('VERIFIER_MAX_REPO_OBJECTS must be an integer of at least 100');
  return { bytes, objects };
}

// `git count-objects -v` reports sizes in KiB.
export function measureCountObjects(stdout) {
  const values = {};
  for (const line of String(stdout).split('\n')) {
    const match = /^([a-z-]+):\s+(\d+)\s*$/.exec(line.trim());
    if (match) values[match[1]] = Number(match[2]);
  }
  return {
    bytes: ((values.size || 0) + (values['size-pack'] || 0)) * 1024,
    objects: (values.count || 0) + (values['in-pack'] || 0),
  };
}

export function parseDiskUsage(stdout) {
  const match = /^(\d+)\s/.exec(String(stdout).trim());
  if (!match) throw new Error('Directory size could not be measured');
  return Number(match[1]);
}

export function assertRepositoryBudget(measure, budget) {
  if (!measure || !Number.isFinite(measure.bytes) || !Number.isFinite(measure.objects)) throw new Error('Repository size could not be measured');
  if (measure.bytes > budget.bytes) throw new Error(`Repository exceeds verification byte budget (${measure.bytes} > ${budget.bytes})`);
  if (measure.objects > budget.objects) throw new Error(`Repository exceeds verification object budget (${measure.objects} > ${budget.objects})`);
  return measure;
}

// Mutable tags such as `open-jules-verifier:local` can be repointed at any
// time. Only a sha256 digest pin is accepted for an execution image.
const PINNED_IMAGE = /^(?:[A-Za-z0-9._-]+(?::\d+)?\/)?[A-Za-z0-9._/-]{1,200}(?::[A-Za-z0-9._-]{1,128})?@sha256:[a-f0-9]{64}$/;

export function parsePinnedImage(reference) {
  if (typeof reference !== 'string' || !PINNED_IMAGE.test(reference)) {
    throw new Error('VERIFIER_IMAGE must be digest-pinned (name@sha256:<64 hex>); mutable tags are refused');
  }
  return reference;
}

export function exceedsByteBudget(bytes, budget) {
  return Number.isFinite(bytes) && bytes > budget.bytes;
}

// Pre-fetch repository budget: GitHub reports the repository size in KiB, so
// an oversized repository is refused before a single object is transferred.
// Rate limiting (403/429) is reported with a status the caller may tolerate,
// because the during-fetch disk watchdog still bounds the transfer.
export async function repositoryPreflight({ owner, repo, budget, fetchImpl = globalThis.fetch, token = null, timeoutMs = 15000 }) {
  if (typeof fetchImpl !== 'function') throw new Error('Repository preflight requires fetch');
  if (!/^[A-Za-z0-9_.-]+$/.test(owner || '') || !/^[A-Za-z0-9_.-]+$/.test(repo || '')) throw new Error('Invalid repository for preflight');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl('https://api.github.com/repos/' + owner + '/' + repo, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'open-web-llm-worker',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      signal: controller.signal,
      cache: 'no-store',
    });
    if (!res.ok) throw Object.assign(new Error('Repository preflight failed with GitHub status ' + res.status), { status: res.status });
    const data = await res.json();
    const sizeBytes = Number(data?.size) * 1024;
    if (!Number.isFinite(sizeBytes)) throw new Error('Repository preflight returned no size');
    if (exceedsByteBudget(sizeBytes, budget)) {
      throw new Error(`Repository exceeds verification byte budget before fetch (${sizeBytes} > ${budget.bytes})`);
    }
    return { sizeBytes };
  } finally { clearTimeout(timer); }
}
