import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseRepoRef, buildRepoGuide, EXTRACTOR_VERSION } from '../src/core/repo-guide.js';
import { repoGuideCacheKey, RepoGuideCache } from '../src/core/repo-guide-cache.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'repos');
const loadFixture = name => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8'));
const buildFrom = name => {
  const fixture = loadFixture(name);
  return buildRepoGuide({ repository: fixture.repository, sources: fixture.sources });
};

// ---------------------------------------------------------------- repo ref (A1)

test('parseRepoRef accepts a GitHub URL, a bare slug and a trailing .git', () => {
  assert.deepEqual(parseRepoRef('https://github.com/octo-owner/shop-api'), {
    kind: 'url', owner: 'octo-owner', repo: 'shop-api', fullName: 'octo-owner/shop-api'
  });
  assert.equal(parseRepoRef('https://github.com/octo-owner/shop-api/').fullName, 'octo-owner/shop-api');
  assert.equal(parseRepoRef('https://github.com/octo-owner/shop-api.git').fullName, 'octo-owner/shop-api');
  assert.equal(parseRepoRef('https://github.com/octo-owner/shop-api/tree/main/src').fullName, 'octo-owner/shop-api');
  assert.equal(parseRepoRef('octo-owner/shop-api').fullName, 'octo-owner/shop-api');
  assert.equal(parseRepoRef('  https://github.com/octo-owner/shop-api/issues/12  ').fullName, 'octo-owner/shop-api');
});

test('parseRepoRef rejects anything that is not a resolvable GitHub repository', () => {
  for (const input of [
    '',
    '   ',
    'https://gitlab.com/octo-owner/shop-api',
    'https://github.com.evil.test/octo-owner/shop-api',
    'https://github.com/octo-owner',
    'octo-owner/',
    '/shop-api',
    'octo-owner/shop-api/extra/deeper',
    'octo-owner/shop api',
    'octo-owner/../etc',
    null,
    undefined
  ]) {
    assert.throws(() => parseRepoRef(input), /GitHub repository/i, `expected rejection for ${JSON.stringify(input)}`);
  }
});

test('parseRepoRef keeps the owner case but lowercases nothing else, and never invents a host', () => {
  const parsed = parseRepoRef('https://github.com/Octo-Owner/Shop-API');
  assert.equal(parsed.owner, 'Octo-Owner');
  assert.equal(parsed.repo, 'Shop-API');
  assert.equal(parsed.fullName, 'Octo-Owner/Shop-API');
});

// ---------------------------------------------------------------- guide (A2)

test('guide for a documented JavaScript repository exposes purpose, stack and real commands', () => {
  const guide = buildFrom('node-app');

  assert.equal(guide.extractorVersion, EXTRACTOR_VERSION);
  assert.equal(guide.fullName, 'octo-owner/shop-api');
  assert.match(guide.sha, /^[a-f0-9]{40}$/);
  assert.match(guide.purpose, /فروشگاه/);
  assert.equal(guide.states.readme, 'present');
  assert.equal(guide.states.commands, 'documented');

  assert.deepEqual(guide.stack.map(item => item.id), ['node']);
  assert.ok(guide.stack[0].evidence.includes('package.json'));

  const commands = guide.commands.map(item => item.command);
  assert.ok(commands.includes('yarn install'), 'README install command must be kept');
  assert.ok(commands.includes('yarn test'), 'README test command must be kept');
  assert.ok(commands.includes('yarn run dev'), 'package.json script must be surfaced with the right package manager');
  assert.ok(commands.includes('yarn run lint'));
  for (const item of guide.commands) assert.ok(item.source, 'every command needs evidence');
});

test('guide pins every link to the resolved commit SHA', () => {
  const guide = buildFrom('node-app');
  const base = 'https://github.com/octo-owner/shop-api/blob/3f19a0c7d8b5e2146c9a7f0d3b8e5a1c6d2f4b90';

  assert.ok(guide.links.blobBase.startsWith(base));
  for (const entry of guide.entryPoints) assert.ok(entry.url.startsWith(base), entry.url);
  for (const item of guide.tests) assert.ok(item.url.startsWith(base), item.url);
});

test('guide finds entry points from the manifest and from existing conventional paths only', () => {
  const guide = buildFrom('node-app');
  const paths = guide.entryPoints.map(item => item.path);

  assert.ok(paths.includes('src/index.js'), 'package.json main must be an entry point');
  assert.equal(paths.includes('src/server.ts'), false, 'paths that do not exist must not be guessed');
  assert.ok(guide.entryPoints.every(item => item.evidence));
});

test('guide lists real test files and reports their total count', () => {
  const guide = buildFrom('node-app');

  assert.deepEqual(guide.tests.map(item => item.path), ['test/auth.test.js', 'test/orders.test.js']);
  assert.equal(guide.testsTotal, 2);
});

test('guide never leaks a credential that appears in README text', () => {
  const guide = buildFrom('node-app');

  assert.equal(JSON.stringify(guide).includes('ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'), false);
});

test('a documented command that carries a credential is redacted before it can be shown', () => {
  const fixture = loadFixture('node-app');
  const guide = buildRepoGuide({
    repository: fixture.repository,
    sources: {
      ...fixture.sources,
      readmeText: '# Title\n\n```bash\nyarn test --api-key=AKIAIOSFODNN7EXAMPLE\n```\n'
    }
  });

  const command = guide.commands.find(item => item.command.startsWith('yarn test'));
  assert.ok(command, 'the documented command itself must survive');
  assert.equal(command.command.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.match(command.command, /\[REDACTED\]/);
  assert.equal(command.source, 'README');
});

test('a Python project is detected from pyproject.toml and keeps documented commands', () => {
  const guide = buildFrom('python-service');

  assert.deepEqual(guide.stack.map(item => item.id), ['python']);
  const commands = guide.commands.map(item => item.command);
  assert.ok(commands.includes('poetry install'));
  assert.ok(commands.includes('poetry run pytest'));
  assert.deepEqual(guide.tests.map(item => item.path), ['tests/test_api.py']);
  assert.equal(guide.states.readme, 'present');
});

test('a repository without a README reports the gap instead of inventing a purpose', () => {
  const guide = buildFrom('no-readme');

  assert.equal(guide.states.readme, 'missing');
  assert.equal(guide.purpose, null);
  assert.ok(guide.notes.some(note => /README/.test(note)));
  assert.deepEqual(guide.stack.map(item => item.id), ['go']);
});

test('a repository with no documented command does not get a guessed one', () => {
  const guide = buildFrom('no-readme');

  assert.equal(guide.states.commands, 'not_documented');
  assert.deepEqual(guide.commands, []);
  assert.ok(guide.notes.some(note => /دستور/.test(note)));
});

test('a truncated tree is surfaced as incomplete data rather than a complete picture', () => {
  const guide = buildFrom('no-readme');

  assert.equal(guide.states.tree, 'truncated');
  assert.ok(guide.notes.some(note => /ناقص|truncat/i.test(note)));
});

test('guide output is bounded so a huge repository cannot flood a Telegram message', () => {
  const fixture = loadFixture('node-app');
  const tree = Array.from({ length: 900 }, (_, index) => ({ path: `src/module-${index}/file-${index}.js`, type: 'file', size: 10 }));
  tree.push({ path: 'README.md', type: 'file', size: 10 });
  tree.push({ path: 'package.json', type: 'file', size: 10 });
  const guide = buildRepoGuide({
    repository: fixture.repository,
    sources: { ...fixture.sources, tree, treeTruncated: false }
  });

  assert.ok(guide.structure.length <= 20);
  assert.ok(guide.tests.length <= 8);
  assert.ok(guide.commands.length <= 8);
  assert.ok(guide.purpose.length <= 280);
});

test('a long README purpose is clamped and marked, not silently cut mid-word', () => {
  const fixture = loadFixture('node-app');
  const longSentence = `${'کلمه '.repeat(200)}`;
  const guide = buildRepoGuide({
    repository: fixture.repository,
    sources: { ...fixture.sources, readmeText: `# Title\n\n${longSentence}\n` }
  });

  assert.ok(guide.purpose.length <= 280);
  assert.match(guide.purpose, /…$/);
});

test('guide requires a repository identity and a resolved SHA', () => {
  const fixture = loadFixture('node-app');
  assert.throws(() => buildRepoGuide({ repository: null, sources: fixture.sources }), /repository/i);
  assert.throws(
    () => buildRepoGuide({ repository: fixture.repository, sources: { ...fixture.sources, sha: 'main' } }),
    /SHA/i
  );
});

// ---------------------------------------------------------------- cache (A5)

test('cache key is bound to access boundary, repository, SHA and extractor version', () => {
  const base = { accessBoundary: 'owner:42', repoId: '810000101', sha: 'a'.repeat(40), extractorVersion: 1 };
  const key = repoGuideCacheKey(base);

  assert.notEqual(key, repoGuideCacheKey({ ...base, accessBoundary: 'owner:99' }));
  assert.notEqual(key, repoGuideCacheKey({ ...base, repoId: '810000102' }));
  assert.notEqual(key, repoGuideCacheKey({ ...base, sha: 'b'.repeat(40) }));
  assert.notEqual(key, repoGuideCacheKey({ ...base, extractorVersion: 2 }));
  assert.equal(key, repoGuideCacheKey({ ...base }));
});

test('cache key refuses to build without an access boundary or SHA', () => {
  assert.throws(() => repoGuideCacheKey({ repoId: '1', sha: 'a'.repeat(40), extractorVersion: 1 }), /access boundary/i);
  assert.throws(() => repoGuideCacheKey({ accessBoundary: 'owner:1', repoId: '1', extractorVersion: 1 }), /SHA/i);
  assert.throws(() => repoGuideCacheKey({ accessBoundary: 'owner:1', repoId: '1', sha: 'a'.repeat(40) }), /version/i);
});

test('cache serves a hit and stops serving after the access boundary changes', () => {
  let now = 1000;
  const cache = new RepoGuideCache({ ttlMs: 60_000, now: () => now });
  const ownerKey = repoGuideCacheKey({ accessBoundary: 'owner:42', repoId: '810000101', sha: 'a'.repeat(40), extractorVersion: 1 });

  cache.set(ownerKey, { fullName: 'octo-owner/shop-api' });
  assert.deepEqual(cache.get(ownerKey), { fullName: 'octo-owner/shop-api' });

  const otherAccessKey = repoGuideCacheKey({ accessBoundary: 'owner:99', repoId: '810000101', sha: 'a'.repeat(40), extractorVersion: 1 });
  assert.equal(cache.get(otherAccessKey), null, 'a different principal must never read this entry');
});

test('cache expires by TTL and evicts beyond its entry cap', () => {
  let now = 0;
  const cache = new RepoGuideCache({ ttlMs: 1000, now: () => now, maxEntries: 2 });
  const key = repoGuideCacheKey({ accessBoundary: 'o', repoId: '1', sha: 'a'.repeat(40), extractorVersion: 1 });

  cache.set(key, 'value');
  now = 1001;
  assert.equal(cache.get(key), null, 'expired entry must not be served');

  now = 2000;
  cache.set('k1', 1);
  cache.set('k2', 2);
  cache.set('k3', 3);
  assert.equal(cache.size(), 2);
  assert.equal(cache.get('k1'), null, 'oldest entry is evicted first');
});
