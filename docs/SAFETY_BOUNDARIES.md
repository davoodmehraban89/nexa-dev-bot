# Safety boundaries — redaction and outbound pacing

Two cross-cutting primitives shared by every V3 feature. They exist so phases 1–9 do not
re-invent them, and so "no secret in logs" and "no Telegram flood" are provable by one test
suite instead of by inspection of each call site.

## 1. Redaction (`src/core/redact.js`)

**Rule:** text that comes from a provider, a log, a webhook body, a draft or an AI response is
*data*. It must pass through this module before it is logged, audited, rendered into a Telegram
message or persisted.

### API

| Export | Use |
|---|---|
| `redactText(value, { knownSecrets, maxLength })` | one string → redacted, bounded string |
| `redactValue(value, options)` | nested object/array, shape preserved (audit events) |
| `redactError(error, { knownSecrets, maxLength })` | `{ name, message }` — never the stack |
| `secretsFromEnv(env)` | the env keys that must always be treated as known secrets |
| `REDACTED` | the single marker string (`[REDACTED]`) |

### What is covered

- GitHub tokens: `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`
- AWS access key IDs: `AKIA…`, `ASIA…`
- Telegram bot tokens (`<id>:<secret>`), Slack `xox*-` tokens, JWTs
- `Authorization: Bearer …` and other schemes (the scheme stays readable)
- PEM private key blocks
- `token=` / `secret:` / `password=` / `api_key=` / `access_token=` shapes
- credentials embedded in a URL authority (`https://user:pass@host`)
- exact configured secret values (`knownSecrets`) — covers secrets with no recognisable pattern

### Ordering guarantees

1. Pattern redaction runs **before** exact-value redaction.
2. Bounding (`maxLength`) runs **last**, so a truncated tail can never expose a partially
   matched credential. The marker is `…[truncated]`.
3. Redaction is idempotent: redacting twice equals redacting once.
4. Safe engineering text is preserved: commit SHAs, file paths, assertion diffs, branch names.

### Call sites (do not re-implement)

`src/core/audit.js`, `src/core/incidents.js`, `src/core/runtime-diagnostics.js`,
`src/plugins/cloudflare/service.js`, and `src/github.js` (job logs are redacted before the
tail is selected). Studio's webhook continues to log only outcome metadata.

A new feature adds a call site; it does not add a pattern. New patterns go here with a test in
`test/redact.test.js`.

## 2. Outbound pacing (`src/core/telegram-rate-limit.js`)

**Rule:** Telegram accepts roughly one message per second per chat and answers `429` with
`retry_after` when a chat is pushed harder. Webhook-driven notifications (phase 1) make bursts
normal, so sends are queued per chat.

### API

```js
const limiter = new OutboundRateLimiter({ minIntervalMs: 1000, maxRetries: 3 });
const client = new TelegramClient(token, { rateLimiter: limiter });
```

### Contract

- per-chat FIFO; minimum spacing between successful sends
- `429` → wait `retry_after` (or exponential backoff when Telegram gives no hint), then retry
- wait is capped by `maxDelayMs` (default 30 s) so a hostile value cannot stall the queue
- any **non**-rate-limit provider error propagates immediately — no fabricated success
- retries exhausted → `TelegramRateLimitError` (`code: 'telegram_rate_limited'`) carrying
  `attempts` and `retryAfterSeconds`
- a failed send never blocks later sends to the same chat
- clock and sleep are injectable, so tests run in microseconds instead of seconds

`TelegramClient` keeps `error_code` / `parameters.retry_after` on its thrown errors, which is what
makes the `429` path work end to end.

## 3. Deliberate limits of this slice

- The limiter is **opt-in** (`new TelegramClient(token, { rateLimiter })`). It is not switched on
  by default in this change, because enabling per-chat pacing changes runtime latency of the
  currently accepted V2.1 flows; phase 1a turns it on together with the notification pipeline and
  its own acceptance evidence.
- Redaction does not inspect images, binary blobs or provider-side logs; it protects text that
  this Worker handles.
