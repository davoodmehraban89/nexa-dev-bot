import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { redactText } from '../src/core/redact.js';

const FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'github'
);
const load = (name) =>
  JSON.parse(readFileSync(join(FIXTURE_DIR, name), 'utf8'));
const fixtureNames = readdirSync(FIXTURE_DIR).filter((name) =>
  name.endsWith('.json')
);

test('webhook fixture folder is discoverable and documented', () => {
  assert.ok(
    fixtureNames.length >= 3,
    `expected at least 3 fixtures, found ${fixtureNames.length}`
  );
  assert.ok(
    readdirSync(FIXTURE_DIR).includes('README.md'),
    'fixture folder must document the anonymization rules'
  );
});

for (const name of fixtureNames) {
  test(`fixture ${name} carries the envelope every GitHub delivery has`, () => {
    const payload = load(name);
    assert.equal(typeof payload, 'object');
    assert.ok(payload.repository, 'repository block is required');
    assert.equal(typeof payload.repository.full_name, 'string');
    assert.equal(typeof payload.repository.id, 'number');
    assert.ok(payload.sender, 'sender block is required');
    assert.equal(typeof payload.sender.login, 'string');
  });

  test(`fixture ${name} is anonymized and contains no credential material`, () => {
    const raw = readFileSync(join(FIXTURE_DIR, name), 'utf8');
    assert.equal(
      redactText(raw),
      raw,
      'a fixture must never contain a token-like string'
    );

    const payload = load(name);
    assert.equal(payload.repository.owner.login, 'octo-owner');
    assert.equal(payload.repository.full_name, 'octo-owner/sample-repo');
    assert.doesNotMatch(
      raw,
      /@(?!example\.test)[a-z0-9.-]+\.[a-z]{2,}/i,
      'all emails and hosts must use example.test'
    );
    assert.doesNotMatch(
      raw,
      /davood|mehraban/i,
      'real owner identifiers must not appear'
    );

    if (payload.hook?.config) {
      assert.equal(
        Object.hasOwn(payload.hook.config, 'secret'),
        false,
        'hook config must never store the webhook secret'
      );
    }
  });
}

test('ping fixture exposes the subscribed event list used by Connect Repo', () => {
  const payload = load('ping.json');

  assert.equal(typeof payload.zen, 'string');
  assert.ok(Array.isArray(payload.hook.events));
  for (const event of [
    'workflow_run',
    'pull_request',
    'issues',
    'release',
    'dependabot_alert',
    'secret_scanning_alert'
  ]) {
    assert.ok(
      payload.hook.events.includes(event),
      `ping hook events must include ${event}`
    );
  }
  assert.equal(payload.hook.config.content_type, 'json');
});

test('pull_request fixture is a mergeable-shape opened delivery with real SHA fields', () => {
  const payload = load('pull_request.opened.json');

  assert.equal(payload.action, 'opened');
  assert.ok(Number.isSafeInteger(payload.number));
  assert.equal(payload.pull_request.state, 'open');
  assert.match(payload.pull_request.head.sha, /^[a-f0-9]{40}$/);
  assert.match(payload.pull_request.base.sha, /^[a-f0-9]{40}$/);
  assert.equal(payload.pull_request.base.ref, 'main');
  assert.ok(payload.pull_request.changed_files > 0);
  assert.ok(Array.isArray(payload.pull_request.requested_reviewers));
});

test('workflow_run fixture is a failed completed run that CI Doctor can classify', () => {
  const payload = load('workflow_run.completed.failure.json');

  assert.equal(payload.action, 'completed');
  assert.equal(payload.workflow_run.status, 'completed');
  assert.equal(payload.workflow_run.conclusion, 'failure');
  assert.equal(payload.workflow_run.run_attempt, 1);
  assert.ok(Number.isSafeInteger(payload.workflow_run.id));
  assert.ok(Number.isSafeInteger(payload.workflow_run.run_number));
  assert.match(payload.workflow_run.head_sha, /^[a-f0-9]{40}$/);
  assert.equal(payload.workflow_run.head_branch, 'main');
  assert.equal(payload.workflow_run.path, '.github/workflows/ci.yml');
});
