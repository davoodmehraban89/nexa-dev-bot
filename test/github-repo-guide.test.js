import test from 'node:test';
import assert from 'node:assert/strict';

import { GitHubService } from '../src/github.js';
import { loadRepoGuide, renderRepoGuideView, renderRepoSearchView } from '../src/plugins/github/repo-onboarding.js';
import { RepoGuideCache, repoGuideCacheKey } from '../src/core/repo-guide-cache.js';
import { searchAll } from '../src/core/repo-search.js';
import { EXTRACTOR_VERSION } from '../src/core/repo-guide.js';

const makeMenu = () => ({
  renderByCallback: async () => ({ text: 'repo detail', reply_markup: { inline_keyboard: [[{ text: '🔙', callback_data: 'menu:main' }]] } }),
  reposView: { text: 'repos' }
});

const HEAD_SHA = '3f19a0c7d8b5e2146c9a7f0d3b8e5a1c6d2f4b90';
const TREE_SHA = '9b2f0d4c1a7e5b8c3d6f0a2b4c8d1e3f5a7b9c0d';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

function base64(text) {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** Minimal GitHub stub that records every call so cache behaviour is provable. */
function stubGitHub({ readme = '# Shop API\n\nAPI سبک فروشگاه.\n', includeReadme = true, treeTruncated = false } = {}) {
  const calls = [];
  const tree = [
    { path: 'README.md', mode: '100644', type: 'blob', sha: 'a'.repeat(40), size: 40 },
    { path: 'package.json', mode: '100644', type: 'blob', sha: 'b'.repeat(40), size: 90 },
    { path: 'src', mode: '040000', type: 'tree', sha: 'c'.repeat(40) },
    { path: 'src/index.js', mode: '100644', type: 'blob', sha: 'd'.repeat(40), size: 400 },
    { path: 'test/auth.test.js', mode: '100644', type: 'blob', sha: 'e'.repeat(40), size: 200 }
  ].filter(item => includeReadme || item.path !== 'README.md');

  const fetchImpl = async url => {
    const href = String(url);
    calls.push(href);

    if (href === 'https://api.github.com/repos/octo-owner/shop-api' || href === 'https://api.github.com/repositories/810000101') {
      return json({
        id: 810000101,
        name: 'shop-api',
        full_name: 'octo-owner/shop-api',
        private: false,
        description: 'Small storefront API',
        default_branch: 'main',
        html_url: 'https://github.com/octo-owner/shop-api'
      });
    }
    if (href.endsWith('/git/ref/heads/main')) return json({ object: { sha: HEAD_SHA } });
    if (href.endsWith(`/git/commits/${HEAD_SHA}`)) return json({ tree: { sha: TREE_SHA } });
    if (href.includes(`/git/trees/${TREE_SHA}`)) return json({ sha: TREE_SHA, tree, truncated: treeTruncated });
    if (href.includes('/contents/README.md')) {
      return includeReadme
        ? json({ type: 'file', path: 'README.md', encoding: 'base64', size: readme.length, content: base64(readme) })
        : json({ message: 'Not Found' }, 404);
    }
    if (href.includes('/contents/package.json')) {
      return json({
        type: 'file',
        path: 'package.json',
        encoding: 'base64',
        size: 90,
        content: base64('{"name":"shop-api","main":"src/index.js","scripts":{"test":"node --test"}}')
      });
    }
    if (href.includes('/contents/')) return json({ message: 'Not Found' }, 404);
    return json({ message: `unexpected url ${href}` }, 500);
  };

  return { github: new GitHubService('token', 'octo-owner'), calls, fetchImpl };
}

test('provider reads a recursive tree and bounds it explicitly', async () => {
  const original = globalThis.fetch;
  const stub = stubGitHub({ treeTruncated: true });
  globalThis.fetch = async url => {
    if (String(url).includes('/git/trees/')) {
      return json({ tree: [{ path: 'src/a.js', type: 'blob', sha: 'f'.repeat(40), size: 1 }], truncated: true });
    }
    return stub.fetchImpl(url);
  };
  try {
    const result = await stub.github.listTreeRecursive('810000101', TREE_SHA, { maxEntries: 50 });
    assert.equal(result.truncated, true, 'GitHub truncation must be propagated, not hidden');
    assert.deepEqual(result.entries.map(item => item.path), ['src/a.js']);
  } finally {
    globalThis.fetch = original;
  }
});

test('provider returns null for a missing optional file but still fails loudly on a real error', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => json({ message: 'Not Found' }, 404);
    assert.equal(await new GitHubService('t', 'o').getOptionalFileAtRef('octo-owner/shop-api', 'README.md', HEAD_SHA), null);

    globalThis.fetch = async () => json({ message: 'Bad credentials' }, 401);
    await assert.rejects(
      () => new GitHubService('t', 'o').getOptionalFileAtRef('octo-owner/shop-api', 'README.md', HEAD_SHA),
      /401/
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('loadRepoGuide pins the guide to the branch head SHA and reports sources it read', async () => {
  const original = globalThis.fetch;
  const { github, calls, fetchImpl } = stubGitHub();
  globalThis.fetch = fetchImpl;
  try {
    const guide = await loadRepoGuide({ github, repoRef: 'octo-owner/shop-api' });

    assert.equal(guide.sha, HEAD_SHA);
    assert.equal(guide.states.readme, 'present');
    assert.match(guide.purpose, /فروشگاه/);
    assert.deepEqual(guide.stack.map(item => item.id), ['node']);
    assert.ok(guide.commands.some(item => item.command === 'npm run test'));
    assert.ok(calls.some(url => url.includes(`/git/trees/${TREE_SHA}`)), 'the tree must be read at the resolved SHA');
    assert.ok(calls.some(url => url.includes(`/contents/README.md?ref=${HEAD_SHA}`)), 'README must be read at that SHA');
  } finally {
    globalThis.fetch = original;
  }
});

test('loadRepoGuide reuses the cache for the same access boundary and SHA without re-reading the provider', async () => {
  const original = globalThis.fetch;
  const { github, calls, fetchImpl } = stubGitHub();
  globalThis.fetch = fetchImpl;
  const cache = new RepoGuideCache();
  const key = repoGuideCacheKey({ accessBoundary: 'owner:42', repoId: '810000101', sha: HEAD_SHA, extractorVersion: EXTRACTOR_VERSION });
  cache.set(key, { cached: true, fullName: 'octo-owner/shop-api' });
  try {
    const guide = await loadRepoGuide({ github, repoRef: 'octo-owner/shop-api', cache, accessBoundary: 'owner:42' });
    assert.deepEqual(guide, { cached: true, fullName: 'octo-owner/shop-api' });
    assert.equal(calls.some(url => url.includes('/git/trees/')), false, 'a cache hit must not touch the provider tree');
  } finally {
    globalThis.fetch = original;
  }
});

test('loadRepoGuide does not reuse another principal cache entry', async () => {
  const original = globalThis.fetch;
  const { github, fetchImpl } = stubGitHub();
  globalThis.fetch = fetchImpl;
  const cache = new RepoGuideCache();
  const key = repoGuideCacheKey({ accessBoundary: 'owner:99', repoId: '810000101', sha: HEAD_SHA, extractorVersion: EXTRACTOR_VERSION });
  cache.set(key, { fullName: 'leaked' });
  try {
    const guide = await loadRepoGuide({ github, repoRef: 'octo-owner/shop-api', cache, accessBoundary: 'owner:42' });
    assert.equal(guide.fullName, 'octo-owner/shop-api');
    assert.notEqual(guide.fullName, 'leaked');
  } finally {
    globalThis.fetch = original;
  }
});

test('a repository without README still yields a usable guide with an explicit gap', async () => {
  const original = globalThis.fetch;
  const { github, fetchImpl } = stubGitHub({ includeReadme: false });
  globalThis.fetch = fetchImpl;
  try {
    const guide = await loadRepoGuide({ github, repoRef: 'octo-owner/shop-api' });
    assert.equal(guide.states.readme, 'missing');
    assert.equal(guide.purpose, null);
    assert.ok(guide.notes.length > 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('guide view is bounded, HTML-escaped and links to the pinned commit', async () => {
  const original = globalThis.fetch;
  const { github, fetchImpl } = stubGitHub();
  globalThis.fetch = fetchImpl;
  try {
    const guide = await loadRepoGuide({ github, repoRef: 'octo-owner/shop-api' });
    const view = renderRepoGuideView(guide);

    assert.ok(view.text.length <= 4096, `message must respect the Telegram limit, got ${view.text.length}`);
    assert.match(view.text, /از کجا شروع کنم/);
    assert.match(view.text, new RegExp(`blob/${HEAD_SHA}/src/index.js`), 'code entry must be a pinned link');
    assert.match(view.text, /test\/auth\.test\.js/);
    assert.match(view.text, /npm run test/);
    assert.match(view.text, /اجرا نمی‌کند/, 'commands must be presented as copy-only');
    assert.deepEqual(view.reply_markup.inline_keyboard.at(-1).map(button => button.callback_data), [`guide:${guide.repoId}`, `repo:${guide.repoId}`]);
  } finally {
    globalThis.fetch = original;
  }
});

test('guide view escapes hostile Markdown/HTML coming from repository data', () => {
  const view = renderRepoGuideView({
    extractorVersion: 1,
    repoId: '1',
    fullName: 'octo-owner/<script>alert(1)</script>',
    private: false,
    defaultBranch: 'main',
    sha: HEAD_SHA,
    htmlUrl: 'https://github.com/octo-owner/shop-api',
    purpose: '<b>bold</b> & <img src=x onerror=alert(1)>',
    stack: [{ id: 'node', label: 'Node.js', evidence: 'package.json' }],
    commands: [{ command: 'npm test && rm -rf /', kind: 'test', source: 'README' }],
    entryPoints: [{ path: 'src/<img>.js', evidence: 'package.json#main', url: `https://github.com/x/y/blob/${HEAD_SHA}/src/a.js` }],
    tests: [],
    testsTotal: 0,
    structure: [],
    links: { repo: 'https://github.com/octo-owner/shop-api', blobBase: null },
    states: { readme: 'present', commands: 'documented', tree: 'complete' },
    notes: []
  });

  assert.equal(view.text.includes('<script>'), false);
  assert.equal(view.text.includes('<img src=x'), false);
  assert.match(view.text, /&lt;script&gt;/);
  assert.match(view.text, /npm test &amp;&amp; rm -rf \//);
});

test('guide view reports a missing README instead of an empty section', () => {
  const view = renderRepoGuideView({
    extractorVersion: 1,
    repoId: '1',
    fullName: 'octo-owner/gadget',
    private: true,
    defaultBranch: 'main',
    sha: HEAD_SHA,
    htmlUrl: 'https://github.com/octo-owner/gadget',
    purpose: null,
    stack: [],
    commands: [],
    entryPoints: [],
    tests: [],
    testsTotal: 0,
    structure: [],
    links: { repo: 'https://github.com/octo-owner/gadget', blobBase: null },
    states: { readme: 'missing', commands: 'not_documented', tree: 'truncated' },
    notes: ['README در این مخزن پیدا نشد؛ هدف پروژه از فایل مستند نشده است.']
  });

  assert.match(view.text, /README/);
  assert.match(view.text, /🔒/, 'private repositories must be marked');
  assert.match(view.text, /ناقص|ناقص خوانده شد/);
});

test('search view renders typed results with links and keeps permission gaps visible', () => {
  const outcome = searchAll({
    query: 'test',
    repositories: [],
    issues: [{ number: 19, title: 'flaky auth test', state: 'open', url: 'https://github.com/octo-owner/shop-api/issues/19' }],
    tree: [{ path: 'test/auth.test.js', type: 'file' }],
    repo: { id: '810000101', fullName: 'octo-owner/shop-api', htmlUrl: 'https://github.com/octo-owner/shop-api' },
    sha: HEAD_SHA,
    failures: { contents: { status: 403, message: 'Resource not accessible by personal access token' } }
  });
  const view = renderRepoSearchView(outcome, { query: 'test' });

  assert.equal(outcome.state, 'partial');
  assert.match(view.text, /#19/);
  assert.match(view.text, /Issues: read|Contents: read/);
  assert.ok(view.text.length <= 4096);
});

test('plugin routes the guide callback through the shared policy as a READ action', async () => {
  const { createGitHubPlugin } = await import('../src/plugins/github/plugin.js');
  const { githubPluginManifest } = await import('../src/plugins/github/manifest.js');
  const original = globalThis.fetch;
  const { github, fetchImpl } = stubGitHub();
  globalThis.fetch = fetchImpl;
  try {
    assert.equal(githubPluginManifest.actions['github.repo.guide'].risk, 'READ');
    assert.equal(githubPluginManifest.actions['github.repo.search'].risk, 'READ');

    const plugin = createGitHubPlugin({ github, menu: makeMenu() });
    const route = plugin.resolveCallback(`guide:810000101`, { isOwner: true });

    assert.ok(route, 'guide:<repoId> must resolve');
    assert.equal(route.actionId, 'github.repo.guide');
    const view = await route.execute();
    assert.match(view.text, /از کجا شروع کنم/);
  } finally {
    globalThis.fetch = original;
  }
});

test('an unknown guide callback shape never resolves to an action', async () => {
  const { createGitHubPlugin } = await import('../src/plugins/github/plugin.js');
  const { github } = stubGitHub();
  const plugin = createGitHubPlugin({ github, menu: makeMenu() });

  for (const data of ['guide:', 'guide:abc', 'guide:1:2', 'guidex:1']) {
    const route = plugin.resolveCallback(data, { isOwner: true });
    assert.notEqual(route?.actionId, 'github.repo.guide', `unexpected route for ${data}`);
  }
});

test('the repository page offers the guide entry point and repeats do not re-read the provider', async () => {
  const { createGitHubPlugin } = await import('../src/plugins/github/plugin.js');
  const original = globalThis.fetch;
  const stub = stubGitHub();
  globalThis.fetch = stub.fetchImpl;
  try {
    const plugin = createGitHubPlugin({ github: stub.github, menu: makeMenu() });

    const repoRoute = plugin.resolveCallback('repo:810000101', { isOwner: true });
    const view = await repoRoute.execute();
    const callbacks = view.reply_markup.inline_keyboard.flat().map(button => button.callback_data);
    assert.ok(callbacks.includes('guide:810000101'), 'repository page must expose the guide');

    const guideRoute = plugin.resolveCallback('guide:810000101', { isOwner: true });
    await guideRoute.execute();
    const treeCallsAfterFirst = stub.calls.filter(url => url.includes('/git/trees/')).length;
    await guideRoute.execute();
    const treeCallsAfterSecond = stub.calls.filter(url => url.includes('/git/trees/')).length;

    assert.equal(treeCallsAfterFirst, 1, 'the first guide build reads the tree once');
    assert.equal(treeCallsAfterSecond, 1, 'the second build must be served from the guide cache');
  } finally {
    globalThis.fetch = original;
  }
});
