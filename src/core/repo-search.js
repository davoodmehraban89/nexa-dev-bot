// Slice A3 — repository search across repositories, issues and file paths.
//
// Rules:
// - input is user text and therefore data: normalized, never interpolated into a URL
// - an empty query returns nothing (never a dump of everything)
// - results outside the caller's access boundary are dropped before they can be shown
// - a missing GitHub permission is reported by name, not as a generic failure

import { redactText } from './redact.js';

const MAX_RESULTS = 12;
const MIN_QUERY = 2;

const PERMISSION_BY_AREA = Object.freeze({
  issues: 'Issues: read',
  contents: 'Contents: read',
  repositories: 'Metadata: read',
  search: 'Contents: read'
});

/** Fold Arabic/Persian letter variants, ZWNJ and case so Persian queries match reliably. */
export function normalizeQuery(value) {
  return String(value ?? '')
    .replace(/\u200c/g, ' ')
    .replace(/[\u064a\u0649]/g, '\u06cc')
    .replace(/\u0643/g, '\u06a9')
    .replace(/[\u064b-\u0652]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const usable = query => normalizeQuery(query).length >= MIN_QUERY;

function blobUrl(repo, sha, path) {
  if (!repo?.htmlUrl || !/^[a-f0-9]{40}$/i.test(String(sha || ''))) return null;
  const encoded = String(path).split('/').map(encodeURIComponent).join('/');
  return `${String(repo.htmlUrl).replace(/\/$/, '')}/blob/${sha}/${encoded}`;
}

export function searchRepos(query, repositories = [], { accessibleRepoIds = null, limit = MAX_RESULTS } = {}) {
  if (!usable(query)) return [];
  const needle = normalizeQuery(query);
  const allowed = Array.isArray(accessibleRepoIds) ? new Set(accessibleRepoIds.map(String)) : null;

  return repositories
    .filter(repo => (allowed ? allowed.has(String(repo.id)) : true))
    .map(repo => {
      const name = normalizeQuery(repo.fullName);
      const description = normalizeQuery(repo.description);
      const shortName = normalizeQuery(repo.name);
      let matchedOn = null;
      if (name.includes(needle)) matchedOn = 'fullName';
      else if (shortName.includes(needle)) matchedOn = 'name';
      else if (description.includes(needle)) matchedOn = 'description';
      if (!matchedOn) return null;
      return {
        type: 'repo',
        id: String(repo.id),
        repoFullName: repo.fullName,
        label: redactText(repo.fullName),
        private: Boolean(repo.private),
        url: repo.htmlUrl || null,
        matchedOn
      };
    })
    .filter(Boolean)
    .slice(0, limit);
}

export function searchIssues(query, issues = [], { repo = null, limit = MAX_RESULTS } = {}) {
  if (!usable(query)) return [];
  const needle = normalizeQuery(query);

  return issues
    .map(issue => ({
      type: 'issue',
      repoFullName: repo?.fullName || '',
      number: issue.number,
      label: redactText(issue.title || `#${issue.number}`),
      state: issue.state || '',
      url: issue.url || null,
      matchedOn: 'title'
    }))
    .filter(item => usable(item.label) && normalizeQuery(item.label).includes(needle))
    .slice(0, limit);
}

export function searchFiles(query, tree = [], { repo = null, sha = null, limit = MAX_RESULTS } = {}) {
  if (!usable(query)) return [];
  const needle = normalizeQuery(query);

  return tree
    .filter(item => item?.type !== 'dir')
    .map(item => {
      const path = normalizeQuery(item.path);
      const name = normalizeQuery(String(item.path).split('/').pop());
      let matchedOn = null;
      if (name.includes(needle)) matchedOn = 'name';
      else if (path.includes(needle)) matchedOn = 'path';
      if (!matchedOn) return null;
      const url = blobUrl(repo, sha, item.path);
      return {
        type: 'file',
        repoFullName: repo?.fullName || '',
        path: item.path,
        label: item.path,
        url,
        matchedOn,
        reason: url ? 'پیوند روی همین Commit ثابت است.' : 'SHA این جست‌وجو Resolve نشده بود؛ بدون پیوند نمایش داده می‌شود.'
      };
    })
    .filter(Boolean)
    .slice(0, limit);
}

function problemFor(area, failure) {
  const status = Number(failure?.status);
  const missingPermission = PERMISSION_BY_AREA[area] || 'Contents: read';
  const notFound = status === 404;
  return {
    area,
    status: Number.isFinite(status) ? status : null,
    missingPermission,
    message: notFound
      ? `دسترسی ${missingPermission} یا وجود این بخش تأیید نشد (GitHub پاسخ 404 داد؛ 404 همیشه یعنی «وجود ندارد» نیست).`
      : `دسترسی ${missingPermission} تأیید نشد (GitHub پاسخ ${status || 'نامشخص'} داد).`
  };
}

/**
 * A3 — merge typed results from every reachable area.
 * `failures` maps an area to the provider error that area produced, so a missing
 * permission degrades one area instead of breaking the whole search.
 */
export function searchAll({
  query,
  repositories = [],
  issues = [],
  tree = [],
  repo = null,
  sha = null,
  accessibleRepoIds = null,
  failures = {}
} = {}) {
  if (!usable(query)) {
    return { state: 'empty', results: [], problems: [], message: 'عبارت جست‌وجو خالی یا کوتاه‌تر از دو نویسه است.' };
  }

  const problems = [];
  const results = [];

  if (failures.repositories) problems.push(problemFor('repositories', failures.repositories));
  else results.push(...searchRepos(query, repositories, { accessibleRepoIds }));

  if (failures.issues) problems.push(problemFor('issues', failures.issues));
  else if (Array.isArray(issues)) results.push(...searchIssues(query, issues, { repo }));

  if (failures.contents) problems.push(problemFor('contents', failures.contents));
  else if (Array.isArray(tree)) results.push(...searchFiles(query, tree, { repo, sha }));

  const bounded = results.slice(0, MAX_RESULTS);
  if (!bounded.length) {
    return {
      state: problems.length ? 'partial' : 'empty',
      results: [],
      problems,
      message: problems.length
        ? 'در بخش‌های قابل‌دسترسی نتیجه‌ای پیدا نشد؛ بخش‌های ناموفق بالا فهرست شده‌اند.'
        : 'نتیجه‌ای پیدا نشد. می‌توانید بخش دیگری از نام فایل، مخزن یا عنوان Issue را امتحان کنید.'
    };
  }

  return {
    state: problems.length ? 'partial' : 'ok',
    results: bounded,
    problems,
    message: null
  };
}
