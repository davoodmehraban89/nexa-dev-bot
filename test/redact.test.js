import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REDACTED,
  redactText,
  redactValue,
  redactError
} from '../src/core/redact.js';

const SAMPLES = [
  [
    'github classic token',
    'ghp_',
    'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
    'token'
  ],
  [
    'github fine grained token',
    'github_pat_',
    '11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF',
    'token'
  ],
  [
    'github oauth token',
    'gho_',
    'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
    'token'
  ],
  ['github app token', 'ghs_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8', 'token'],
  ['aws access key id', 'AKIA', 'IOSFODNN7EXAMPLE', 'token'],
  ['aws temporary key id', 'ASIA', 'IOSFODNN7EXAMPLE', 'token']
];

for (const [label, prefix, body] of SAMPLES) {
  test(`redacts ${label}`, () => {
    const secret = `${prefix}${body}`;
    const output = redactText(
      `provider failed with ${secret} while calling api`
    );

    assert.equal(
      output.includes(secret),
      false,
      `${label} must never survive redaction`
    );
    assert.equal(
      output.includes(prefix),
      false,
      `${label} prefix must be redacted too`
    );
    assert.match(output, /\[REDACTED\]/);
    assert.match(
      output,
      /while calling api/,
      'surrounding log text must be preserved'
    );
  });
}

test('redacts bearer credentials but keeps the scheme readable', () => {
  const credential =
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const output = redactText(
    `curl -H "Authorization: Bearer ${credential}" https://api.github.com`
  );

  assert.equal(output.includes(credential), false);
  assert.match(output, /Bearer \[REDACTED\]/);
});

test('redacts a PEM private key block without leaking its body', () => {
  const body = 'MIIEowIBAAKCAQEA1234567890abcdefghijklmnopqrstuvwxyz';
  const text = `before\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\nafter`;
  const output = redactText(text);

  assert.equal(output.includes(body), false);
  assert.match(output, /\[REDACTED\]/);
  assert.match(output, /before/);
  assert.match(output, /after/);
});

test('redacts telegram bot tokens and slack tokens', () => {
  const telegramToken = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
  const slackToken = 'xoxb-fake-value';
  const output = redactText(`bot=${telegramToken} slack=${slackToken}`);

  assert.equal(output.includes(telegramToken), false);
  assert.equal(output.includes(slackToken), false);
  assert.match(output, /\[REDACTED\]/);
});

test('redacts key=value and key: value credential shapes', () => {
  const output = redactText(
    'GET https://example.test/path?access_token=abc123def456&ref=main failed\npassword: hunter2\napi_key=zzz999'
  );

  assert.equal(output.includes('abc123def456'), false);
  assert.equal(output.includes('hunter2'), false);
  assert.equal(output.includes('zzz999'), false);
  assert.match(output, /ref=main/, 'non-secret query parameters must survive');
});

test('redacts exact known secret values that have no recognizable pattern', () => {
  const signingSecret = 'plain-signing-secret-value';
  const output = redactText(`signature mismatch for ${signingSecret}`, {
    knownSecrets: [signingSecret, '']
  });

  assert.equal(output.includes(signingSecret), false);
  assert.match(output, /\[REDACTED\]/);
});

test('redacts a truncated known secret fragment only when the full value is present', () => {
  const output = redactText('no secret here', {
    knownSecrets: ['plain-signing-secret-value']
  });

  assert.equal(output, 'no secret here');
});

test('never redacts safe engineering text such as commit SHAs, file paths and assertion diffs', () => {
  const safe =
    'run 5d1c083d326db327cc3973a9d3adecc1d8092c91 · test/auth.test.js — "expected 200, got 401" on main';
  assert.equal(redactText(safe), safe);
});

test('is idempotent for already redacted text', () => {
  const once = redactText('token=ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8');
  const twice = redactText(once);

  assert.equal(twice, once);
});

test('handles non-string and empty input without throwing', () => {
  assert.equal(redactText(undefined), '');
  assert.equal(redactText(null), '');
  assert.equal(redactText(42), '42');
  assert.equal(redactText(''), '');
});

test('bounds output length after redaction so a partially cut secret can never leak', () => {
  const secret = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const output = redactText(`${'x'.repeat(50)}${secret}`, { maxLength: 40 });

  assert.ok(
    output.length <= 40,
    `expected bounded output, got ${output.length}`
  );
  assert.equal(output.includes('ghp_'), false);
  assert.match(output, /truncated/);
});

test('redactValue walks nested objects and arrays while preserving structure', () => {
  const secret = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const input = {
    outcome: 'error',
    attempts: 2,
    ok: true,
    nested: { detail: `used ${secret}`, list: ['safe', `${secret}`] }
  };
  const output = redactValue(input);

  assert.equal(output.outcome, 'error');
  assert.equal(output.attempts, 2);
  assert.equal(output.ok, true);
  assert.equal(output.nested.detail.includes(secret), false);
  assert.deepEqual(output.nested.list, ['safe', REDACTED]);
});

test('redactValue applies known secrets and keeps nullish values intact', () => {
  const output = redactValue(
    { a: null, b: undefined, c: 'plain-signing-secret-value' },
    { knownSecrets: ['plain-signing-secret-value'] }
  );

  assert.equal(output.a, null);
  assert.equal(output.b, undefined);
  assert.equal(output.c, REDACTED);
});

test('redactError returns a bounded message that never contains the secret or the stack', () => {
  const secret = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const error = new Error(`GitHub rejected ${secret}`);
  const output = redactError(error);

  assert.equal(output.name, 'Error');
  assert.equal(output.message.includes(secret), false);
  assert.match(output.message, /GitHub rejected/);
  assert.equal(Object.hasOwn(output, 'stack'), false);
  assert.equal(redactError(null).message, 'Unknown error');
});

test('redactError accepts contextual known secrets', () => {
  const output = redactError(
    new Error('bad value plain-signing-secret-value'),
    { knownSecrets: ['plain-signing-secret-value'] }
  );

  assert.match(output.message, /bad value/);
  assert.equal(output.message.includes('plain-signing-secret-value'), false);
});
