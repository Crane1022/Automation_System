/**
 * Helpers used before anything is written to execution logs.
 * - redactSecrets: masks values whose keys look secret.
 * - limitSize: replaces oversized payloads with a preview.
 */

const SECRET_KEY = /(pass(word)?|secret|token|authorization|api[-_]?key|cookie|private[-_]?key|client[-_]?secret|signature)/i;

/**
 * Known authentication/token HTTP header names. These must never be saved as a plain
 * workflow field — the value must come from an encrypted credential instead — and must
 * never be forwarded once a redirect crosses an origin boundary.
 *
 * One list, shared by: the HTTP Request node's config validation (`http-request.ts`),
 * the n8n workflow importer (`workflow-transfer.ts`), and `redactSecrets` below, so the
 * three can't drift out of sync with each other the way two separately hand-copied
 * regexes can.
 */
export const SENSITIVE_HEADER_NAMES = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'api-key',
  'x-api-key',
  'x-auth-token',
  'x-goog-api-key',
  'x-amz-security-token',
  'x-access-token',
  'x-refresh-token',
];

const SENSITIVE_HEADER_SET = new Set(SENSITIVE_HEADER_NAMES);

/**
 * Whole-word tokens that make a header name look credential-shaped even when the
 * exact name isn't on `SENSITIVE_HEADER_NAMES` above — e.g. a home-grown
 * "X-Internal-Auth-Token" or "X-Partner-Credential" header. A fixed list of exact
 * names can never cover every API's own naming choice, so this is a second,
 * pattern-based layer: split the header name on non-alphanumeric characters and
 * check each whole token, so "X-Idempotency-Key" or "X-Author" don't false-positive
 * the way a bare substring search on "key"/"auth" would.
 */
const SENSITIVE_NAME_TOKENS = new Set(['auth', 'authorization', 'authentication', 'token', 'secret', 'secrets', 'credential', 'credentials', 'cred', 'creds', 'private', 'password', 'passwd', 'session', 'signature', 'apikey']);
/** "key" alone is too broad (X-Idempotency-Key, X-Sort-Key aren't secrets) — only sensitive next to one of these. */
const KEY_QUALIFIER_TOKENS = new Set(['api', 'access', 'secret', 'private', 'security', 'signing', 'auth', 'session']);

function headerNameTokens(name: string): string[] {
  return name.trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * True for an exact known auth/token header name, or for any header name whose
 * tokens look credential-shaped (see `SENSITIVE_NAME_TOKENS`). Intentionally broader
 * than an exact-match list: the goal is "must come from a credential", so a false
 * positive (an unusual non-secret header blocked) is far cheaper than a false
 * negative (a real secret saved as plain text).
 */
export function isSensitiveHeaderName(name: string): boolean {
  if (SENSITIVE_HEADER_SET.has(name.trim().toLowerCase())) return true;
  const tokens = headerNameTokens(name);
  if (tokens.some((t) => SENSITIVE_NAME_TOKENS.has(t))) return true;
  return tokens.includes('key') && tokens.some((t) => KEY_QUALIFIER_TOKENS.has(t));
}

export const REDACTED = '[REDACTED]';

/** The `{ key, value }` shape every `keyValue` config field (headers, query, body fields) uses. */
function isKeyValueEntry(v: unknown): v is { key: unknown; value: unknown } {
  return !!v && typeof v === 'object' && !Array.isArray(v) && 'key' in (v as Record<string, unknown>) && 'value' in (v as Record<string, unknown>) && typeof (v as Record<string, unknown>).key === 'string';
}

export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > 20) return '[MAX_DEPTH]';
  if (Array.isArray(value)) {
    return value.map((v) => {
      // A plain object-key match (below) can't see this: the sensitive name lives in
      // the *value* of this entry's own "key" field (e.g. a header named "X-Auth-Token"),
      // not in a property name of the enclosing object.
      if (isKeyValueEntry(v) && (isSensitiveHeaderName(v.key as string) || SECRET_KEY.test(v.key as string))) {
        const redactedValue = v.value !== null && v.value !== undefined && v.value !== '' ? REDACTED : v.value;
        return { ...v, value: redactedValue };
      }
      return redactSecrets(v, depth + 1);
    });
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY.test(k) && v !== null && v !== undefined && v !== '' ? REDACTED : redactSecrets(v, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Hides in `text` every value found under a secret-looking key of `source` (for example a door passcode
 * written into an email body), so a logged copy of the text does not show what redactSecrets hides.
 */
export function maskSecretValues(text: string, source: unknown): string {
  const found = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 20 || !v || typeof v !== 'object') return;
    if (isKeyValueEntry(v) && (isSensitiveHeaderName(v.key as string) || SECRET_KEY.test(v.key as string))) {
      if ((typeof v.value === 'string' || typeof v.value === 'number') && String(v.value).trim().length >= 3) found.add(String(v.value).trim());
      return;
    }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (SECRET_KEY.test(k) && (typeof x === 'string' || typeof x === 'number') && String(x).trim().length >= 3) found.add(String(x).trim());
      else walk(x, depth + 1);
    }
  };
  walk(source, 0);
  let out = text;
  for (const secret of [...found].sort((a, b) => b.length - a.length)) out = out.split(secret).join('••••••');
  return out;
}

export function limitSize(value: unknown, maxBytes: number): unknown {
  let text: string;
  try {
    text = JSON.stringify(value) ?? 'null';
  } catch {
    return { truncated: true, reason: 'not serializable' };
  }
  const size = new TextEncoder().encode(text).length;
  if (size <= maxBytes) return value;
  return { truncated: true, originalBytes: size, preview: text.slice(0, Math.min(2000, maxBytes)) };
}
