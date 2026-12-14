/** Dates are shown in the marketplace's timezone (Lagos), not the server's. */
export const TZ = 'Africa/Lagos';

const dayKeyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
export const dayKey = (iso: string | Date) => dayKeyFmt.format(new Date(iso));

export function dayLabel(iso: string, now = new Date()): string {
  const key = dayKey(iso);
  if (key === dayKey(now)) return 'Today';
  if (key === dayKey(new Date(now.getTime() - 86_400_000))) return 'Yesterday';
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: undefined }).format(new Date(iso));
}

export const timeOfDay = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

export const shortDate = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: 'numeric', month: 'short' }).format(new Date(iso));

export const longDate = (iso: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: TZ, weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));

export const monthLabel = (yyyyMm: string, style: 'short' | 'long' = 'short') =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: style, year: style === 'long' ? 'numeric' : undefined }).format(
    new Date(`${yyyyMm}-01T00:00:00Z`),
  );

export function greeting(now = new Date()): string {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: 'numeric', hour12: false }).format(now));
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}

/** "in 3 days", "in 5 hours", "today". */
export function relativeFuture(iso: string, now = new Date()): string {
  const ms = new Date(iso).getTime() - now.getTime();
  if (ms <= 0) return 'any moment now';
  const hours = Math.round(ms / 3_600_000);
  if (hours < 24) return `in ${Math.max(hours, 1)} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(ms / 86_400_000);
  return `in ${days} day${days === 1 ? '' : 's'}`;
}

/** "5 minutes", "24 hours", "2 days": for hold lengths set in seconds. Null for none. */
export function durationLabel(seconds: number): string | null {
  if (seconds <= 0) return null;
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (seconds < 3600) return unit(Math.max(1, Math.round(seconds / 60)), 'minute');
  if (seconds < 2 * 86_400) return unit(Math.round(seconds / 3600), 'hour');
  return unit(Math.round(seconds / 86_400), 'day');
}
