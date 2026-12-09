import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OutboundRateLimiter,
  TelegramRateLimitError,
  extractRetryAfter
} from '../src/core/telegram-rate-limit.js';

function fakeTimers({ start = 1_000 } = {}) {
  let current = start;
  const sleeps = [];
  return {
    sleeps,
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    advance: (ms) => {
      current += ms;
    }
  };
}

test('extractRetryAfter understands Telegram 429 payload shapes and returns null otherwise', () => {
  assert.equal(
    extractRetryAfter({ error_code: 429, parameters: { retry_after: 3 } }),
    3
  );
  assert.equal(extractRetryAfter({ status: 429, retry_after: 7 }), 7);
  assert.equal(extractRetryAfter({ retryAfterSeconds: 5 }), 5);
  assert.equal(
    extractRetryAfter({ error_code: 400, description: 'Bad Request' }),
    null
  );
  assert.equal(extractRetryAfter(new Error('boom')), null);
  assert.equal(extractRetryAfter(null), null);
});

test('a single send runs immediately without waiting', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 1000,
    now: timers.now,
    sleep: timers.sleep
  });

  const result = await limiter.schedule('chat-1', async () => 'sent');

  assert.equal(result, 'sent');
  assert.deepEqual(timers.sleeps, []);
});

test('two sends to the same chat are spaced by the minimum interval', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 1000,
    now: timers.now,
    sleep: timers.sleep
  });
  const order = [];

  await limiter.schedule('chat-1', async () => {
    order.push('first');
  });
  await limiter.schedule('chat-1', async () => {
    order.push('second');
  });

  assert.deepEqual(order, ['first', 'second']);
  assert.deepEqual(timers.sleeps, [1000]);
});

test('different chats are not serialized against each other', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 1000,
    now: timers.now,
    sleep: timers.sleep
  });

  await Promise.all([
    limiter.schedule('chat-1', async () => 'a'),
    limiter.schedule('chat-2', async () => 'b')
  ]);

  assert.deepEqual(timers.sleeps, []);
});

test('same-chat tasks keep FIFO order even when callers do not await', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 0,
    now: timers.now,
    sleep: timers.sleep
  });
  const order = [];
  const slow = async () => {
    await Promise.resolve();
    order.push('first');
    return 1;
  };
  const fast = async () => {
    order.push('second');
    return 2;
  };

  const all = Promise.all([
    limiter.schedule('chat-1', slow),
    limiter.schedule('chat-1', fast)
  ]);

  assert.deepEqual(await all, [1, 2]);
  assert.deepEqual(order, ['first', 'second']);
});

test('honors retry_after on 429 and then succeeds', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 0,
    maxRetries: 3,
    now: timers.now,
    sleep: timers.sleep
  });
  let attempts = 0;

  const result = await limiter.schedule('chat-1', async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error('Too Many Requests: retry after 2');
      error.error_code = 429;
      error.parameters = { retry_after: 2 };
      throw error;
    }
    return 'delivered';
  });

  assert.equal(result, 'delivered');
  assert.equal(attempts, 2);
  assert.deepEqual(timers.sleeps, [2000]);
});

test('uses exponential backoff when a 429 has no retry_after hint', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 0,
    maxRetries: 2,
    backoffBaseMs: 500,
    now: timers.now,
    sleep: timers.sleep
  });
  let attempts = 0;

  await limiter.schedule('chat-1', async () => {
    attempts += 1;
    if (attempts === 1)
      throw Object.assign(new Error('Too Many Requests'), { error_code: 429 });
    return 'ok';
  });

  assert.equal(attempts, 2);
  assert.deepEqual(timers.sleeps, [500]);
});

test('never fabricates success when retries are exhausted', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 0,
    maxRetries: 2,
    now: timers.now,
    sleep: timers.sleep
  });
  let attempts = 0;

  await assert.rejects(
    () =>
      limiter.schedule('chat-1', async () => {
        attempts += 1;
        const error = new Error('Too Many Requests');
        error.error_code = 429;
        error.parameters = { retry_after: 1 };
        throw error;
      }),
    (error) => {
      assert.ok(error instanceof TelegramRateLimitError);
      assert.equal(error.code, 'telegram_rate_limited');
      assert.equal(error.retryAfterSeconds, 1);
      assert.match(error.message, /rate limit/i);
      return true;
    }
  );

  assert.equal(attempts, 3, 'initial attempt plus two retries');
});

test('non rate-limit provider errors propagate immediately without retry', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 0,
    maxRetries: 3,
    now: timers.now,
    sleep: timers.sleep
  });
  let attempts = 0;

  await assert.rejects(
    () =>
      limiter.schedule('chat-1', async () => {
        attempts += 1;
        throw new Error('Bad Request: chat not found');
      }),
    /chat not found/
  );

  assert.equal(attempts, 1);
  assert.deepEqual(timers.sleeps, []);
});

test('a failed send does not block later sends to the same chat', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 0,
    now: timers.now,
    sleep: timers.sleep
  });

  await assert.rejects(() =>
    limiter.schedule('chat-1', async () => {
      throw new Error('Bad Request');
    })
  );
  const result = await limiter.schedule('chat-1', async () => 'next ok');

  assert.equal(result, 'next ok');
});

test('caps the wait so a hostile retry_after cannot stall the queue forever', async () => {
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 0,
    maxRetries: 1,
    maxDelayMs: 5000,
    now: timers.now,
    sleep: timers.sleep
  });
  let attempts = 0;

  await limiter.schedule('chat-1', async () => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error('Too Many Requests');
      error.error_code = 429;
      error.parameters = { retry_after: 3600 };
      throw error;
    }
    return 'ok';
  });

  assert.deepEqual(timers.sleeps, [5000]);
});

test('TelegramClient surfaces 429 retry hints so the limiter can honour them', async () => {
  const { TelegramClient } = await import('../src/telegram.js');
  const client = new TelegramClient('token', {
    fetch: async () =>
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 4',
          parameters: { retry_after: 4 }
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )
  });

  await assert.rejects(
    () => client.callApi('sendMessage', { chat_id: 1, text: 'x' }),
    (error) => {
      assert.equal(
        extractRetryAfter(error),
        4,
        'retry_after must survive the client error boundary'
      );
      return true;
    }
  );
});

test('TelegramClient routes sends through an injected limiter without changing the message contract', async () => {
  const { TelegramClient } = await import('../src/telegram.js');
  const timers = fakeTimers();
  const limiter = new OutboundRateLimiter({
    minIntervalMs: 1000,
    now: timers.now,
    sleep: timers.sleep
  });
  const calls = [];
  const client = new TelegramClient('token', {
    rateLimiter: limiter,
    fetch: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: calls.length } }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        }
      );
    }
  });

  await client.sendMessage(42, 'first');
  await client.sendMessage(42, 'second');

  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((call) => call.body.text),
    ['first', 'second']
  );
  assert.deepEqual(
    timers.sleeps,
    [1000],
    'per-chat pacing must apply to real sends'
  );
});
