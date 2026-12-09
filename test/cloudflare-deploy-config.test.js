import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('production deploy builds Studio assets before the only Worker deployment', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/deploy.yml', import.meta.url),
    'utf8'
  );
  const install = workflow.indexOf('npm ci --no-audit --no-fund');
  const build = workflow.indexOf('npm run build:web');
  const deploy = workflow.indexOf('deploy --tag "$DEPLOY_COMMIT_SHA"');
  assert.ok(install >= 0 && install < build && build < deploy);
  assert.doesNotMatch(workflow, /secret (?:put|bulk)/);
  assert.doesNotMatch(workflow, /echo\s+\$CLOUDFLARE_API_TOKEN/);
});
