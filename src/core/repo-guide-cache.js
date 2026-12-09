// Cache for repository guides (slice A5).
//
// A key must identify the access boundary, the repository, the exact commit and the
// extractor version. Storing a guide under a weaker key would let one principal read
// another principal's private data, or serve a stale guide after a force-push.

export function repoGuideCacheKey({ accessBoundary, repoId, sha, extractorVersion } = {}) {
  const boundary = String(accessBoundary ?? '').trim();
  const id = String(repoId ?? '').trim();
  const commit = String(sha ?? '').trim();
  const version = Number(extractorVersion);

  if (!boundary) throw new Error('Repository guide cache requires an access boundary');
  if (!id) throw new Error('Repository guide cache requires a repository id');
  if (!/^[a-f0-9]{40}$/i.test(commit)) throw new Error('Repository guide cache requires a commit SHA');
  if (!Number.isSafeInteger(version) || version < 1) throw new Error('Repository guide cache requires an extractor version');

  return `guide:v${version}:${boundary}:${id}:${commit.toLowerCase()}`;
}

export class RepoGuideCache {
  constructor({ ttlMs = 10 * 60_000, now = () => Date.now(), maxEntries = 200 } = {}) {
    this.ttlMs = Number(ttlMs) > 0 ? Number(ttlMs) : 10 * 60_000;
    this.now = now;
    this.maxEntries = Number(maxEntries) > 0 ? Number(maxEntries) : 200;
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key, value) {
    const name = String(key || '');
    if (!name) throw new Error('Repository guide cache key is required');
    this.entries.delete(name);
    this.entries.set(name, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
    return value;
  }

  /** Drop every entry for a repository, e.g. after a disconnect or a permission change. */
  invalidateRepo(repoId) {
    const needle = `:${String(repoId)}:`;
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.includes(needle)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear() {
    this.entries.clear();
  }

  size() {
    return this.entries.size;
  }
}
