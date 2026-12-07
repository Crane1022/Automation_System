import { describe, expect, it } from 'vitest';
import { isSensitiveHeaderName, maskSecretValues, REDACTED, redactSecrets } from '../src/redact.js';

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

describe('maskSecretValues — header-shaped sources', () => {
  it('masks a header value found inside a {key,value} tuple when it reappears in free text', () => {
    const source = { headers: [{ key: 'X-Auth-Token', value: 'abc123secret' }] };
    const text = 'The request failed; token used was abc123secret.';
    expect(maskSecretValues(text, source)).toBe('The request failed; token used was ••••••.');
  });
});
