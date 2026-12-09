# GitHub webhook fixtures

Payloads in this folder are **anonymized, real-shaped** GitHub webhook deliveries used by
unit and integration tests for the V3 event pipeline (webhook receiver, CI Doctor, PR assistant).

## Rules for adding a fixture

1. **Never commit a real delivery verbatim.** Capture it, then replace every identifying value.
2. **No secrets, ever.** Not in the payload, not in `hook.config`, not in a comment, not in a commit
   message. `test/github-webhook-fixtures.test.js` fails the build if a token pattern is detected.
3. Keep the **field shape** identical to the real delivery. Tests depend on nesting and on
   `head_sha` / `sha` being real 40-character hex strings, `action`, `conclusion`, `run_attempt`, etc.
4. Anonymization map:
   - owner login → `octo-owner`
   - contributor login → `octo-contributor`
   - repository → `octo-owner/sample-repo`
   - hostnames → `*.example.test`
   - email addresses → `*@example.test`
   - hook URLs → `https://nexa-dev-bot.example.test/github/webhook`
5. File naming: `<event>[.<action>][.<state>].json` — e.g. `pull_request.opened.json`,
   `workflow_run.completed.failure.json`. `ping.json` is the connect-permission health check.

## Current fixtures

| File | Event | Purpose |
|---|---|---|
| `ping.json` | `ping` | Connect Repo health check (phase 1c) and hook event list |
| `pull_request.opened.json` | `pull_request` | PR assistant summary / risk flags (phase 3) |
| `workflow_run.completed.failure.json` | `workflow_run` | CI Doctor failure path (phase 2) |

`X-GitHub-Delivery` and `X-Hub-Signature-256` are **headers, not payload fields**. Tests that need
them must generate them at call time from a test-only secret; never store a valid signature here.
