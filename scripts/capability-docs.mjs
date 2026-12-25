#!/usr/bin/env node
// Generates docs/CAPABILITY_INVENTORY.md from the repository source so the
// documentation cannot drift from the modules that actually exist.
// Usage: node scripts/capability-docs.mjs [--check]
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUTPUT = 'docs/CAPABILITY_INVENTORY.md';
const EXPORT = /^export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z0-9_$]+)/gm;
const HANDLER = /^export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/gm;

async function names(dir) {
  try {
    return (await readdir(join(ROOT, dir), { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name).sort();
  } catch { return []; }
}

async function walkRoutes(dir = 'app/api') {
  const out = [];
  for (const entry of await readdir(join(ROOT, dir), { withFileTypes: true })) {
    const rel = dir + '/' + entry.name;
    if (entry.isDirectory()) out.push(...await walkRoutes(rel));
    else if (entry.name === 'route.js') out.push(rel);
  }
  return out.sort();
}

function matches(source, pattern) {
  return [...source.matchAll(pattern)].map(match => match[1]);
}

export async function buildCapabilityInventory() {
  const lines = [
    '# Capability inventory (generated)',
    '',
    'Generated from the repository source by `npm run docs:capabilities`. Do not edit by hand.',
    'A module listed here exists in source; it is not a claim that it is production-qualified.',
    '',
    '## Library and worker modules',
    '',
    '| Module | Exported capabilities | Lines |',
    '| --- | --- | --- |',
  ];
  for (const dir of ['lib', 'worker']) {
    for (const file of await names(dir)) {
      if (!/\.(m?js)$/.test(file) || file.startsWith('syntax-check') || file.startsWith('node-tests')) continue;
      const source = await readFile(join(ROOT, dir, file), 'utf8');
      const exports = [...new Set(matches(source, EXPORT))].sort();
      lines.push(`| \`${dir}/${file}\` | ${exports.length ? exports.map(name => '`' + name + '`').join(', ') : '—'} | ${source.split('\n').length} |`);
    }
  }

  lines.push('', '## API routes', '', '| Route | Handlers |', '| --- | --- |');
  for (const file of await walkRoutes()) {
    const source = await readFile(join(ROOT, file), 'utf8');
    const handlers = matches(source, HANDLER).sort();
    lines.push(`| \`/${file.replace(/^app\//, '').replace(/\/route\.js$/, '')}\` | ${handlers.join(', ') || '—'} |`);
  }

  lines.push('', '## Database migrations', '', '| Migration | Purpose |', '| --- | --- |');
  for (const file of await names('migrations')) {
    const source = await readFile(join(ROOT, 'migrations', file), 'utf8');
    const first = source.split('\n').find(line => line.startsWith('--')) || '';
    lines.push(`| \`migrations/${file}\` | ${first.replace(/^--\s*/, '').replace(/\|/g, '/')} |`);
  }

  lines.push('', '## Tests', '', '| Test file |', '| --- |');
  for (const file of await names('tests')) lines.push(`| \`tests/${file}\` |`);
  lines.push('');
  return lines.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const generated = await buildCapabilityInventory();
  if (process.argv.includes('--check')) {
    let existing = '';
    try { existing = await readFile(join(ROOT, OUTPUT), 'utf8'); } catch { /* missing */ }
    if (existing !== generated) {
      process.stderr.write(`${OUTPUT} is out of date; run: npm run docs:capabilities\n`);
      process.exitCode = 1;
    } else process.stdout.write(`${OUTPUT} is up to date\n`);
  } else {
    await writeFile(join(ROOT, OUTPUT), generated);
    process.stdout.write(`wrote ${OUTPUT}\n`);
  }
}
