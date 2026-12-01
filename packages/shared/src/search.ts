/**
 * Search inside runs: each finished run keeps a short list of “search tokens” taken from its
 * data (phone numbers, emails, booking / unit codes, names), so a run can be found by e.g.
 * a guest's phone number without reading every run. Firestore finds a token with array-contains.
 */

export const MAX_SEARCH_TOKENS = 600;

const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;

/** Phone numbers are stored in their Malaysian forms: 0123456789 ↔ 60123456789. */
function phoneForms(digits: string): string[] {
  if (digits.startsWith('60') && digits.length >= 10) return [digits, `0${digits.slice(2)}`];
  if (digits.startsWith('0') && digits.length >= 9) return [digits, `60${digits.slice(1)}`];
  return [digits];
}

/** Tokens of one piece of text. */
export function tokensOfText(text: string): string[] {
  const out: string[] = [];
  const t = text.trim().toLowerCase();
  if (!t || t.length > 5000) return out;
  if (EMAIL.test(t)) return [t];
  // Phone-like: digits with spaces, dashes, brackets or a leading +.
  const compact = t.replace(/[\s\-()+.]/g, '');
  if (/^\d{5,20}$/.test(compact)) return phoneForms(compact);
  for (const raw of t.split(/[\s,;:|/\\"'()[\]{}<>!?]+/)) {
    const w = raw.replace(/^[.\-_#]+|[.\-_#]+$/g, '');
    if (!w) continue;
    if (EMAIL.test(w)) out.push(w);
    else if (/^\+?\d[\d-]{4,19}$/.test(w)) out.push(...phoneForms(w.replace(/\D/g, '')));
    else if (/\d/.test(w) && /[a-z]/.test(w) && w.length >= 3 && w.length <= 40) {
      // Codes like WB-1029, B-12-03, exe_abc123: with and without the dashes.
      out.push(w);
      const plain = w.replace(/[-_.]/g, '');
      if (plain !== w) out.push(plain);
    } else if (/^[\p{L}]{3,30}$/u.test(w)) out.push(w);
  }
  return out;
}

/** Tokens of any JSON value (keys are not searched, only values). Ids and phones first. */
export function searchTokensOf(value: unknown, max = MAX_SEARCH_TOKENS): string[] {
  const strong = new Set<string>();
  const words = new Set<string>();
  const seen = new WeakSet<object>();
  let budget = 20_000; // values looked at, so huge runs stay fast
  const walk = (v: unknown, depth: number) => {
    if (budget-- <= 0 || depth > 12 || v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number') {
      for (const tok of tokensOfText(String(v))) (/^[\p{L}]+$/u.test(tok) ? words : strong).add(tok);
      return;
    }
    if (typeof v !== 'object' || seen.has(v as object)) return;
    seen.add(v as object);
    if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1);
  };
  walk(value, 0);
  return [...strong, ...words].slice(0, max);
}

/**
 * What to look up for a search: the most specific token (an email or phone beats a code,
 * which beats a word), plus all tokens, which every found run must have.
 */
export function searchQuery(text: string): { lookup: string; all: string[] } | null {
  const toks = [...new Set(tokensOfText(text))];
  if (!toks.length) return null;
  const score = (t: string) => (EMAIL.test(t) ? 4 : /^\d+$/.test(t) ? 3 : /\d/.test(t) ? 2 : 1) * 100 + t.length;
  const lookup = [...toks].sort((a, b) => score(b) - score(a))[0]!;
  // Phone forms of one number count as one: either form matches.
  const all = toks.filter((t) => t === lookup || !(/^\d+$/.test(t) && /^\d+$/.test(lookup) && phoneForms(lookup).includes(t)));
  return { lookup, all };
}
