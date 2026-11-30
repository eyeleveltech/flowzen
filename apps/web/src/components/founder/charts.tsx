'use client';

import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { formatMoney, type FounderStats } from '@/lib/api-v2';
import { compactMoney } from '@/components/brief/format';

/**
 * The Founder page's charts, drawn by hand in inline SVG the way the brief's
 * sparklines are — no chart library (founder page plan).
 */

/** "2026-11" → "Nov"; January and the first month carry the year: "Jan ’26". */
export function monthTick(month: string, first = false) {
  const [y, m] = month.split('-').map(Number);
  const name = new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' });
  return m === 1 || first ? `${name} ’${String(y).slice(2)}` : name;
}

/** "2026-11" → "November 2026". */
export function monthLong(month: string) {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

type HealthRow = FounderStats['health']['perMonth'][number];

const COL = 100;
const H = 160;
const PAD_TOP = 10;

/**
 * Thirteen months: invoiced and collected as a pair of bars, the retainer
 * book as a gold line across them. This month is drawn lighter and says "so
 * far". Each month is a hover and tap target that says itself in full.
 *
 * Wider than a phone, so it scrolls sideways inside its card — never the page.
 */
export function HealthChart({ rows, thisMonth }: { rows: HealthRow[]; thisMonth: string }) {
  const [active, setActive] = useState<number | null>(null);
  // On a phone the chart is wider than the card: open on the latest months, not the oldest.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, []);
  const W = COL * rows.length;
  const max = Math.max(1, ...rows.flatMap((r) => [r.invoiced, r.collected, r.retainerBook]));
  const y = (v: number) => H - (v / max) * (H - PAD_TOP);
  const bar = (i: number, k: 0 | 1, v: number) => {
    const x = i * COL + 18 + k * 34;
    return { x, y: y(v), w: 30, h: H - y(v) };
  };
  const line = rows.map((r, i) => `${i ? 'L' : 'M'}${i * COL + COL / 2} ${y(r.retainerBook).toFixed(2)}`).join(' ');
  const said = (r: HealthRow) =>
    `${monthLong(r.month)}${r.month === thisMonth ? ' so far' : ''}: invoiced ${formatMoney(r.invoiced)}, collected ${formatMoney(r.collected)}, retainer book ${formatMoney(r.retainerBook)}` +
    `${r.clientsWon ? `, ${r.clientsWon} new ${r.clientsWon === 1 ? 'client' : 'clients'} won` : ''}${r.retainersStopped ? `, ${r.retainersStopped} ${r.retainersStopped === 1 ? 'retainer' : 'retainers'} stopped` : ''}`;

  return (
    <div ref={scroller} className="-mx-4 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0" data-testid="health-chart">
      <div className="relative min-w-[640px]">
        {/* The scale: the top and the middle, in lakhs or crores. */}
        <div className="pointer-events-none absolute inset-x-0 top-0 h-40" aria-hidden="true">
          {[1, 0.5].map((f) => (
            <div key={f} className="absolute inset-x-0 border-t border-dashed border-border" style={{ top: `${((H - (H - PAD_TOP) * f) / H) * 100}%` }}>
              <span className="absolute -top-2 left-0 bg-white pr-1 text-micro text-secondary">{compactMoney(max * f)}</span>
            </div>
          ))}
        </div>

        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="block h-40 w-full overflow-visible" aria-hidden="true">
          {rows.map((r, i) => {
            const soFar = r.month === thisMonth;
            const dim = soFar ? 0.45 : 1;
            const a = bar(i, 0, r.invoiced);
            const b = bar(i, 1, r.collected);
            return (
              <g key={r.month} opacity={active === null || active === i ? 1 : 0.55}>
                <rect x={a.x} y={a.y} width={a.w} height={Math.max(0, a.h)} rx={3} fill="var(--color-primary)" fillOpacity={0.85 * dim} />
                <rect x={b.x} y={b.y} width={b.w} height={Math.max(0, b.h)} rx={3} fill="var(--color-success)" fillOpacity={0.45 * dim} />
              </g>
            );
          })}
          <path d={line} fill="none" stroke="var(--color-warning)" strokeWidth={2} vectorEffect="non-scaling-stroke" strokeLinejoin="round" strokeLinecap="round" />
        </svg>

        {/* The retainer book's points: round, whatever the chart's width. */}
        {rows.map((r, i) => (
          <span
            key={r.month}
            aria-hidden="true"
            className="pointer-events-none absolute h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-warning bg-white"
            style={{ left: `${((i * COL + COL / 2) / W) * 100}%`, top: `${(y(r.retainerBook) / H) * 160}px` }}
          />
        ))}

        {/* One target per month, the chart's full height, with its labels under it. */}
        <div className="absolute inset-x-0 top-0 flex h-40">
          {rows.map((r, i) => (
            <button
              key={r.month}
              type="button"
              aria-label={said(r)}
              onMouseEnter={() => setActive(i)}
              onMouseLeave={() => setActive(null)}
              onFocus={() => setActive(i)}
              onBlur={() => setActive(null)}
              onClick={() => setActive((a) => (a === i ? null : i))}
              className="h-full flex-1 cursor-default rounded-sm outline-none focus-visible:bg-primary/5"
            />
          ))}
        </div>

        <div className="mt-2 flex">
          {rows.map((r, i) => (
            <div key={r.month} className="flex-1 text-center">
              <p className={cn('text-micro', r.month === thisMonth ? 'text-secondary' : 'text-body')}>{monthTick(r.month, i === 0)}</p>
              {r.month === thisMonth && <p className="text-micro italic text-secondary">so far</p>}
              {r.clientsWon > 0 && <p className="text-micro font-medium text-success">+{r.clientsWon} won</p>}
              {r.retainersStopped > 0 && <p className="text-micro font-medium text-danger">−{r.retainersStopped} stopped</p>}
            </div>
          ))}
        </div>

        {active !== null && (
          <div
            role="tooltip"
            className={cn(
              'pointer-events-none absolute top-0 z-10 w-56 rounded-md border border-border bg-white px-3 py-2 text-xs text-body shadow-overlay',
              active < 2 ? 'left-0' : active > rows.length - 3 ? 'right-0' : '-translate-x-1/2',
            )}
            style={active >= 2 && active <= rows.length - 3 ? { left: `${((active * COL + COL / 2) / W) * 100}%` } : undefined}
          >
            <p className="font-medium text-primary">
              {monthLong(rows[active].month)}
              {rows[active].month === thisMonth ? ' · so far' : ''}
            </p>
            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
              <dt className="text-secondary">Invoiced</dt>
              <dd className="text-right tabular-nums">{formatMoney(rows[active].invoiced)}</dd>
              <dt className="text-secondary">Collected</dt>
              <dd className="text-right tabular-nums">{formatMoney(rows[active].collected)}</dd>
              <dt className="text-secondary">Retainer book</dt>
              <dd className="text-right tabular-nums">{formatMoney(rows[active].retainerBook)}</dd>
            </dl>
          </div>
        )}
      </div>
    </div>
  );
}

export function HealthLegend() {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-secondary">
      <li className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm bg-primary/85" aria-hidden="true" />
        Invoiced
      </li>
      <li className="inline-flex items-center gap-1.5">
        <span className="h-2.5 w-2.5 rounded-sm bg-success/45" aria-hidden="true" />
        Collected
      </li>
      <li className="inline-flex items-center gap-1.5">
        <span className="h-0.5 w-3 rounded-full bg-warning" aria-hidden="true" />
        Retainer book
      </li>
    </ul>
  );
}

/**
 * Six months of a count as small bars — tasks done per month for a
 * department. A month with none is a hairline, not nothing, so the six still
 * read as six.
 */
export function MiniBars({ points, label }: { points: { month: string; count: number }[]; label: string }) {
  const max = Math.max(1, ...points.map((p) => p.count));
  return (
    <div className="flex h-7 items-end gap-0.5" role="img" aria-label={label} data-testid="mini-bars">
      {points.map((p, i) => (
        <span
          key={p.month}
          title={`${monthTick(p.month)}: ${p.count} done`}
          className={cn('w-2 rounded-t-sm', i === points.length - 1 ? 'bg-primary/40' : 'bg-primary/75')}
          style={{ height: `${Math.max(2, (p.count / max) * 28)}px` }}
        />
      ))}
    </div>
  );
}

/** A horizontal bar for a share of the largest value in a list. */
export function ShareBar({ value, max, tone = 'primary' }: { value: number; max: number; tone?: 'primary' | 'muted' }) {
  // None is no bar at all; a little is at least a sliver.
  const pct = max > 0 && value > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle" aria-hidden="true">
      <div className={cn('h-full rounded-full', tone === 'primary' ? 'bg-primary/70' : 'bg-secondary/40')} style={{ width: `${pct}%` }} />
    </div>
  );
}
