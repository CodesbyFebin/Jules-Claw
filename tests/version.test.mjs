import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('package version matches the newest documented release section', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(await readFile(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const versions = [...readme.matchAll(/^## v(\d+\.\d+)/gm)].map(match => match[1]);
  assert(versions.length > 0, 'README has no version section');
  const newest = versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop();
  assert.equal(pkg.version, newest + '.0', `package.json ${pkg.version} vs README v${newest}`);
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[''].version, pkg.version);
});
