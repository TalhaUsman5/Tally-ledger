'use client';

import { useEffect, useRef, useState } from 'react';
import type { EarningsMonth } from '@/lib/api';
import { monthLabel } from '@/lib/dates';
import { formatMoney, toChartNumber } from '@/lib/money';

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Clean axis steps: 1, 2, 2.5, 5 × 10^n. */
function niceTicks(max: number, count = 4): number[] {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  const ticks = [];
  for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(v);
  if (ticks[ticks.length - 1]! < max) ticks.push(ticks[ticks.length - 1]! + step);
  return ticks;
}

/** Axis labels: full under 10,000; compact (₦200K) on an axis that reaches it. */
function axisFormatter(currency: string, max: number) {
  return (major: number) => {
    const minor = String(Math.round(major * 100));
    return max >= 10_000 ? formatMoney(minor, currency, { compact: true }) : formatMoney(minor, currency).replace(/\.00$/, '');
  };
}

/**
 * Net earnings by month: one series, so one colour and no legend (the title
 * says what's plotted). Columns ≤ 24px, 4px rounded tops, square at the
 * baseline. Only the latest month is labelled; every value is in the tooltip
 * and in the table view.
 */
export function EarningsChart({ months, currency }: { months: EarningsMonth[]; currency: string }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const height = 220;
  const pad = { top: 28, right: 8, bottom: 26, left: 56 };
  const values = months.map((m) => toChartNumber(m.net, currency));
  const ticks = niceTicks(Math.max(...values, 0));
  const top = ticks[ticks.length - 1]!;
  const plotW = Math.max(width - pad.left - pad.right, 0);
  const plotH = height - pad.top - pad.bottom;
  const slot = months.length ? plotW / months.length : 0;
  const barW = Math.min(24, slot * 0.55);
  const y = (v: number) => pad.top + plotH - (v / top) * plotH;
  const fmt = axisFormatter(currency, top);
  const last = months.length - 1;
  const hovered = active !== null ? months[active] : null;

  return (
    <figure className="m-0">
      {/* On touch, a tapped bar keeps its tooltip until another bar is tapped. */}
      <div ref={ref} className="relative" onPointerLeave={(e) => e.pointerType === 'mouse' && setActive(null)}>
        {width > 0 && (
          <svg width={width} height={height} role="img" aria-label={`Net earnings by month in ${currency}`} className="block overflow-visible">
            {ticks.map((t) => (
              <g key={t}>
                <line x1={pad.left} x2={width - pad.right} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'var(--color-axis)' : 'var(--color-grid)'} strokeWidth={1} shapeRendering="crispEdges" />
                <text x={pad.left - 10} y={y(t)} dy="0.32em" textAnchor="end" className="tabular fill-subtle text-[11px]">
                  {fmt(t)}
                </text>
              </g>
            ))}
            {months.map((m, i) => {
              const v = values[i]!;
              const cx = pad.left + slot * i + slot / 2;
              const x = cx - barW / 2;
              const yTop = y(v);
              const h = pad.top + plotH - yTop;
              const r = Math.min(4, h, barW / 2);
              return (
                <g key={m.month}>
                  {h > 0 && (
                    <path
                      d={`M${x},${yTop + h} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + barW - r} Q${x + barW},${yTop} ${x + barW},${yTop + r} V${yTop + h} Z`}
                      fill="var(--color-series-1)"
                      opacity={active === null || active === i ? 1 : 0.45}
                      className="transition-opacity"
                    />
                  )}
                  <text x={cx} y={height - 6} textAnchor="middle" className={`text-[11px] ${i === last ? 'fill-ink font-semibold' : 'fill-subtle'}`}>
                    {monthLabel(m.month)}
                  </text>
                  {i === last && v > 0 && active === null && (
                    <text x={cx} y={yTop - 8} textAnchor="middle" className="tabular fill-ink text-[11px] font-bold">
                      {formatMoney(m.net, currency, { compact: true })}
                    </text>
                  )}
                  {/* Hit target: the whole slot, not just the painted bar. */}
                  <rect
                    x={pad.left + slot * i}
                    y={pad.top}
                    width={slot}
                    height={plotH}
                    fill="transparent"
                    tabIndex={0}
                    role="button"
                    aria-label={`${monthLabel(m.month, 'long')}: net ${formatMoney(m.net, currency)} from ${m.orders} orders`}
                    onPointerEnter={() => setActive(i)}
                    onPointerDown={() => setActive(i)}
                    onFocus={() => setActive(i)}
                    onBlur={() => setActive(null)}
                    className="cursor-pointer outline-none"
                  />
                </g>
              );
            })}
          </svg>
        )}
        {hovered && active !== null && (
          <div
            className="pointer-events-none absolute z-10 min-w-40 -translate-x-1/2 rounded-xl bg-white px-3 py-2 text-xs shadow-[var(--shadow-float)] ring-1 ring-line"
            style={{ left: Math.min(Math.max(pad.left + slot * active + slot / 2, 80), width - 80), top: 0 }}
          >
            <p className="tabular text-sm font-bold text-ink">{formatMoney(hovered.net, currency)}</p>
            <p className="text-muted">Net earnings · {monthLabel(hovered.month, 'long')}</p>
            <p className="mt-1 text-subtle">
              {hovered.orders} order{hovered.orders === 1 ? '' : 's'} · {formatMoney(hovered.gross, currency)} sales
            </p>
          </div>
        )}
      </div>
      <TableView months={months} currency={currency} />
    </figure>
  );
}

function TableView({ months, currency }: { months: EarningsMonth[]; currency: string }) {
  return (
    <details className="mt-3 text-xs">
      <summary className="touch-target inline-block cursor-pointer py-1 font-semibold text-brand-700 select-none">View as table</summary>
      <div className="mt-2 overflow-x-auto">
        <table className="tabular w-full min-w-[540px] text-right">
          <thead className="text-subtle">
            <tr>
              <th className="py-1.5 text-left font-semibold">Month</th>
              <th className="font-semibold">Orders</th>
              <th className="font-semibold">Sales</th>
              <th className="font-semibold">Commission</th>
              <th className="font-semibold">VAT</th>
              <th className="font-semibold">Refunds</th>
              <th className="font-semibold">Net</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {months.map((m) => (
              <tr key={m.month}>
                <td className="py-1.5 text-left">{monthLabel(m.month, 'long')}</td>
                <td>{m.orders}</td>
                <td>{formatMoney(m.gross, currency)}</td>
                <td>{formatMoney(m.commission, currency)}</td>
                <td>{formatMoney(m.vat, currency)}</td>
                <td>{formatMoney(m.refunds, currency)}</td>
                <td className="font-semibold">{formatMoney(m.net, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export interface Part {
  label: string;
  amount: string; // minor units
  color: string;
}

/**
 * One whole split into parts (tall segmented bar). Each block prints its share
 * when it fits; the legend names the parts in block order and gives amounts.
 */
export function SegmentedBar({ parts, currency }: { parts: Part[]; currency: string }) {
  const [active, setActive] = useState<number | null>(null);
  const total = parts.reduce((s, p) => s + Number(p.amount), 0);
  if (total <= 0) return <p className="text-sm text-subtle">No sales in this period yet.</p>;
  const share = (p: Part) => Number(p.amount) / total;
  const pct = (p: Part) => `${Math.round(share(p) * 100)}%`;
  const summary = parts.map((p) => `${p.label} ${formatMoney(p.amount, currency)} (${pct(p)})`).join(', ');

  return (
    <div>
      <div className="relative flex h-7 gap-[2px]" role="img" aria-label={`Where sales went: ${summary}`} onPointerLeave={(e) => e.pointerType === 'mouse' && setActive(null)}>
        {parts.map((p, i) =>
          Number(p.amount) > 0 ? (
            <div
              key={p.label}
              tabIndex={0}
              aria-label={`${p.label}: ${formatMoney(p.amount, currency)}, ${pct(p)}`}
              onPointerEnter={() => setActive(i)}
              onPointerDown={() => setActive(i)}
              onFocus={() => setActive(i)}
              onBlur={() => setActive(null)}
              className="flex items-center rounded-[4px] px-2 text-[11px] font-bold text-white outline-offset-2 transition-opacity"
              style={{ flexGrow: share(p), flexBasis: 0, background: p.color, opacity: active === null || active === i ? 1 : 0.55 }}
            >
              {share(p) >= 0.12 ? pct(p) : ''}
            </div>
          ) : null,
        )}
        {active !== null && (
          <div className="pointer-events-none absolute top-9 left-0 z-10 rounded-xl bg-white px-3 py-2 text-xs shadow-[var(--shadow-float)] ring-1 ring-line">
            <p className="tabular text-sm font-bold">{formatMoney(parts[active]!.amount, currency)}</p>
            <p className="text-muted">
              {parts[active]!.label} · {pct(parts[active]!)}
            </p>
          </div>
        )}
      </div>
      <ul className="mt-4 space-y-2">
        {parts.map((p) => (
          <li key={p.label} className="flex items-center gap-2 text-sm">
            <span className="size-2.5 rounded-[3px]" style={{ background: p.color }} aria-hidden />
            <span className="flex-1 text-muted">{p.label}</span>
            <span className="tabular font-semibold text-ink">{formatMoney(p.amount, currency)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Thin meter: fill on a lighter step of the same ramp. */
export function Meter({ value, label, tone = 'brand' }: { value: number; label: string; tone?: 'brand' | 'light' }) {
  const v = Math.min(Math.max(value, 0), 1);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(v * 100)}
      className={`h-2 w-full overflow-hidden rounded-full ${tone === 'light' ? 'bg-white/20' : 'bg-brand-100'}`}
    >
      <div className={`h-full rounded-full ${tone === 'light' ? 'bg-white' : 'bg-brand-600'}`} style={{ width: `${v * 100}%` }} />
    </div>
  );
}

/** A ring meter for "checks passed". */
export function Ring({ value, label, children }: { value: number; label: string; children: React.ReactNode }) {
  const r = 30;
  const c = 2 * Math.PI * r;
  return (
    <div className="relative size-20 shrink-0" role="progressbar" aria-label={label} aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <svg viewBox="0 0 76 76" className="size-20 -rotate-90">
        <circle cx="38" cy="38" r={r} fill="none" stroke="rgb(255 255 255 / 0.2)" strokeWidth="7" />
        <circle cx="38" cy="38" r={r} fill="none" stroke="#ffffff" strokeWidth="7" strokeLinecap="round" strokeDasharray={`${c * value} ${c}`} />
      </svg>
      <div className="absolute inset-0 grid place-items-center text-sm font-bold text-white">{children}</div>
    </div>
  );
}
