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
