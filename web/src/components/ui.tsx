import clsx from 'clsx';
import { ChevronRight, CircleCheck, CircleX, Clock, TriangleAlert, type LucideIcon } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';

export function Card({ className, children, id }: { className?: string; children: ReactNode; id?: string }) {
  return (
    <section id={id} className={clsx('rounded-3xl bg-white shadow-[var(--shadow-card)] ring-1 ring-black/[0.03]', className)}>
      {children}
    </section>
  );
}

export function SectionHeader({ title, href, linkLabel = 'See all' }: { title: string; href?: string; linkLabel?: string }) {
  return (
    <div className="mb-3 flex items-center justify-between">
      <h2 className="text-[15px] font-bold text-ink">{title}</h2>
      {href && (
        <Link href={href} className="touch-target flex items-center gap-0.5 text-xs font-semibold text-brand-700 hover:text-brand-800">
          {linkLabel}
          <ChevronRight className="size-3.5" aria-hidden />
        </Link>
      )}
    </div>
  );
}

export function PageTitle({ title, subtitle, action }: { title: string; subtitle?: string; action?: ReactNode }) {
  return (
    <header className="mb-5 flex items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-extrabold tracking-tight text-ink">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted">{subtitle}</p>}
      </div>
      {action}
    </header>
  );
}

export function IconBadge({ icon: Icon, tone = 'brand' }: { icon: LucideIcon; tone?: 'brand' | 'blue' | 'orange' | 'red' | 'gray' }) {
  const tones = {
    brand: 'bg-brand-100 text-brand-700',
    blue: 'bg-[#e3eefc] text-[#1b64be]',
    orange: 'bg-[#fdeadf] text-[#b4501a]',
    red: 'bg-[#fbe3e3] text-critical-ink',
    gray: 'bg-[#eef1f0] text-muted',
  };
  return (
    <span className={clsx('grid size-11 shrink-0 place-items-center rounded-2xl', tones[tone])}>
      <Icon className="size-5" aria-hidden strokeWidth={2.2} />
    </span>
  );
}

/** Status never relies on colour alone: icon + label, always. */
export function StatusPill({ tone, children }: { tone: 'good' | 'pending' | 'warning' | 'critical' | 'neutral'; children: ReactNode }) {
  const map = {
    good: { cls: 'bg-[#e4f6e7] text-good-ink', icon: CircleCheck },
    pending: { cls: 'bg-brand-50 text-brand-800 ring-1 ring-brand-200', icon: Clock },
    warning: { cls: 'bg-[#fff4d6] text-warning-ink', icon: TriangleAlert },
    critical: { cls: 'bg-[#fde7e7] text-critical-ink', icon: CircleX },
    neutral: { cls: 'bg-[#eef1f0] text-muted', icon: Clock },
  }[tone];
  const Icon = map.icon;
  return (
    <span className={clsx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold', map.cls)}>
      <Icon className="size-3" aria-hidden strokeWidth={2.5} />
      {children}
    </span>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={clsx('skeleton rounded-xl', className)} aria-hidden />;
}

export function Segmented({ items, active }: { items: { label: string; href: string; value: string }[]; active: string }) {
  return (
    <nav className="flex rounded-full bg-white/80 p-1 ring-1 ring-line" aria-label="Filter">
      {items.map((item) => (
        <Link
          key={item.value}
          href={item.href}
          scroll={false}
          aria-current={item.value === active ? 'page' : undefined}
          className={clsx(
            'flex flex-1 items-center justify-center rounded-full px-3 py-1.5 text-center text-xs font-semibold transition-colors max-lg:min-h-10',
            item.value === active ? 'bg-brand-800 text-white shadow-sm' : 'text-muted hover:text-ink',
          )}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

export function EmptyState({ icon: Icon, title, body }: { icon: LucideIcon; title: string; body: string }) {
  return (
    <div className="flex flex-col items-center px-6 py-10 text-center">
      <span className="mb-3 grid size-12 place-items-center rounded-2xl bg-brand-50 text-brand-700">
        <Icon className="size-6" aria-hidden />
      </span>
      <p className="text-sm font-semibold text-ink">{title}</p>
      <p className="mt-1 max-w-xs text-xs text-muted">{body}</p>
    </div>
  );
}

export function Avatar({ name, size = 'md' }: { name: string; size?: 'md' | 'lg' }) {
  const initials = name
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0])
    .join('')
    .toUpperCase();
  return (
    <span
      className={`grid shrink-0 place-items-center rounded-full bg-gradient-to-br from-brand-500 to-brand-800 font-bold text-white ${
        size === 'lg' ? 'size-16 text-xl' : 'size-10 text-sm'
      }`}
      aria-hidden
    >
      {initials}
    </span>
  );
}
