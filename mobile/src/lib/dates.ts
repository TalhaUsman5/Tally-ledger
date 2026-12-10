import { useEffect, useState } from 'react';
/** Dates are shown in the marketplace's timezone (Lagos), whatever the phone's. */
export const TZ = 'Africa/Lagos';

const fmt = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, ...o });
const dayKeyFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

export const dayKey = (iso: string | Date) => dayKeyFmt.format(new Date(iso));

export function dayLabel(iso: string, now = new Date()): string {
  const key = dayKey(iso);
  if (key === dayKey(now)) return 'Today';
  if (key === dayKey(new Date(now.getTime() - 86_400_000))) return 'Yesterday';
  return fmt({ weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(iso));
}

export const timeOfDay = (iso: string) => fmt({ hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
export const shortDate = (iso: string) => fmt({ day: 'numeric', month: 'short' }).format(new Date(iso));
export const longDate = (iso: string) => fmt({ weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
export const monthShort = (yyyyMm: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short' }).format(new Date(`${yyyyMm}-01T00:00:00Z`));

export function greeting(now = new Date()): string {
  const hour = Number(fmt({ hour: 'numeric', hour12: false }).format(now));
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}

export function relativeFuture(iso: string, now = new Date()): string {
  const ms = new Date(iso).getTime() - now.getTime();
  if (ms <= 0) return 'any moment now';
  const hours = Math.round(ms / 3_600_000);
  if (hours < 24) return `in ${Math.max(hours, 1)} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(ms / 86_400_000);
  return `in ${days} day${days === 1 ? '' : 's'}`;
}

export function timeAgo(iso: string, now = new Date()): string {
  const mins = Math.round((now.getTime() - new Date(iso).getTime()) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return shortDate(iso);
}

/** The current time, re-read every `intervalMs` so countdowns stay live without impure renders. */
export function useNow(intervalMs: number, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, active]);
  return now;
}
