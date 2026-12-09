// Slice A2 — "از کجا شروع کنم؟" repository guide.
//
// Everything here is deterministic: no model, no network. The caller resolves the
// default branch to an exact commit SHA and hands over bounded provider sources;
// this module decides what is safe to publish and what must be reported as missing.
//
// Rules taken from the V3 handbook:
// - links are pinned to the resolved SHA, never to a moving branch
// - a command is only surfaced when it is documented in a manifest or the README
// - a missing README or an undocumented command is stated, never guessed
// - README text is external data: it is redacted before it can reach a message
// - the output is bounded so one huge repository cannot flood a chat

import { redactText } from './redact.js';

export const EXTRACTOR_VERSION = 1;

const FULL_SHA = /^[a-f0-9]{40}$/i;
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

export const LIMITS = Object.freeze({
  purposeChars: 280,
  commands: 8,
  entryPoints: 6,
  tests: 8,
  structure: 20
});

/**
 * A1 — resolve user input to a GitHub repository identity.
 * Accepts a full GitHub URL, an `owner/repo` slug, and tolerates the usual
 * GitHub URL tails (`/tree/...`, `/issues/12`, `.git`, trailing slash).
 * Anything on another host, or with a path that cannot be a repository, is rejected.
 */
export function parseRepoRef(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('GitHub repository reference is required');
  if (/\s/.test(raw)) throw new Error('GitHub repository reference contains whitespace');

  if (/^\d+$/.test(raw)) {
    return { kind: 'id', id: raw, owner: null, repo: null, fullName: null };
  }

  let owner;
  let repo;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('GitHub repository URL is invalid');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('GitHub repository URL must be http(s)');
    if (!GITHUB_HOSTS.has(url.hostname.toLowerCase())) throw new Error('Only GitHub repository URLs on github.com can be resolved');
    const segments = url.pathname.split('/').map(segment => segment.trim()).filter(Boolean);
    if (segments.length < 2) throw new Error('GitHub repository URL must contain owner and repository');
    [owner, repo] = segments;
  } else {
    const segments = raw.split('/');
    if (segments.length !== 2) throw new Error('GitHub repository reference must be owner/repository');
    [owner, repo] = segments;
  }

  const cleanOwner = String(owner || '').replace(/\.git$/i, '');
  const cleanRepo = String(repo || '').replace(/\.git$/i, '');

  if (!OWNER_PATTERN.test(cleanOwner)) throw new Error('GitHub repository owner is invalid');
  if (!REPO_PATTERN.test(cleanRepo) || cleanRepo === '.' || cleanRepo === '..') {
    throw new Error('GitHub repository name is invalid');
  }

  return {
    kind: /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? 'url' : 'slug',
    owner: cleanOwner,
    repo: cleanRepo,
    fullName: `${cleanOwner}/${cleanRepo}`
  };
}

/** First real paragraph of a README: no title, no badge-only lines, no code fences. */
function extractPurpose(readmeText) {
  if (!readmeText) return null;
  const lines = String(readmeText).split('\n');
  const paragraph = [];
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      if (paragraph.length) break;
      continue;
    }
    if (inFence) continue;
    if (!trimmed) {
      if (paragraph.length) break;
      continue;
    }
    if (trimmed.startsWith('#')) {
      if (paragraph.length) break;
      continue;
    }
    if (/^\[!\[|^!\[|^\[!\[|^<p align|^<img|^---$|^===+$/.test(trimmed)) continue;
    paragraph.push(trimmed);
  }

  if (!paragraph.length) return null;
  const text = redactText(paragraph.join(' ').replace(/\s+/g, ' ').trim());
  if (!text) return null;
  if (text.length <= LIMITS.purposeChars) return text;
  return `${text.slice(0, LIMITS.purposeChars - 1).trimEnd()}…`;
}

const STACKS = [
  { id: 'node', label: 'Node.js', files: ['package.json'] },
  { id: 'python', label: 'Python', files: ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'] },
  { id: 'go', label: 'Go', files: ['go.mod'] },
  { id: 'rust', label: 'Rust', files: ['Cargo.toml'] },
  { id: 'ruby', label: 'Ruby', files: ['Gemfile'] },
  { id: 'php', label: 'PHP', files: ['composer.json'] },
  { id: 'java', label: 'Java/Kotlin', files: ['pom.xml', 'build.gradle', 'build.gradle.kts'] },
  { id: 'dotnet', label: '.NET', files: ['*.csproj', '*.sln'] },
  { id: 'container', label: 'Container', files: ['Dockerfile'] }
];

function detectStack(fileNames) {
  const present = new Set(fileNames);
  const stack = [];
  for (const candidate of STACKS) {
    const match = candidate.files.find(file => (file.startsWith('*.')
      ? [...present].some(name => name.endsWith(file.slice(1)))
      : present.has(file)));
    if (match) stack.push({ id: candidate.id, label: candidate.label, evidence: match });
  }
  return stack;
}

function packageManager(present) {
  if (present.has('pnpm-lock.yaml')) return 'pnpm';
  if (present.has('yarn.lock')) return 'yarn';
  if (present.has('bun.lockb')) return 'bun';
  return 'npm';
}

const SCRIPT_KINDS = [
  { kind: 'dev', names: ['dev', 'start', 'serve'] },
  { kind: 'test', names: ['test', 'tests', 'test:unit'] },
  { kind: 'build', names: ['build', 'compile'] },
  { kind: 'lint', names: ['lint', 'typecheck', 'check'] }
];

function commandsFromManifests(manifests, present) {
  const commands = [];
  const packageJson = manifests['package.json'];
  if (packageJson) {
    let parsed;
    try {
      parsed = JSON.parse(packageJson);
    } catch {
      parsed = null;
    }
    const scripts = parsed?.scripts && typeof parsed.scripts === 'object' ? parsed.scripts : {};
    const manager = packageManager(present);
    for (const { kind, names } of SCRIPT_KINDS) {
      const script = names.find(name => typeof scripts[name] === 'string');
      if (!script) continue;
      commands.push({
        command: `${manager} run ${script}`,
        kind,
        source: `package.json#scripts.${script}`
      });
    }
  }
  return commands;
}

const README_COMMAND = /^(npm|npx|pnpm|yarn|bun|node|deno|go|cargo|rustc|python3?|pip3?|poetry|uv|pytest|tox|make|docker|composer|bundle|gradle|mvn|dotnet)\b/;

function commandsFromReadme(readmeText) {
  if (!readmeText) return [];
  const commands = [];
  let inFence = false;

  for (const line of String(readmeText).split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) continue;
    if (!trimmed || trimmed.startsWith('#')) continue;
    const command = redactText(trimmed.replace(/^\$\s*/, ''));
    if (!README_COMMAND.test(command)) continue;
    if (commands.some(item => item.command === command)) continue;
    commands.push({ command, kind: /test|pytest|tox/i.test(command) ? 'test' : 'documented', source: 'README' });
  }
  return commands;
}

const CONVENTIONAL_ENTRIES = [
  'src/index.js', 'index.js', 'src/main.js', 'main.js', 'src/app.js', 'app.js',
  'src/server.js', 'server.js', 'main.py', 'app.py', 'src/main.py', 'manage.py',
  'main.go', 'cmd/main.go', 'src/main.rs', 'index.ts', 'src/index.ts'
];

function entryPointsFor(manifests, present) {
  const entries = [];
  const packageJson = manifests['package.json'];
  if (packageJson) {
    try {
      const parsed = JSON.parse(packageJson);
      for (const field of ['main', 'module']) {
        const value = parsed?.[field];
        if (typeof value !== 'string') continue;
        const path = value.replace(/^\.\//, '');
        if (!present.has(path)) continue;
        if (entries.some(item => item.path === path)) continue;
        entries.push({ path, evidence: `package.json#${field}` });
      }
    } catch {
      // A malformed manifest is a data problem, not a reason to guess an entry point.
    }
  }
  for (const path of CONVENTIONAL_ENTRIES) {
    if (!present.has(path)) continue;
    if (entries.some(item => item.path === path)) continue;
    entries.push({ path, evidence: 'مسیر متعارف موجود در درخت' });
  }
  return entries.slice(0, LIMITS.entryPoints);
}

const TEST_FILE = /(^|\/)(test|tests|__tests__|spec|specs)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.(py|go|rb)$|(^|\/)test_.*\.py$/;

function testsFor(tree) {
  const paths = tree
    .filter(item => item.type === 'file' && TEST_FILE.test(item.path))
    .map(item => item.path)
    .sort();
  return { paths, total: paths.length };
}

/**
 * A2 — compose the guide from a repository identity plus bounded provider sources.
 * `sources` must already carry the resolved `sha` and only the files the caller read.
 */
export function buildRepoGuide({ repository, sources = {}, limits = {} } = {}) {
  if (!repository || typeof repository !== 'object') throw new Error('Repository identity is required');
  const sha = String(sources.sha || '');
  if (!FULL_SHA.test(sha)) throw new Error('Repository guide requires a resolved commit SHA');

  const bounds = { ...LIMITS, ...limits };
  const tree = Array.isArray(sources.tree) ? sources.tree : [];
  const manifests = sources.manifests && typeof sources.manifests === 'object' ? sources.manifests : {};
  const present = new Set(tree.map(item => item.path));
  const fileNames = tree.filter(item => !item.path.includes('/')).map(item => item.path);
  const htmlUrl = String(repository.htmlUrl || '').replace(/\/$/, '');
  const blobBase = htmlUrl ? `${htmlUrl}/blob/${sha}` : null;
  const notes = [];

  const readmeText = sources.readmeText ? redactText(String(sources.readmeText).slice(0, 12_000)) : '';
  const purpose = extractPurpose(readmeText);
  if (!sources.readmePath || !readmeText) notes.push('README در این مخزن پیدا نشد؛ هدف پروژه از فایل مستند نشده است.');

  const commands = [...commandsFromManifests(manifests, new Set([...fileNames, ...present]))]
    .concat(commandsFromReadme(readmeText));
  const seen = new Set();
  const boundedCommands = [];
  for (const item of commands) {
    if (seen.has(item.command)) continue;
    seen.add(item.command);
    boundedCommands.push(item);
    if (boundedCommands.length >= bounds.commands) break;
  }
  if (!boundedCommands.length) notes.push('دستور اجرا یا تست در README و manifest مستند نشده است؛ حدس زده نشد.');

  const entryPoints = entryPointsFor(manifests, present).map(item => ({
    ...item,
    url: blobBase ? `${blobBase}/${item.path.split('/').map(encodeURIComponent).join('/')}` : null
  }));

  const { paths: testPaths, total: testsTotal } = testsFor(tree);
  const tests = testPaths.slice(0, bounds.tests).map(path => ({
    path,
    url: blobBase ? `${blobBase}/${path.split('/').map(encodeURIComponent).join('/')}` : null
  }));
  if (testsTotal > tests.length) notes.push(`فقط ${tests.length} فایل تست از ${testsTotal} فایل نمایش داده می‌شود.`);
  if (!testsTotal) notes.push('فایل تستی در درخت شناسایی نشد؛ نبودن تست یعنی «شناسایی نشد»، نه «تست وجود ندارد».');

  const structure = tree
    .filter(item => item.path.split('/').length === 1)
    .slice(0, bounds.structure)
    .map(item => ({ path: item.path, type: item.type }));

  if (sources.treeTruncated) notes.push('درخت فایل ناقص خوانده شد؛ فهرست زیر کامل نیست.');

  return {
    extractorVersion: EXTRACTOR_VERSION,
    repoId: String(repository.id ?? ''),
    fullName: String(repository.fullName || ''),
    private: Boolean(repository.private),
    description: redactText(repository.description || ''),
    defaultBranch: String(repository.defaultBranch || ''),
    sha,
    htmlUrl,
    purpose,
    stack: detectStack(fileNames),
    commands: boundedCommands,
    entryPoints,
    tests,
    testsTotal,
    structure,
    links: { repo: htmlUrl || null, blobBase },
    states: {
      readme: sources.readmePath && readmeText ? 'present' : 'missing',
      commands: boundedCommands.length ? 'documented' : 'not_documented',
      tree: sources.treeTruncated ? 'truncated' : 'complete'
    },
    notes
  };
}
