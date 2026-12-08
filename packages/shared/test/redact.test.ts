import { describe, expect, it } from 'vitest';
import { isSensitiveHeaderName, maskSecretValues, redactErrorMessage, REDACTED, redactSecrets, redactUrlQuery } from '../src/redact.js';

describe('isSensitiveHeaderName — P0 Issue 3 (header coverage)', () => {
  it('recognizes every header named in the security brief', () => {
    const names = [
      'Authorization',
      'Proxy-Authorization',
      'Cookie',
      'Set-Cookie',
      'X-API-Key',
      'X-Auth-Token',
      'X-Goog-Api-Key',
      'X-Amz-Security-Token',
      'X-Access-Token',
      'X-Refresh-Token',
    ];
    for (const n of names) expect.soft(isSensitiveHeaderName(n), n).toBe(true);
  });

  it('is case- and whitespace-insensitive', () => {
    expect(isSensitiveHeaderName('x-auth-token')).toBe(true);
    expect(isSensitiveHeaderName('X-AUTH-TOKEN')).toBe(true);
    expect(isSensitiveHeaderName('  x-auth-token  ')).toBe(true);
  });

  it('does not flag ordinary headers', () => {
    const ordinary = ['Content-Type', 'Accept', 'X-Request-Id', 'User-Agent', 'X-Correlation-Id'];
    for (const n of ordinary) expect.soft(isSensitiveHeaderName(n), n).toBe(false);
  });
});

describe('isSensitiveHeaderName — second-round Finding 1 (custom names not on the fixed list)', () => {
  it('recognizes credential-shaped custom header names that are not in SENSITIVE_HEADER_NAMES', () => {
    const custom = [
      'X-Internal-Auth-Token', // not an exact-list entry; previously bypassed every check
      'X-Partner-Credential', // doesn't even match the old SECRET_KEY substring fallback
      'Client-Session-Id', // "session" alone, no "token"/"key" present
      'X-Signing-Key', // "key" qualified by "signing", not on the exact list
      'X-My-Custom-Auth', // "auth" as a whole word, arbitrary prefix
      'X-Service-Secret',
    ];
    for (const n of custom) expect.soft(isSensitiveHeaderName(n), n).toBe(true);
  });

  it('does not flag common non-secret headers that merely contain a risky substring', () => {
    // These would false-positive under a naive substring search on "key"/"auth" —
    // proving the fix is token-bounded, not a looser regex.
    const safe = ['X-Idempotency-Key', 'X-Sort-Key', 'X-Author', 'X-Primary-Key', 'Content-Type', 'X-Request-Id'];
    for (const n of safe) expect.soft(isSensitiveHeaderName(n), n).toBe(false);
  });
});

describe('isSensitiveHeaderName — Phase 0 Task 2 (abbreviated/qualifier-less names)', () => {
  it('recognizes names the token classifier previously missed', () => {
    const missed = [
      'X-Service-Cred', // "cred" abbreviation, not "credential"/"credentials"
      'X-Private-Value', // "private" alone, not paired with a "key" token
    ];
    for (const n of missed) expect.soft(isSensitiveHeaderName(n), n).toBe(true);
  });

  it('still does not flag ordinary headers after widening the token set', () => {
    const safe = ['X-Idempotency-Key', 'X-Sort-Key', 'X-Author', 'X-Primary-Key', 'Content-Type', 'X-Request-Id'];
    for (const n of safe) expect.soft(isSensitiveHeaderName(n), n).toBe(false);
  });
});

describe('redactSecrets — nested keyValue (header-shaped) structures', () => {
  it('redacts the value of a {key,value} tuple whose key is a known sensitive header name', () => {
    const headers = [
      { key: 'X-Auth-Token', value: 'topsecret-123' },
      { key: 'Content-Type', value: 'application/json' },
    ];
    const out = redactSecrets(headers) as typeof headers;
    expect(out[0]).toEqual({ key: 'X-Auth-Token', value: REDACTED });
    expect(out[1]).toEqual({ key: 'Content-Type', value: 'application/json' }); // normal header untouched
  });

  it('redacts a {key,value} tuple whose key merely looks secret, even if not an HTTP-auth header name', () => {
    const fields = [{ key: 'doorPassword', value: 'sesame123' }];
    const out = redactSecrets(fields) as typeof fields;
    expect(out[0].value).toBe(REDACTED);
  });

  it('redacts headers nested inside a full workflow-step-shaped object', () => {
    const stepInput = {
      config: {
        headers: [
          { key: 'X-Goog-Api-Key', value: 'AIzaSecretValue' },
          { key: 'X-Amz-Security-Token', value: 'FQoGZXIvYXdz...' },
        ],
      },
    };
    const out = redactSecrets(stepInput) as typeof stepInput;
    expect(out.config.headers[0].value).toBe(REDACTED);
    expect(out.config.headers[1].value).toBe(REDACTED);
  });

  it('leaves an empty or missing header value alone instead of redacting nothing-into-"[REDACTED]"', () => {
    const headers = [{ key: 'X-Auth-Token', value: '' }];
    const out = redactSecrets(headers) as typeof headers;
    expect(out[0].value).toBe(''); // matches the existing object-key redaction behaviour for empty values
  });

  it('still redacts a plain object whose own key looks secret (pre-existing behaviour, unchanged)', () => {
    const out = redactSecrets({ password: 'hunter2', note: 'hello' }) as Record<string, unknown>;
    expect(out.password).toBe(REDACTED);
    expect(out.note).toBe('hello');
  });

  it('does not touch an ordinary non-header keyValue array', () => {
    const query = [{ key: 'page', value: '2' }];
    expect(redactSecrets(query)).toEqual(query);
  });

  it('redacts a custom header name that bypassed both the old exact list AND the SECRET_KEY substring fallback', () => {
    // "Credential" is not in SECRET_KEY's alternation (pass(word)?|secret|token|authorization|
    // api[-_]?key|cookie|private[-_]?key|client[-_]?secret|signature), so before the second-round
    // fix this value would have survived into logs and exports untouched.
    const headers = [{ key: 'X-Partner-Credential', value: 'real-secret-abc' }];
    expect((redactSecrets(headers) as typeof headers)[0].value).toBe(REDACTED);
  });
});

describe('redactErrorMessage — Phase 2A F1 (free-text error messages, not just {key,value} structures)', () => {
  it('redacts a credential-shaped value following a secret-looking label', () => {
    expect(redactErrorMessage('Invalid api key: sk-test-abc123xyz')).toBe('Invalid api key: [REDACTED]');
    expect(redactErrorMessage('token: abcdef123456 expired')).toBe('token: [REDACTED] expired');
    expect(redactErrorMessage('auth failed, password=Sup3rSecret9')).toBe('auth failed, password=[REDACTED]');
  });

  it('preserves the surrounding text (useful debugging info stays)', () => {
    const out = redactErrorMessage('Gmail: invalid_grant — refresh_token abc12345XYZ rejected');
    expect(out).toContain('Gmail: invalid_grant');
    expect(out).not.toContain('abc12345XYZ');
  });

  it('does not redact ordinary words that happen to follow a secret-looking label', () => {
    // "expired" / "required" have no digit and are short — not credential-shaped — so a normal
    // sentence using these words must not be mangled.
    expect(redactErrorMessage('The session token expired, please retry')).toBe('The session token expired, please retry');
    expect(redactErrorMessage('A password is required to continue')).toBe('A password is required to continue');
  });

  it('leaves messages with no secret-looking label alone', () => {
    expect(redactErrorMessage('The booking was not found')).toBe('The booking was not found');
  });

  it('handles empty input', () => {
    expect(redactErrorMessage('')).toBe('');
  });
});

describe('redactErrorMessage — Phase 2A remediation, Finding 1 (reviewer-confirmed bypasses)', () => {
  it('redacts a Bearer-scheme token, including when a filler word sits between the label and "Bearer"', () => {
    expect(redactErrorMessage('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.sig')).toBe('Authorization: Bearer [REDACTED]');
    const out = redactErrorMessage('Authorization header was Bearer AKIAIOSFODNN7EXAMPLE');
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts the real secret when a filler word ("provided", "was") sits between the label and the value', () => {
    expect(redactErrorMessage('Incorrect API key provided: sk-test-abc123xyz')).toBe('Incorrect API key provided: [REDACTED]');
  });

  it('redacts a PEM private-key block even though it has no digits', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEA\n-----END PRIVATE KEY-----';
    const out = redactErrorMessage(`Connection failed: ${pem}`);
    expect(out).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEA');
    expect(out).toContain('[REDACTED]');
    expect(out).toContain('Connection failed:');
  });

  it('redacts a nested "innerkey=value" right after the label, not just the label’s own direct value (found by independent re-review)', () => {
    // Without '=' in the captured value, the capture stopped at the inner key name ("session",
    // "token", "name"), found it not secret-shaped, and gave up — leaving the real value untouched.
    expect(redactErrorMessage('Cookie: session=abc123xyzLONGVALUE999')).toBe('Cookie: [REDACTED]');
    expect(redactErrorMessage('Authorization: token=abc123xyzLONGVALUE999')).toBe('Authorization: [REDACTED]');
    expect(redactErrorMessage('api key: name=sk-test-abc123xyz')).toBe('api key: [REDACTED]');
  });
});

describe('redactUrlQuery — Phase 2 F9 (URL query-string secret redaction)', () => {
  it('redacts a single sensitive query param value, keeping the param name', () => {
    expect(redactUrlQuery('https://api.example.com/x?api_key=sk-secret123')).toBe(`https://api.example.com/x?api_key=${REDACTED}`);
    expect(redactUrlQuery('https://api.example.com/x?token=abc123')).toBe(`https://api.example.com/x?token=${REDACTED}`);
  });

  it('redacts multiple sensitive params in the same URL, independently of each other', () => {
    const out = redactUrlQuery('https://api.example.com/x?token=abc123&api_key=sk-secret&page=2');
    expect(out).toBe(`https://api.example.com/x?token=${REDACTED}&api_key=${REDACTED}&page=2`);
  });

  it('decodes a URL-encoded sensitive param name before checking it', () => {
    // "api%5Fkey" decodes to "api_key" — the name itself must still be recognized as sensitive
    // even though the raw bytes in the URL don't literally spell "api_key".
    const out = redactUrlQuery('https://api.example.com/x?api%5Fkey=sk-secret123');
    expect(out).toBe(`https://api.example.com/x?api%5Fkey=${REDACTED}`);
  });

  it('leaves a sensitive param with an empty value alone (nothing to redact)', () => {
    expect(redactUrlQuery('https://api.example.com/x?token=&page=2')).toBe('https://api.example.com/x?token=&page=2');
  });

  it('does not touch ordinary, non-sensitive query params', () => {
    expect(redactUrlQuery('https://api.example.com/x?page=2&sort=name')).toBe('https://api.example.com/x?page=2&sort=name');
  });

  it('does not false-positive on a param name that merely contains a risky substring', () => {
    // Mirrors the header-name false-positive guard: "X-Idempotency-Key" isn't a secret,
    // so a query param named the same way must survive untouched.
    expect(redactUrlQuery('https://api.example.com/x?idempotency_key=abc-123')).toBe('https://api.example.com/x?idempotency_key=abc-123');
  });

  it('handles a URL with no query string, and empty input', () => {
    expect(redactUrlQuery('https://api.example.com/x')).toBe('https://api.example.com/x');
    expect(redactUrlQuery('')).toBe('');
  });
});

describe('redactErrorMessage — Phase 2 F9 (applies redactUrlQuery to free-text messages containing a URL)', () => {
  it('redacts a secret-shaped query param embedded in an otherwise free-text error message', () => {
    const out = redactErrorMessage('Request to https://api.example.com/x?api_key=sk-secret123 failed with 403');
    expect(out).not.toContain('sk-secret123');
    expect(out).toContain('api_key=[REDACTED]');
    expect(out).toContain('Request to https://api.example.com/x');
    expect(out).toContain('failed with 403');
  });
});

describe('maskSecretValues — header-shaped sources', () => {
  it('masks a header value found inside a {key,value} tuple when it reappears in free text', () => {
    const source = { headers: [{ key: 'X-Auth-Token', value: 'abc123secret' }] };
    const text = 'The request failed; token used was abc123secret.';
    expect(maskSecretValues(text, source)).toBe('The request failed; token used was ••••••.');
  });
});
