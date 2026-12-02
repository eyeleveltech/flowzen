'use client';

/**
 * Founder — how the business is doing over time (founder page plan).
 *
 * Today answers "what needs me this morning"; this page answers "how is the
 * business doing": the last 12 complete months and this one so far, in the
 * studio's timezone. Four cards — business health full width, then the sales
 * pipeline, the team and client value — each a small chart, a few figures and
 * a link to the screen that holds the detail.
 *
 * Management with the "Founder page" switch only. The figures are the Money
 * screen's and the brief's own (one definition on the server, never a copy),
 * worked out once and held ten minutes; Refresh works them out again.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, Lock, RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import { STAGE_LABEL } from '@flowzen/shared';
import { api, ApiError, formatMoney, type FounderStats } from '@/lib/api-v2';
import { usePageHeader } from '@/hooks/usePageHeader';
import { ScreenMessage } from '@/components/ui/screen-message';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { compactMoney } from '@/components/brief/format';
import { HEALTH } from '@/components/work/RetainerHealth';
import { HealthChart, HealthLegend, MiniBars, ShareBar, monthTick } from '@/components/founder/charts';
import { EmptyState } from '@/components/ui/empty-state';

const short = (n: number) => compactMoney(n);

function Card({ title, links, children, className }: { title: string; links: { label: string; href: string }[]; children: React.ReactNode; className?: string }) {
  return (
    <section className={cn('min-w-0 rounded-card border border-border bg-white p-4 sm:p-5', className)} aria-label={title}>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-primary">{title}</h2>
        <div className="flex flex-wrap gap-3">
          {links.map((l) => (
            <Link key={l.href} href={l.href} className="inline-flex items-center gap-1 text-xs font-medium text-secondary hover:text-primary">
              {l.label}
              <ArrowRight className="h-3 w-3" aria-hidden="true" />
            </Link>
          ))}
        </div>
      </div>
      {children}
    </section>
  );
}

function Figure({ label, value, note, tone }: { label: string; value: React.ReactNode; note?: React.ReactNode; tone?: 'good' | 'bad' }) {
  return (
    <div className="min-w-0">
      <p className="eyebrow">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums tracking-tight text-primary">{value}</p>
      {note && <p className={cn('mt-0.5 text-xs', tone === 'good' ? 'text-success' : tone === 'bad' ? 'text-danger' : 'text-secondary')}>{note}</p>}
    </div>
  );
}

/** "Updated 4 min ago" — kept current while the page is open. */
function useAgo(iso: string | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!iso) return '';
  const min = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000));
  return min < 1 ? 'Updated just now' : `Updated ${min} min ago`;
}

export default function FounderPage() {
  usePageHeader('Founder', 'The last 12 months and this one');
  const qc = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const { data, error, isPending, refetch } = useQuery({
    queryKey: ['founder'],
    queryFn: () => api.founder.get(),
    staleTime: 60_000,
    retry: (n, e) => !(e instanceof ApiError && e.status === 403) && n < 2,
  });
  const ago = useAgo(data?.computedAt);

  const refresh = async () => {
    setRefreshing(true);
    try {
      const fresh = await api.founder.get(true);
      qc.setQueryData(['founder'], fresh);
      if (!fresh.refreshed) toast('Worked out under a minute ago. These are the latest figures.');
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : 'Could not refresh the figures.');
    } finally {
      setRefreshing(false);
    }
  };

  if (isPending) return <FounderSkeleton />;
  if (error || !data) {
    const closed = error instanceof ApiError && error.status === 403;
    return (
      <div className="page-shell">
        <ScreenMessage
          icon={closed ? Lock : AlertTriangle}
          title={closed ? 'The Founder page is not on for you' : 'Couldn’t load the Founder page'}
          message={
            closed
              ? 'It is for Management, and turned on person by person: Team → Access → “Founder page”.'
              : error instanceof ApiError
                ? error.message
                : 'Check your connection, then try again.'
          }
          actions={closed ? [{ label: 'Go to My Work', href: '/my-work', primary: true }] : [{ label: 'Try again', onClick: () => refetch(), primary: true }]}
        />
      </div>
    );
  }

  return (
    <div className="page-shell">
      <div className="mx-auto w-full max-w-300 space-y-4">
        <div className="flex flex-wrap items-center justify-end gap-2 text-xs text-secondary">
          <span data-testid="founder-updated">{ago}</span>
          <span aria-hidden="true">·</span>
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={refreshing}
            className="inline-flex items-center gap-1 rounded font-medium text-secondary hover:text-primary disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <RefreshCw className={cn('h-3 w-3', refreshing && 'animate-spin')} aria-hidden="true" />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        <HealthCard data={data} />
        <div className="grid gap-4 lg:grid-cols-2">
          <PipelineCard data={data} />
          <TeamCard data={data} />
          <ClientsCard data={data} className="lg:col-span-2" />
        </div>
      </div>
    </div>
  );
}

// ── 1. Business health ───────────────────────────────────────────────────────

function HealthCard({ data }: { data: FounderStats }) {
  const h = data.health;
  const yoy = h.invoicedYearBefore && h.invoicedYearBefore > 0 ? Math.round(((h.invoicedLast12 - h.invoicedYearBefore) / h.invoicedYearBefore) * 100) : null;
  const change = h.retainerBookChange3m;
  return (
    <Card title="Business health" links={[{ label: 'Money', href: '/money' }, { label: 'Forecast', href: '/forecast' }]}>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" data-testid="health-figures">
        <Figure
          label="Invoiced, last 12 months"
          value={short(h.invoicedLast12)}
          note={h.invoicedYearBefore === null ? 'A year earlier: —' : `A year earlier: ${short(h.invoicedYearBefore)}${yoy !== null ? ` (${yoy >= 0 ? '+' : ''}${yoy}%)` : ''}`}
          tone={yoy === null ? undefined : yoy >= 0 ? 'good' : 'bad'}
        />
        <Figure label="Collected, last 12 months" value={short(h.collectedLast12)} />
        <Figure label="Retainer book now" value={short(h.retainerBookNow)} note="A month, from active retainers" />
        <Figure
          label="Book vs 3 months ago"
          value={`${change > 0 ? '+' : change < 0 ? '−' : ''}${short(Math.abs(change))}`}
          tone={change > 0 ? 'good' : change < 0 ? 'bad' : undefined}
          note={change === 0 ? 'No change' : change > 0 ? 'Grown' : 'Shrunk'}
        />
      </div>
      <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
        <HealthLegend />
        <p className="text-xs text-secondary">Before GST · tap a month for its figures</p>
      </div>
      <div className="mt-3">
        <HealthChart rows={h.perMonth} thisMonth={data.thisMonth} />
      </div>
    </Card>
  );
}

// ── 2. Sales pipeline ────────────────────────────────────────────────────────

function PipelineCard({ data }: { data: FounderStats }) {
  const p = data.pipeline;
  const maxCount = Math.max(1, ...p.byStage.map((s) => s.count));
  const w = p.winRate;
  const moved = w.last6.percent !== null && w.before6.percent !== null ? w.last6.percent - w.before6.percent : null;
  return (
    <Card title="Sales pipeline" links={[{ label: 'Pipeline', href: '/pipeline' }]}>
      <p className="eyebrow mb-2">Open now, by stage</p>
      <ul className="space-y-2" data-testid="pipeline-stages">
        {p.byStage.map((s) => (
          <li key={s.stage} className="grid grid-cols-[minmax(0,8rem)_1fr_auto] items-center gap-3 text-sm">
            <span className="truncate text-body">{STAGE_LABEL[s.stage] ?? s.stage}</span>
            <ShareBar value={s.count} max={maxCount} />
            <span className="whitespace-nowrap text-right tabular-nums text-body">
              {s.count}
              <span className="text-secondary"> · {s.value === null ? 'no price yet' : short(s.value)}</span>
            </span>
          </li>
        ))}
      </ul>

      <div className="mt-5 grid grid-cols-2 gap-4">
        <Figure
          label="Win rate, last 6 months"
          value={w.last6.percent === null ? '—' : `${w.last6.percent}%`}
          note={
            w.last6.closed
              ? `${w.last6.won} of ${w.last6.closed} closed · before: ${w.before6.percent === null ? '—' : `${w.before6.percent}%`}`
              : 'Nothing closed yet'
          }
          tone={moved === null || moved === 0 ? undefined : moved > 0 ? 'good' : 'bad'}
        />
        <Figure
          label="Days to close"
          value={p.medianDaysToClose === null ? '—' : `${Math.round(p.medianDaysToClose)} days`}
          note="Median, deals won in the last 6 months"
        />
        <Figure
          label="Average retainer won"
          value={p.averageWon.retainer.average === null ? '—' : short(p.averageWon.retainer.average)}
          note={`${p.averageWon.retainer.count} won in 6 months`}
        />
        <Figure
          label="Average project won"
          value={p.averageWon.project.average === null ? '—' : short(p.averageWon.project.average)}
          note={`${p.averageWon.project.count} won in 6 months`}
        />
      </div>

      <p className="eyebrow mb-2 mt-5">Why deals were lost, last 6 months</p>
      {p.lostReasons.length ? (
        <ul className="space-y-1.5 text-sm" data-testid="lost-reasons">
          {p.lostReasons.map((r) => (
            <li key={r.reason} className="flex items-baseline justify-between gap-3">
              <span className={cn('min-w-0 truncate', r.reason === 'No reason given' ? 'italic text-secondary' : 'text-body')}>{r.reason}</span>
              <span className="tabular-nums text-secondary">{r.count}</span>
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState size="sm" title="No deals lost." />
      )}
    </Card>
  );
}

// ── 3. Client value ──────────────────────────────────────────────────────────

const DEPENDENCE_TONE = {
  ok: 'bg-success-tint text-success',
  amber: 'bg-warning-tint text-warning-ink',
  red: 'bg-danger-tint text-danger',
} as const;

function ProfitCell({ profit }: { profit: FounderStats['clients']['top'][number]['profit'] }) {
  if (profit.state === 'none' || profit.known === null)
    return (
      <span className="text-secondary" title="No costs recorded against this client's months or projects">
        —
      </span>
    );
  if (profit.state === 'part')
    return (
      <span className="text-secondary" title="Some months or projects have no costs recorded, so only part of the profit is known">
        {short(profit.known)} <span className="text-micro">part known</span>
      </span>
    );
  return <span className={cn('tabular-nums', profit.known < 0 ? 'text-danger' : 'text-body')}>{short(profit.known)}</span>;
}

function ClientsCard({ data, className }: { data: FounderStats; className?: string }) {
  const c = data.clients;
  const max = c.top[0]?.invoiced ?? 0;
  return (
    <Card title="Client value" links={[{ label: 'Live work', href: '/live-work' }]} className={className}>
      <div className="grid gap-6 xl:grid-cols-[3fr_2fr]">
        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
            <p className="eyebrow">Top clients, last 12 months</p>
            {c.dependence.top3Percent !== null && (
              <span className={cn('rounded-full px-2.5 py-0.5 text-xs font-medium', DEPENDENCE_TONE[c.dependence.level])} data-testid="dependence">
                Top 3 clients = {c.dependence.top3Percent}% of invoicing
              </span>
            )}
          </div>
          {c.top.length ? (
            <div className="-mx-4 overflow-x-auto sm:-mx-5">
              <table className="data-table w-full min-w-[480px]" data-testid="top-clients">
                <thead>
                  <tr>
                    <th className="eyebrow text-left">Client</th>
                    <th className="eyebrow text-right">Invoiced</th>
                    <th className="eyebrow text-right">Collected</th>
                    <th className="eyebrow text-right">Profit</th>
                  </tr>
                </thead>
                <tbody>
                  {c.top.map((row) => (
                    <tr key={row.companyId}>
                      <td>
                        <Link href={`/companies/${row.companyId}`} className="block truncate font-medium text-body hover:text-primary">
                          {row.name}
                        </Link>
                        <div className="mt-1 max-w-48">
                          <ShareBar value={row.invoiced} max={max} />
                        </div>
                      </td>
                      <td className="text-right tabular-nums" title={formatMoney(row.invoiced)}>
                        {short(row.invoiced)}
                      </td>
                      <td className="text-right tabular-nums text-secondary" title={formatMoney(row.collected)}>
                        {short(row.collected)}
                      </td>
                      <td className="text-right">
                        <ProfitCell profit={row.profit} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <EmptyState size="sm" title="Nothing invoiced in the last 12 months." />
          )}
          <p className="mt-2 text-xs text-secondary">Profit is retainer months and finished projects with costs recorded. Never the fee when costs are missing.</p>
        </div>

        <div className="min-w-0">
          <p className="eyebrow mb-2">Retainer health, last 6 months</p>
          {c.healthGrid.length ? (
            <ul className="divide-y divide-border" data-testid="health-grid">
              <li className="grid grid-cols-[minmax(0,1fr)_auto] gap-3 pb-1.5" aria-hidden="true">
                <span />
                <span className="flex gap-1.5">
                  {c.healthMonths.map((m) => (
                    <span key={m} className="w-2.5 text-center text-micro leading-none text-secondary">
                      {monthTick(m).slice(0, 1)}
                    </span>
                  ))}
                </span>
              </li>
              {c.healthGrid.map((r) => (
                <li key={r.retainerId}>
                  <Link href={`/retainers/${r.retainerId}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded py-1.5 text-sm hover:bg-subtle/50">
                    <span className="truncate text-body">{r.companyName}</span>
                    <span className="flex gap-1.5">
                      {r.months.map((m) => {
                        const words = `${monthTick(m.month)}: ${m.health ? HEALTH[m.health].label : 'not set'}${m.note ? `. ${m.note}` : ''}`;
                        return (
                          <span
                            key={m.month}
                            title={words}
                            aria-label={words}
                            data-health={m.health ?? 'none'}
                            className={cn('h-2.5 w-2.5 rounded-full', m.health ? HEALTH[m.health].dot : 'border border-border bg-white')}
                          />
                        );
                      })}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState size="sm" title="No active retainers." />
          )}
        </div>
      </div>
    </Card>
  );
}

// ── 4. Team capacity ─────────────────────────────────────────────────────────

function TeamCard({ data }: { data: FounderStats }) {
  const t = data.team;
  const first = t.departments.find((d) => d.departmentId)?.departmentId;
  return (
    <Card
      title="Team capacity"
      links={[
        { label: 'All tasks', href: '/all-work' },
        { label: 'My Department', href: first ? `/my-department?department=${first}` : '/my-department' },
      ]}
    >
      {t.departments.length ? (
        <ul className="divide-y divide-border" data-testid="team-rows">
          {t.departments.map((d) => (
            <li key={d.departmentId ?? 'none'} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 py-2.5">
              <div className="min-w-0">
                <Link
                  href={d.departmentId ? `/all-work?department=${d.departmentId}` : '/all-work'}
                  className="block truncate text-sm font-medium text-body hover:text-primary"
                >
                  {d.name}
                </Link>
                <p className="mt-0.5 text-xs text-secondary">
                  {d.openPerPerson === null ? `${d.openTasks} open` : `${d.openPerPerson} open per person`}
                  {' · '}
                  {d.onTimePercent === null ? 'no tasks done lately' : `${d.onTimePercent}% on time`}
                  {d.overAllocated > 0 && (
                    <span className="font-medium text-danger">
                      {' · '}
                      {d.overAllocated} over-allocated
                    </span>
                  )}
                </p>
              </div>
              <MiniBars points={d.donePerMonth} label={`${d.name}: tasks done per month, ${d.donePerMonth.map((p) => `${monthTick(p.month)} ${p.count}`).join(', ')}`} />
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState size="sm" title="No departments yet." />
      )}
      <p className="mt-2 text-xs text-secondary">Bars: tasks done per month, last 6 (this month so far). On time: the last 3 months.</p>

      <div className="mt-4 rounded-md bg-subtle/60 px-3 py-2.5">
        <p className="eyebrow">Not using Flowzen last week</p>
        <p className="mt-1 text-sm text-body" data-testid="not-using">
          {t.notUsing.line}
        </p>
      </div>
    </Card>
  );
}

function FounderSkeleton() {
  return (
    <div className="page-shell">
      <div className="mx-auto w-full max-w-300 space-y-4" aria-busy="true" aria-label="Loading the Founder page">
        <Skeleton className="h-72 w-full rounded-card" />
        <div className="grid gap-4 lg:grid-cols-2">
          <Skeleton className="h-80 w-full rounded-card" />
          <Skeleton className="h-80 w-full rounded-card" />
        </div>
      </div>
    </div>
  );
}
