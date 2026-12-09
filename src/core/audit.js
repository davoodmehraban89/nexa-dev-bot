import { redactValue } from './redact.js';

// Audit records are the last line of defence: every string that reaches a sink
// passes through the central redaction boundary, not just the configured secrets.
export class AuditLogger {
  constructor({ secrets = [], sink } = {}) {
    this.secrets = secrets.map(value => String(value || '')).filter(Boolean);
    this.sink = sink || (event => console.log('nexa_audit', JSON.stringify(event)));
  }

  log(event) {
    const sanitized = redactValue(event, { knownSecrets: this.secrets });
    try {
      this.sink(sanitized);
    } catch {
      // Audit is best-effort in Foundation v1 and must never break a user action.
    }
    return sanitized;
  }
}
