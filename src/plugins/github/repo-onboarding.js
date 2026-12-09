// Slice A2/A3 — orchestration and Telegram rendering for repository onboarding.
//
// The provider is only read here; every decision about what may be shown lives in
// core/repo-guide.js and core/repo-search.js. Rendering is bounded, escaped and
// keeps technical values (SHA, paths, commands) in isolated LTR islands.

import { buildRepoGuide, parseRepoRef, EXTRACTOR_VERSION } from '../../core/repo-guide.js';
import { repoGuideCacheKey } from '../../core/repo-guide-cache.js';
import { redactText } from '../../core/redact.js';

export const GUIDE_ACTION = 'github.repo.guide';
export const SEARCH_ACTION = 'github.repo.search';

const README_CANDIDATES = ['README.md', 'README', 'readme.md', 'Readme.md', 'README.markdown', 'README.rst'];
const MANIFEST_CANDIDATES = [
  'package.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb',
  'pyproject.toml', 'requirements.txt', 'poetry.lock', 'setup.py',
  'go.mod', 'Cargo.toml', 'Gemfile', 'composer.json', 'pom.xml', 'Dockerfile'
];
const MANIFEST_READ_LIMIT = 5;
const FILE_TEXT_LIMIT = 16_000;
const MESSAGE_LIMIT = 4096;
const LRM = '\u200e';

const escapeHtml = value => String(value ?? '')
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;');

/** Technical values are wrapped in an LTR island so RTL text cannot reorder them. */
const ltr = value => `${LRM}<code>${escapeHtml(value)}</code>${LRM}`;
const link = (href, label) => (href ? `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>` : escapeHtml(label));

function clip(text, limit = MESSAGE_LIMIT) {
  const value = String(text);
  if (value.length <= limit) return value;
  return `${value.slice(0, limit - 24)}\n…<i>متن کوتاه شد</i>`;
}

/**
 * Read only what the guide needs, all at one resolved SHA:
 * default branch → head SHA → recursive tree → README + manifests.
 */
export async function loadRepoGuide({
  github,
  repoRef,
  cache = null,
  accessBoundary = 'owner',
  extractorVersion = EXTRACTOR_VERSION,
  limits = {}
} = {}) {
  if (!github) throw new Error('GitHub client is required');
  const parsed = parseRepoRef(typeof repoRef === 'object' ? repoRef?.fullName : repoRef);
  const repository = parsed.kind === 'id'
    ? await github.getRepository(parsed.id)
    : await github.getRepositoryByFullName(parsed.fullName);
  const fullName = repository.fullName || parsed.fullName;
  // Every later provider call uses the numeric id: the adapter resolves it to
  // /repositories/<id>, so a re-named or transferred repository still reads correctly.
  const repoRefForReads = repository.id ?? parsed.id ?? fullName;
  const branch = repository.defaultBranch || 'main';
  const snapshot = await github.getBranchSnapshot(repoRefForReads, branch);
  const sha = snapshot.headSha;

  const cacheKey = cache
    ? repoGuideCacheKey({ accessBoundary, repoId: repository.id, sha, extractorVersion })
    : null;
  if (cacheKey) {
    const hit = cache.get(cacheKey);
    if (hit) return hit;
  }

  const treeResult = await github.listTreeRecursive(repoRefForReads, snapshot.treeSha);
  const tree = treeResult.entries;
  const present = new Set(tree.map(item => item.path));

  const readmePath = README_CANDIDATES.find(path => present.has(path)) || null;
  const manifestPaths = MANIFEST_CANDIDATES.filter(path => present.has(path) && path !== readmePath).slice(0, MANIFEST_READ_LIMIT);

  const [readmeFile, ...manifestFiles] = await Promise.all([
    readmePath ? github.getOptionalFileAtRef(repoRefForReads, readmePath, sha) : Promise.resolve(null),
    ...manifestPaths.map(path => github.getOptionalFileAtRef(repoRefForReads, path, sha).catch(() => null))
  ]);

  const manifests = {};
  manifestFiles.forEach((file, index) => {
    if (file?.text) manifests[manifestPaths[index]] = String(file.text).slice(0, FILE_TEXT_LIMIT);
  });

  const guide = buildRepoGuide({
    repository,
    sources: {
      sha,
      readmePath: readmeFile ? readmePath : null,
      readmeText: readmeFile?.text ? String(readmeFile.text).slice(0, FILE_TEXT_LIMIT) : null,
      manifests,
      tree,
      treeTruncated: treeResult.truncated
    },
    limits
  });

  if (cacheKey) cache.set(cacheKey, guide);
  return guide;
}

/** Telegram view for the guide. Commands are copy-only; the Worker never runs them. */
export function renderRepoGuideView(guide = {}) {
  const lines = [];
  const lock = guide.private ? ' 🔒' : '';
  const shortSha = String(guide.sha || '').slice(0, 7);

  lines.push(`📖 <b>از کجا شروع کنم؟ — ${escapeHtml(guide.fullName || '')}</b>${lock}`);
  lines.push(`${ltr(shortSha)} · ${ltr(guide.defaultBranch || '-')} · ${link(guide.htmlUrl, 'GitHub')}`);
  lines.push('➖➖➖➖➖➖➖➖➖➖');

  lines.push('<b>هدف پروژه</b>');
  lines.push(guide.purpose ? escapeHtml(guide.purpose) : '<i>README در این مخزن پیدا نشد؛ هدف پروژه مستند نشده است.</i>');

  lines.push('');
  lines.push('<b>Stack</b>');
  lines.push(guide.stack?.length
    ? guide.stack.map(item => `${escapeHtml(item.label)} (${escapeHtml(item.evidence)})`).join(' · ')
    : '<i>شناسایی نشد.</i>');

  lines.push('');
  lines.push('<b>دستورهای مستند</b> <i>(فقط برای خواندن و کپی؛ ربات اجرا نمی‌کند)</i>');
  if (guide.commands?.length) {
    for (const item of guide.commands.slice(0, 8)) {
      lines.push(`• ${ltr(item.command)} — ${escapeHtml(item.source)}`);
    }
  } else {
    lines.push('<i>در README یا manifest دستوری مستند نشده است؛ حدس زده نشد.</i>');
  }

  lines.push('');
  lines.push('<b>ورودی کد</b>');
  if (guide.entryPoints?.length) {
    for (const item of guide.entryPoints.slice(0, 6)) {
      lines.push(`• ${link(item.url, item.path)} — ${escapeHtml(item.evidence)}`);
    }
  } else {
    lines.push('<i>ورودی مشخصی از manifest یا مسیر متعارف پیدا نشد.</i>');
  }

  lines.push('');
  lines.push(`<b>تست‌ها</b>${guide.testsTotal ? ` (${guide.testsTotal})` : ''}`);
  if (guide.tests?.length) {
    for (const item of guide.tests.slice(0, 8)) lines.push(`• ${link(item.url, item.path)}`);
    if (guide.testsTotal > guide.tests.length) {
      lines.push(`<i>${guide.tests.length} از ${guide.testsTotal} فایل نمایش داده شد.</i>`);
    }
  } else {
    lines.push('<i>فایل تستی در درخت شناسایی نشد؛ این یعنی «شناسایی نشد»، نه «تست وجود ندارد».</i>');
  }

  if (guide.structure?.length) {
    lines.push('');
    lines.push('<b>ساختار سطح اول</b>');
    lines.push(guide.structure.slice(0, 20).map(item => ltr(item.path)).join(' · '));
  }

  if (guide.states?.tree === 'truncated') {
    lines.push('');
    lines.push('⚠️ <i>درخت فایل ناقص خوانده شد؛ فهرست بالا کامل نیست.</i>');
  }

  if (guide.notes?.length) {
    lines.push('');
    for (const note of guide.notes.slice(0, 6)) lines.push(`⚠️ <i>${escapeHtml(redactText(note))}</i>`);
  }

  return {
    text: clip(lines.join('\n')),
    reply_markup: {
      inline_keyboard: [[
        { text: '🔄 بروزرسانی', callback_data: `guide:${guide.repoId}` },
        { text: '🔙 پروژه', callback_data: `repo:${guide.repoId}` }
      ]]
    }
  };
}

/** Telegram view for search: typed rows, real links, and named permission gaps. */
export function renderRepoSearchView(outcome = {}, { query = '' } = {}) {
  const lines = [];
  lines.push(`🔎 <b>جست‌وجو</b> — ${ltr(query)}`);
  lines.push('➖➖➖➖➖➖➖➖➖➖');

  if (outcome.results?.length) {
    for (const result of outcome.results.slice(0, 12)) {
      if (result.type === 'repo') {
        lines.push(`📦 ${link(result.url, result.label)}${result.private ? ' 🔒' : ''}`);
      } else if (result.type === 'issue') {
        lines.push(`🐛 ${link(result.url, `#${result.number} ${result.label}`)}`);
      } else {
        lines.push(`📄 ${link(result.url, result.path)}`);
      }
    }
  }

  if (outcome.message) {
    lines.push('');
    lines.push(`<i>${escapeHtml(redactText(outcome.message))}</i>`);
  }

  if (outcome.problems?.length) {
    lines.push('');
    lines.push('<b>دسترسی ناقص</b>');
    for (const problem of outcome.problems.slice(0, 4)) {
      lines.push(`⚠️ ${escapeHtml(problem.missingPermission)} — ${escapeHtml(redactText(problem.message))}`);
    }
  }

  return { text: clip(lines.join('\n')), reply_markup: { inline_keyboard: [] } };
}
