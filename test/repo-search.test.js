import { test } from 'node:test';
import assert from 'node:assert/strict';

import { normalizeQuery, searchRepos, searchIssues, searchFiles, searchAll } from '../src/core/repo-search.js';

const SHA = '3f19a0c7d8b5e2146c9a7f0d3b8e5a1c6d2f4b90';
const REPO = { id: '810000101', fullName: 'octo-owner/shop-api', htmlUrl: 'https://github.com/octo-owner/shop-api' };

const REPOS = [
  { id: '1', fullName: 'octo-owner/shop-api', name: 'shop-api', description: 'فروشگاه سفارش‌ها', private: false, htmlUrl: 'https://github.com/octo-owner/shop-api' },
  { id: '2', fullName: 'octo-owner/billing-service', name: 'billing-service', description: 'Billing worker', private: true, htmlUrl: 'https://github.com/octo-owner/billing-service' },
  { id: '3', fullName: 'octo-owner/gadget', name: 'gadget', description: '', private: false, htmlUrl: 'https://github.com/octo-owner/gadget' }
];

const ISSUES = [
  { number: 12, title: 'تست شکست‌خورده در سفارش‌ها', state: 'open', url: 'https://github.com/octo-owner/shop-api/issues/12' },
  { number: 19, title: 'flaky auth test', state: 'open', url: 'https://github.com/octo-owner/shop-api/issues/19' }
];

const TREE = [
  { path: 'src/app.js', type: 'file' },
  { path: 'src/orders/checkout.js', type: 'file' },
  { path: 'test/orders.test.js', type: 'file' },
  { path: 'docs/guide.md', type: 'file' }
];

test('normalizeQuery folds Persian variants, ZWNJ and case so search is predictable', () => {
  assert.equal(normalizeQuery('  تست‌ها  '), 'تست ها');
  assert.equal(normalizeQuery('علي'), normalizeQuery('علی'), 'Arabic yeh and Persian yeh must match');
  assert.equal(normalizeQuery('كتاب'), normalizeQuery('کتاب'), 'Arabic kaf and Persian kaf must match');
  assert.equal(normalizeQuery('SHOP-API'), 'shop-api');
  assert.equal(normalizeQuery(''), '');
});

test('Latin query finds a repository by name and keeps a valid link', () => {
  const results = searchRepos('shop', REPOS);

  assert.equal(results.length, 1);
  assert.equal(results[0].type, 'repo');
  assert.equal(results[0].repoFullName, 'octo-owner/shop-api');
  assert.equal(results[0].url, 'https://github.com/octo-owner/shop-api');
});

test('Persian query finds a repository by its Persian description', () => {
  const results = searchRepos('فروشگاه', REPOS);

  assert.deepEqual(results.map(item => item.repoFullName), ['octo-owner/shop-api']);
});

test('repository search is limited to the repositories the requester may see', () => {
  const results = searchRepos('billing', REPOS, { accessibleRepoIds: ['1', '3'] });
  assert.deepEqual(results, [], 'a private repository outside the access list must not appear');

  const allowed = searchRepos('billing', REPOS, { accessibleRepoIds: ['1', '2', '3'] });
  assert.deepEqual(allowed.map(item => item.repoFullName), ['octo-owner/billing-service']);
});

test('issue search matches Persian and Latin titles and returns typed results', () => {
  const fa = searchIssues('تست', ISSUES, { repo: REPO });
  const en = searchIssues('flaky', ISSUES, { repo: REPO });

  assert.deepEqual(fa.map(item => item.number), [12]);
  assert.deepEqual(en.map(item => item.number), [19]);
  assert.equal(fa[0].type, 'issue');
  assert.equal(fa[0].url, 'https://github.com/octo-owner/shop-api/issues/12');
});

test('file search matches a path or a filename and links to the pinned commit', () => {
  const byName = searchFiles('checkout', TREE, { repo: REPO, sha: SHA });
  const byPath = searchFiles('test/', TREE, { repo: REPO, sha: SHA });

  assert.deepEqual(byName.map(item => item.path), ['src/orders/checkout.js']);
  assert.deepEqual(byPath.map(item => item.path), ['test/orders.test.js']);
  assert.equal(byName[0].type, 'file');
  assert.equal(byName[0].url, `https://github.com/octo-owner/shop-api/blob/${SHA}/src/orders/checkout.js`);
});

test('file search without a resolved SHA gives no link instead of a moving branch link', () => {
  const results = searchFiles('checkout', TREE, { repo: REPO, sha: null });

  assert.equal(results.length, 1);
  assert.equal(results[0].url, null);
  assert.ok(results[0].reason);
});

test('an empty query returns nothing instead of dumping every result', () => {
  assert.deepEqual(searchRepos('', REPOS), []);
  assert.deepEqual(searchIssues('   ', ISSUES, { repo: REPO }), []);
  assert.deepEqual(searchFiles('', TREE, { repo: REPO, sha: SHA }), []);
});

test('searchAll merges typed results and keeps them bounded', () => {
  const outcome = searchAll({ query: 'test', repositories: REPOS, issues: ISSUES, tree: TREE, repo: REPO, sha: SHA });

  assert.equal(outcome.state, 'ok');
  assert.ok(outcome.results.length > 0);
  assert.ok(outcome.results.length <= 12);
  assert.ok(outcome.results.some(item => item.type === 'file'));
  assert.ok(outcome.results.some(item => item.type === 'issue'));
  for (const result of outcome.results) {
    assert.ok(['repo', 'issue', 'file'].includes(result.type));
    assert.equal(typeof result.repoFullName, 'string');
    assert.ok(result.url, 'every result must carry a link');
  }
});

test('searchAll reports an explicit empty state with a next step', () => {
  const outcome = searchAll({ query: 'zzzznomatch', repositories: REPOS, issues: ISSUES, tree: TREE, repo: REPO, sha: SHA });

  assert.equal(outcome.state, 'empty');
  assert.deepEqual(outcome.results, []);
  assert.ok(outcome.message);
});

test('a missing permission is reported as a named gap, not a generic failure', () => {
  const outcome = searchAll({
    query: 'test',
    repositories: REPOS,
    issues: null,
    tree: TREE,
    repo: REPO,
    sha: SHA,
    failures: { issues: { status: 403, message: 'Resource not accessible by personal access token' } }
  });

  assert.equal(outcome.state, 'partial');
  assert.ok(outcome.problems.length === 1);
  assert.equal(outcome.problems[0].area, 'issues');
  assert.equal(outcome.problems[0].missingPermission, 'Issues: read');
  assert.ok(outcome.results.length > 0, 'the reachable areas must still return results');
});

test('searchAll never mixes results from a repository outside the access boundary', () => {
  const outcome = searchAll({
    query: 'billing',
    repositories: REPOS,
    issues: [],
    tree: [],
    repo: REPO,
    sha: SHA,
    accessibleRepoIds: ['1']
  });

  assert.deepEqual(outcome.results, []);
  assert.equal(JSON.stringify(outcome).includes('billing-service'), false);
});

test('searchAll honours a repository-level permission failure without inventing data', () => {
  const outcome = searchAll({
    query: 'test',
    repositories: REPOS,
    issues: [],
    tree: [],
    repo: REPO,
    sha: SHA,
    failures: { contents: { status: 404, message: 'Not Found' } }
  });

  assert.ok(outcome.problems.some(problem => problem.area === 'contents'));
  assert.equal(outcome.problems.find(problem => problem.area === 'contents').missingPermission, 'Contents: read');
  assert.equal(outcome.results.some(result => result.type === 'file'), false);
});
