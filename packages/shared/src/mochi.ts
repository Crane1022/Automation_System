/**
 * Mochi: a read-only help guide. It never creates, edits, publishes, sends, or changes anything —
 * see MochiService (apps/api/src/services/mochi.ts) for where that is enforced.
 */

export type MochiSourceKind = 'guide' | 'live';

/** One thing an answer is grounded in, named for the person reading it — never the raw text sent to the model. */
export interface MochiSource {
  kind: MochiSourceKind;
  label: string;
}

export interface MochiAnswer {
  text: string;
  /** What the answer is grounded in. Empty only when Mochi said it couldn't verify something. */
  sources: MochiSource[];
  /** False when Mochi found nothing to ground an answer in and gave the fixed "can't verify" reply. */
  grounded: boolean;
  /** A real, permitted route the person can open next, if one is relevant. */
  openRoute: { label: string; to: string } | null;
}
