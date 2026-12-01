/**
 * Small date helper for the Date & Time step: a moment in time shown in one time zone
 * (Malaysia by default). Reads the date forms that appear in Widebed data.
 */

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const UNIT_MS: Record<string, number> = { millisecond: 1, second: 1000, minute: 60_000, hour: 3_600_000, day: 86_400_000, week: 604_800_000 };
export const TIME_UNITS = ['minutes', 'hours', 'days', 'weeks', 'months', 'years'] as const;
export type TimeUnit = (typeof TIME_UNITS)[number];
const unitName = (u: string) => u.toLowerCase().replace(/s$/, '');

export class DateValueError extends Error {}

export interface DateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: string;
}

export class ZonedDate {
  constructor(public readonly ms: number, public readonly zone: string) {}

  parts(): DateParts {
    const f = new Intl.DateTimeFormat('en-GB', {
      timeZone: this.zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'long',
    });
    const p = Object.fromEntries(f.formatToParts(new Date(this.ms)).map((x) => [x.type, x.value]));
    return { year: +p.year!, month: +p.month!, day: +p.day!, hour: +p.hour!, minute: +p.minute!, second: +p.second!, weekday: p.weekday as string };
  }

  /** Formats with tokens like yyyy-MM-dd, d MMM yyyy, EEEE, h:mm a. Text in 'quotes' is kept. */
  format(fmt = 'yyyy-MM-dd'): string {
    if (fmt === 'ISO') return new Date(this.ms).toISOString();
    const p = this.parts();
    const pad = (n: number) => String(n).padStart(2, '0');
    return fmt.replace(/'([^']*)'|yyyy|yy|MMMM|MMM|MM|M|dd|d|EEEE|EEE|HH|H|hh|h|mm|m|ss|s|a/g, (tok, lit) => {
      if (lit !== undefined) return lit;
      switch (tok) {
        case 'yyyy': return String(p.year);
        case 'yy': return pad(p.year % 100);
        case 'MMMM': return MONTH_NAMES[p.month - 1]!;
        case 'MMM': return MONTH_NAMES[p.month - 1]!.slice(0, 3);
        case 'MM': return pad(p.month);
        case 'M': return String(p.month);
        case 'dd': return pad(p.day);
        case 'd': return String(p.day);
        case 'EEEE': return p.weekday;
        case 'EEE': return p.weekday.slice(0, 3);
        case 'HH': return pad(p.hour);
        case 'H': return String(p.hour);
        case 'hh': return pad(p.hour % 12 || 12);
        case 'h': return String(p.hour % 12 || 12);
        case 'mm': return pad(p.minute);
        case 'm': return String(p.minute);
        case 'ss': return pad(p.second);
        case 's': return String(p.second);
        case 'a': return p.hour < 12 ? 'AM' : 'PM';
        default: return tok;
      }
    });
  }

  /** Adds an amount of minutes … years. Months keep the day where possible (31 Jan + 1 month = 28/29 Feb). */
  plus(amount: number, unit: string): ZonedDate {
    const u = unitName(unit);
    if (u === 'month' || u === 'year') {
      const p = this.parts();
      const months = u === 'year' ? amount * 12 : amount;
      const total = p.year * 12 + (p.month - 1) + months;
      const y = Math.floor(total / 12);
      const m = total - y * 12;
      const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      return new ZonedDate(wallToMs(y, m + 1, Math.min(p.day, lastDay), p.hour, p.minute, p.second, this.zone) + (this.ms % 1000), this.zone);
    }
    if (u === 'day' || u === 'week') {
      // Calendar days in the time zone (also right where clocks change).
      const p = this.parts();
      const days = u === 'week' ? amount * 7 : amount;
      const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
      return new ZonedDate(wallToMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), p.hour, p.minute, p.second, this.zone) + (this.ms % 1000), this.zone);
    }
    const size = UNIT_MS[u];
    if (!size) throw new DateValueError(`Unknown time unit “${unit}”`);
    return new ZonedDate(this.ms + amount * size, this.zone);
  }

  /** The calendar day "YYYY-MM-DD" in this time zone. */
  day(): string {
    return this.format('yyyy-MM-dd');
  }
}

/** Milliseconds of a wall-clock time in a time zone. */
export function wallToMs(y: number, m: number, d: number, h: number, mi: number, s: number, zone: string): number {
  const guess = Date.UTC(y, m - 1, d, h, mi, s);
  // Two rounds settle the offset, also next to a clock change.
  let ms = guess;
  for (let i = 0; i < 2; i++) {
    const p = new ZonedDate(ms, zone).parts();
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    ms += guess - shown;
  }
  return ms;
}

function validDay(y: number, m: number, d: number) {
  if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return false;
  return new Date(Date.UTC(y, m - 1, d)).getUTCMonth() === m - 1;
}

const MONTHS3 = MONTH_NAMES.map((n) => n.slice(0, 3).toLowerCase());

/**
 * Reads a date: "2026-12-01", "2026-12-01 14:00", ISO with Z / offset, "01/12/2026" (day first),
 * "1 Dec 2026", "Dec 1, 2026", Firestore timestamps ({ seconds }), milliseconds, or a Date.
 * Dates without a time are midnight in the time zone. Returns null for empty values.
 */
export function readDate(value: unknown, zone: string): ZonedDate | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof ZonedDate) return new ZonedDate(value.ms, zone);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new DateValueError('That is not a valid date');
    return new ZonedDate(value.getTime(), zone);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new DateValueError('That is not a valid date');
    return new ZonedDate(value > 1e11 ? value : value * 1000, zone);
  }
  if (typeof value === 'object') {
    const o = value as { seconds?: unknown; _seconds?: unknown };
    const s = o.seconds ?? o._seconds;
    if (typeof s === 'number') return new ZonedDate(s * 1000, zone);
    throw new DateValueError('That is not a date');
  }
  const t = String(value).trim();
  if (/^\d{10,13}$/.test(t)) return readDate(Number(t), zone);
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(t);
  if (m) {
    const [y, mo, d] = [+m[1]!, +m[2]!, +m[3]!];
    if (!validDay(y, mo, d)) throw new DateValueError(`“${t}” is not a real date`);
    if (m[7]) return new ZonedDate(Date.parse(t.replace(' ', 'T')), zone);
    return new ZonedDate(wallToMs(y, mo, d, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0), zone), zone);
  }
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:\s+(\d{1,2}):(\d{2}))?$/.exec(t);
  if (m) {
    const [d, mo, y] = [+m[1]!, +m[2]!, +m[3]!];
    if (!validDay(y, mo, d)) throw new DateValueError(`“${t}” is not a real date (day/month/year)`);
    return new ZonedDate(wallToMs(y, mo, d, +(m[4] ?? 0), +(m[5] ?? 0), 0, zone), zone);
  }
  m = /^(\d{1,2})\s+([A-Za-z]{3,})\.?,?\s+(\d{4})$/.exec(t) ?? null;
  if (m && MONTHS3.includes(m[2]!.slice(0, 3).toLowerCase())) {
    const [d, mo, y] = [+m[1]!, MONTHS3.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1, +m[3]!];
    if (validDay(y, mo, d)) return new ZonedDate(wallToMs(y, mo, d, 0, 0, 0, zone), zone);
  }
  m = /^([A-Za-z]{3,})\.?\s+(\d{1,2}),?\s+(\d{4})$/.exec(t);
  if (m && MONTHS3.includes(m[1]!.slice(0, 3).toLowerCase())) {
    const [d, mo, y] = [+m[2]!, MONTHS3.indexOf(m[1]!.slice(0, 3).toLowerCase()) + 1, +m[3]!];
    if (validDay(y, mo, d)) return new ZonedDate(wallToMs(y, mo, d, 0, 0, 0, zone), zone);
  }
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) throw new DateValueError(`“${t.slice(0, 40)}” is not a date I can read. Use e.g. 2026-12-01 or 01/12/2026.`);
  return new ZonedDate(ms, zone);
}

/** Whole calendar days from a to b in the time zone (b − a). */
export function calendarDaysBetween(a: ZonedDate, b: ZonedDate): number {
  const ms = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10));
  return Math.round((ms(b.day()) - ms(a.day())) / 86_400_000);
}

/** Difference b − a in the unit (whole units, rounded towards zero). */
export function difference(a: ZonedDate, b: ZonedDate, unit: string): number {
  const u = unitName(unit);
  const trunc = (n: number) => (n < 0 ? Math.ceil(n) : Math.floor(n)) || 0;
  if (u === 'day') return calendarDaysBetween(a, b);
  if (u === 'week') return trunc(calendarDaysBetween(a, b) / 7);
  if (u === 'month' || u === 'year') {
    const pa = a.parts();
    const pb = b.parts();
    let months = (pb.year - pa.year) * 12 + (pb.month - pa.month);
    // Not a full month yet: 15 Jan → 14 Feb is 0 months.
    if (months > 0 && pb.day < pa.day) months--;
    if (months < 0 && pb.day > pa.day) months++;
    return u === 'year' ? trunc(months / 12) : months;
  }
  const size = UNIT_MS[u];
  if (!size) throw new DateValueError(`Unknown time unit “${unit}”`);
  return trunc((b.ms - a.ms) / size);
}
