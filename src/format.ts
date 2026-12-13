/** Formatting helpers: Danish number format, dd/mm YYYY dates in Copenhagen time. */

const TZ = 'Europe/Copenhagen';

export function formatDate(d: Date | number): string {
  const date = typeof d === 'number' ? new Date(d) : d;
  if (Number.isNaN(date.getTime())) return 'unknown date';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  return `${p('day')}/${p('month')} ${p('year')} ${p('hour')}:${p('minute')}`;
}

export function formatPrice(amount: number | undefined | null, currency = 'kr.'): string {
  if (amount === undefined || amount === null || !Number.isFinite(amount)) return 'no price';
  return `${new Intl.NumberFormat('da-DK').format(amount)} ${currency === 'DKK' ? 'kr.' : currency}`;
}

/** "1.12.2026 kl. 10:00" (as DBA shows it) → "01/12 2026 10:00". */
export function danishStampToDisplay(s: string): string {
  const m = s.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})(?:\s*kl\.\s*(\d{1,2}):(\d{2}))?/);
  if (!m) return s.trim();
  const [, d, mo, y, h, mi] = m;
  const date = `${d!.padStart(2, '0')}/${mo!.padStart(2, '0')} ${y}`;
  return h ? `${date} ${h.padStart(2, '0')}:${mi}` : date;
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}
