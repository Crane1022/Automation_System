/** Friendly times for staff: "Today 9:00 AM", "Tomorrow 9:00 AM", "Wed 3 Dec, 9:00 AM", "3 min ago". */

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

export function friendlyTime(iso: string | null | undefined, now = new Date()): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const tomorrow = new Date(now.getTime() + 86_400_000);
  const yesterday = new Date(now.getTime() - 86_400_000);
  if (dayKey(d) === dayKey(now)) return `Today ${time}`;
  if (dayKey(d) === dayKey(tomorrow)) return `Tomorrow ${time}`;
  if (dayKey(d) === dayKey(yesterday)) return `Yesterday ${time}`;
  const date = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  return `${date}, ${time}`;
}

export function minutesAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} hour${h === 1 ? '' : 's'} ago`;
  return `${Math.floor(h / 24)} days ago`;
}

/** For the middle of a sentence: "at 9:00 AM today", "at 9:00 AM yesterday", "on Wed 3 Dec, 9:00 AM". */
export function friendlyTimeInSentence(iso: string | null | undefined, now = new Date()): string {
  const t = friendlyTime(iso, now);
  const m = /^(Today|Tomorrow|Yesterday) (.+)$/.exec(t);
  return m ? `at ${m[2]} ${m[1]!.toLowerCase()}` : `on ${t}`;
}
