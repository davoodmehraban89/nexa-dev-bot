// Outbound Telegram pacing.
//
// Telegram allows roughly one message per second per chat and answers 429 with a
// retry_after hint when a limit is hit. Phase 1 (webhook-driven notifications)
// makes bursts normal instead of exceptional, so the queue lives in core and is
// injected into the client rather than being re-implemented per feature.
//
// Contract:
// - per-chat FIFO and minimum spacing between successful sends
// - a 429 waits for retry_after (or exponential backoff) and retries
// - any other provider error propagates immediately: no fabricated success

const DEFAULT_MIN_INTERVAL_MS = 1000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_MAX_DELAY_MS = 30_000;

export class TelegramRateLimitError extends Error {
  constructor({ attempts, retryAfterSeconds = null, cause = null } = {}) {
    const wait =
      retryAfterSeconds === null ? '' : ` retry after ${retryAfterSeconds}s`;
    super(
      `Telegram rate limit: send failed after ${attempts} attempt(s);${wait || ' no retry hint'}`
    );
    this.name = 'TelegramRateLimitError';
    this.code = 'telegram_rate_limited';
    this.attempts = attempts;
    this.retryAfterSeconds = retryAfterSeconds;
    this.cause = cause || undefined;
  }
}

function firstNumber(error, keys) {
  for (const key of keys) {
    const raw = key
      .split('.')
      .reduce((value, part) => (value == null ? value : value[part]), error);
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/** The retry hint Telegram provided, in seconds, or null when there is none. */
export function extractRetryAfter(error) {
  const value = firstNumber(error, [
    'retry_after',
    'retryAfterSeconds',
    'retry_after_seconds',
    'parameters.retry_after'
  ]);
  return value === undefined ? null : value;
}

export function isRateLimitError(error) {
  if (!error) return false;
  const code = error.error_code ?? error.status ?? error.code;
  if (code === 429 || code === '429') return true;
  return extractRetryAfter(error) !== null;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class OutboundRateLimiter {
  constructor({
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    backoffBaseMs = DEFAULT_BACKOFF_BASE_MS,
    maxDelayMs = DEFAULT_MAX_DELAY_MS,
    now = () => Date.now(),
    sleep = defaultSleep
  } = {}) {
    this.minIntervalMs =
      Number(minIntervalMs) >= 0
        ? Number(minIntervalMs)
        : DEFAULT_MIN_INTERVAL_MS;
    this.maxRetries =
      Number.isInteger(maxRetries) && maxRetries >= 0
        ? maxRetries
        : DEFAULT_MAX_RETRIES;
    this.backoffBaseMs =
      Number(backoffBaseMs) > 0
        ? Number(backoffBaseMs)
        : DEFAULT_BACKOFF_BASE_MS;
    this.maxDelayMs =
      Number(maxDelayMs) > 0 ? Number(maxDelayMs) : DEFAULT_MAX_DELAY_MS;
    this.now = now;
    this.sleep = sleep;
    this.tails = new Map();
    this.nextSlotAt = new Map();
  }

  /** Queue a send for one chat. Resolves with the task result, never fakes one. */
  schedule(chatKey, task) {
    if (typeof task !== 'function')
      return Promise.reject(new Error('Rate limiter task must be a function'));
    const key = String(chatKey ?? '');
    const previous = this.tails.get(key) || Promise.resolve();
    const run = previous.then(
      () => this.#run(key, task),
      () => this.#run(key, task)
    );
    this.tails.set(
      key,
      run.then(
        () => undefined,
        () => undefined
      )
    );
    return run;
  }

  /** Seconds the caller should wait before the next send on this chat. */
  waitFor(chatKey) {
    const earliest = this.nextSlotAt.get(String(chatKey ?? '')) || 0;
    return Math.max(0, earliest - this.now());
  }

  async #waitTurn(key) {
    const delay = this.waitFor(key);
    if (delay > 0) await this.sleep(delay);
  }

  #markSent(key) {
    this.nextSlotAt.set(key, this.now() + this.minIntervalMs);
  }

  async #run(key, task) {
    await this.#waitTurn(key);

    for (let attempt = 0; ; attempt += 1) {
      try {
        const result = await task();
        this.#markSent(key);
        return result;
      } catch (error) {
        if (!isRateLimitError(error)) throw error;

        const retryAfterSeconds = extractRetryAfter(error);
        if (attempt >= this.maxRetries) {
          throw new TelegramRateLimitError({
            attempts: attempt + 1,
            retryAfterSeconds,
            cause: error
          });
        }

        const hinted =
          retryAfterSeconds === null ? 0 : retryAfterSeconds * 1000;
        const backoff = this.backoffBaseMs * 2 ** attempt;
        const delay = Math.min(this.maxDelayMs, hinted || backoff);
        await this.sleep(delay);
        this.#markSent(key);
      }
    }
  }
}
