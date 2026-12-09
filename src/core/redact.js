// Central redaction boundary for Nexa Dev.
//
// Invariant: any text that comes from a provider, a log, a draft or an external
// webhook is DATA. Before it is logged, audited, rendered into Telegram or stored,
// it must pass through this module. Partial coverage is treated as a defect, so
// every consumer imports the same patterns instead of re-implementing them.

export const REDACTED = '[REDACTED]';
const TRUNCATION_MARKER = '…[truncated]';
const DEFAULT_MAX_LENGTH = 4000;

const AUTH_SCHEMES = /^(?:bearer|basic|digest|negotiate|token|apikey)$/i;

// Order matters: structural shapes first, then generic key=value, then scheme
// credentials, so that `Authorization: Bearer <token>` keeps a readable scheme.
const PATTERNS = [
  {
    // PEM private key blocks: header, body and footer disappear together.
    pattern:
      /-----BEGIN[^-]{0,60}PRIVATE KEY-----[\s\S]*?-----END[^-]{0,60}PRIVATE KEY-----/g,
    replace: () => REDACTED
  },
  {
    // Sensitive key/value pairs in query strings, env dumps and headers.
    // A scheme keyword (Bearer/Basic/...) is preserved so the next rule can
    // redact the credential that follows it.
    pattern:
      /\b(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|secret|token|password|passwd|authorization)\b(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&,;"']+)/gi,
    replace: (match, key, separator, value) => {
      const unquoted = value.replace(/^["']|["']$/g, '');
      if (AUTH_SCHEMES.test(unquoted)) return match;
      return `${key}${separator}${REDACTED}`;
    }
  },
  {
    // `Authorization: Bearer <credential>` and friends.
    pattern: /\b(bearer|basic|digest|negotiate)\s+([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: (match, scheme) => `${scheme} ${REDACTED}`
  },
  {
    // GitHub tokens: classic PAT, fine-grained PAT, OAuth, app, refresh.
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g,
    replace: () => REDACTED
  },
  {
    // AWS access key IDs (long-lived and temporary).
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => REDACTED
  },
  {
    // Telegram bot tokens: <bot id>:<secret>.
    pattern: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g,
    replace: () => REDACTED
  },
  {
    // Slack tokens.
    pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => REDACTED
  },
  {
    // JWTs (three base64url segments starting with a JSON header).
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => REDACTED
  },
  {
    // Credentials embedded in a URL authority: https://user:pass@host
    pattern: /(\bhttps?:\/\/)[^\s/:@]+:[^\s/@]+@/gi,
    replace: (match, protocol) => `${protocol}${REDACTED}@`
  }
];

const normalizeSecrets = (secrets) =>
  (Array.isArray(secrets) ? secrets : [secrets])
    .map((secret) => String(secret ?? ''))
    .filter((secret) => secret.length > 0);

function applyKnownSecrets(text, knownSecrets) {
  let result = text;
  for (const secret of knownSecrets) {
    if (result.includes(secret)) result = result.split(secret).join(REDACTED);
  }
  return result;
}

/**
 * Redact a single text value.
 * Patterns run first (so unknown credentials are removed), then exact known
 * secret values, and only then is the result bounded — a truncated tail can
 * therefore never expose a partially matched credential.
 */
export function redactText(
  value,
  { knownSecrets = [], maxLength = DEFAULT_MAX_LENGTH } = {}
) {
  let text = String(value ?? '');
  if (!text) return '';

  for (const { pattern, replace } of PATTERNS) {
    text = text.replace(pattern, replace);
  }

  text = applyKnownSecrets(text, normalizeSecrets(knownSecrets));

  const limit = Number(maxLength);
  if (Number.isFinite(limit) && limit > 0 && text.length > limit) {
    const keep = Math.max(0, Math.floor(limit) - TRUNCATION_MARKER.length);
    text = `${text.slice(0, keep)}${TRUNCATION_MARKER}`;
  }
  return text;
}

/**
 * Redact every string inside a structure while preserving its shape, so audit
 * events and provider errors can be stored without losing their schema.
 */
export function redactValue(value, options = {}) {
  if (typeof value === 'string') return redactText(value, options);
  if (Array.isArray(value))
    return value.map((item) => redactValue(item, options));
  if (value instanceof Date) return value;
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [
        key,
        redactValue(nested, options)
      ])
    );
  }
  return value;
}

/**
 * Convert a thrown error into a bounded, redacted description. The stack is
 * intentionally dropped: it is the most common accidental secret carrier and it
 * is never useful in a Telegram message or an audit record.
 */
export function redactError(
  error,
  { knownSecrets = [], maxLength = 500 } = {}
) {
  const message = error?.message ? String(error.message) : 'Unknown error';
  return {
    name: String(error?.name || 'Error'),
    message: redactText(message, { knownSecrets, maxLength })
  };
}

/** Env values that must be treated as known secrets at every boundary. */
export function secretsFromEnv(env = {}) {
  return [
    env.TELEGRAM_BOT_TOKEN,
    env.TELEGRAM_WEBHOOK_SECRET,
    env.GITHUB_TOKEN,
    env.GITHUB_WEBHOOK_SECRET,
    env.CLOUDFLARE_API_TOKEN,
    env.APPROVAL_SIGNING_SECRET,
    env.DESTRUCTIVE_TOTP_SECRET
  ]
    .map((value) => String(value ?? ''))
    .filter(Boolean);
}
