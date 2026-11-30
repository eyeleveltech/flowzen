import { prisma } from '../lib/prisma.js';
import { moneyClock, orgToday } from '../utils/moneyDates.js';
import { localDayAndTime, zonedToUtc } from '../utils/zonedTime.js';
import { jobProfit } from '../utils/jobProfit.js';
import { collectedWhere, invoicedWhere } from './briefParts.js';
import { allocationCost, monthCardProfit } from './profitability.js';
import { notUsingLastWeek } from './usageSummary.js';
import { departmentIdsOf, DEPARTMENT_IDS_SELECT } from './departmentMembership.js';

/**
 * The Founder page (founder page plan): how the business is doing over time —
 * the last 12 complete months and this one, on the studio's calendar.
 *
 * One function per section. Every figure is read through the definitions the
 * rest of the app already uses — never a copy:
 *
 *   · money: invoiced and collected as the Money screen and the brief count
 *     them (services/briefParts);
 *   · profit: a retainer month's from services/profitability (unknown when
 *     nothing was costed — never the whole fee), a project's from jobProfit;
 *   · a deal's value: its latest version's, as the pipeline board shows it;
 *   · "not using Flowzen": the brief's own `notUsingLastWeek`.
 *
 * No salary, monthly cost or per-person cost ever leaves here: profit is per
 * client only.
 */

const num = (v: unknown) => Number(v ?? 0);
const round = (n: number) => Math.round(n * 100) / 100;

// ── Months ───────────────────────────────────────────────────────────────────

/** "2026-11" → "2026-12". */
export const nextMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};
export const addMonths = (m: string, n: number) => {
  const [y, mo] = m.split('-').map(Number);
  const t = y * 12 + (mo - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}`;
};

/** The last 12 complete months and this one, oldest first, from the studio's today. */
export function founderMonths(today: string): string[] {
  const thisMonth = today.slice(0, 7);
  return Array.from({ length: 13 }, (_, i) => addMonths(thisMonth, i - 12));
}

/** A run of months as stored calendar days: from the 1st of the first to the 1st after the last. */
const daysOf = (first: string, last: string) => ({ gte: new Date(`${first}-01T00:00:00Z`), lt: new Date(`${nextMonth(last)}-01T00:00:00Z`) });
/** The month a stored day falls in. */
const monthOfDay = (d: Date) => d.toISOString().slice(0, 7);

type Ctx = { orgId: string; tz: string; today: string; months: string[]; now: Date };
const monthOfMoment = (ctx: Ctx, d: Date) => localDayAndTime(d, ctx.tz).date.slice(0, 7);

// ── 1. Business health ───────────────────────────────────────────────────────

export async function healthSection(ctx: Ctx) {
  const { orgId, months } = ctx;
  const yearEarlierFirst = addMonths(months[0], -12);
  const [invoices, payments, retainers, wins] = await Promise.all([
    prisma.invoice.findMany({
      where: invoicedWhere(orgId, daysOf(yearEarlierFirst, months[12])),
      select: { amount: true, raisedAt: true },
    }),
    prisma.payment.findMany({
      where: collectedWhere(orgId, daysOf(months[0], months[12])),
      select: { amount: true, receivedAt: true },
    }),
    prisma.retainer.findMany({
      where: { organizationId: orgId },
      select: { monthlyValue: true, startDate: true, status: true, stoppedAt: true },
    }),
    // A company's FIRST win, ever — a second win for the same client is not a new client.
    prisma.proposal.groupBy({
      by: ['companyId'],
      where: { organizationId: orgId, deletedAt: null, outcome: 'WON', wonAt: { not: null } },
      _min: { wonAt: true },
    }),
  ]);
  const earliestInvoice = await prisma.invoice.findFirst({
    where: { organizationId: orgId, status: { not: 'CANCELLED' } },
    orderBy: { raisedAt: 'asc' },
    select: { raisedAt: true },
  });

  const byMonth = (rows: { amount: unknown; at: Date }[]) => {
    const m = new Map<string, number>();
    for (const r of rows) m.set(monthOfDay(r.at), (m.get(monthOfDay(r.at)) ?? 0) + num(r.amount));
    return m;
  };
  const invoicedBy = byMonth(invoices.map((i) => ({ amount: i.amount, at: i.raisedAt })));
  const collectedBy = byMonth(payments.map((p) => ({ amount: p.amount, at: p.receivedAt })));

  /*
   * The retainer book at the end of each month: the fees of retainers started
   * on or before its last day and not stopped by then. This month is "so far":
   * as of today.
   */
  const bookAt = (m: string) => {
    const isNow = m === ctx.today.slice(0, 7);
    // The month's last day (today, for this month), and the moment it ends.
    const lastDay = isNow ? ctx.today : new Date(new Date(`${nextMonth(m)}-01T00:00:00Z`).getTime() - 86_400_000).toISOString().slice(0, 10);
    const end = isNow ? ctx.now : zonedToUtc(`${nextMonth(m)}-01`, '00:00', ctx.tz);
    return round(
      retainers
        .filter((r) => r.startDate.toISOString().slice(0, 10) <= lastDay)
        .filter((r) => (r.stoppedAt ? r.stoppedAt >= end : r.status !== 'STOPPED'))
        .reduce((s, r) => s + num(r.monthlyValue), 0),
    );
  };

  const wonBy = new Map<string, number>();
  for (const w of wins) {
    if (!w._min.wonAt) continue;
    const m = monthOfMoment(ctx, w._min.wonAt);
    wonBy.set(m, (wonBy.get(m) ?? 0) + 1);
  }
  const stoppedBy = new Map<string, number>();
  for (const r of retainers) {
    if (!r.stoppedAt) continue;
    const m = monthOfMoment(ctx, r.stoppedAt);
    stoppedBy.set(m, (stoppedBy.get(m) ?? 0) + 1);
  }

  const perMonth = months.map((m) => ({
    month: m,
    invoiced: round(invoicedBy.get(m) ?? 0),
    collected: round(collectedBy.get(m) ?? 0),
    retainerBook: bookAt(m),
    clientsWon: wonBy.get(m) ?? 0,
    retainersStopped: stoppedBy.get(m) ?? 0,
  }));
  const last12 = months.slice(0, 12);
  const sum = (ms: string[], by: Map<string, number>) => round(ms.reduce((s, m) => s + (by.get(m) ?? 0), 0));
  const yearEarlier = last12.map((m) => addMonths(m, -12));
  // "The same months a year earlier" only when the data reaches back that far.
  const reachesBack = Boolean(earliestInvoice && monthOfDay(earliestInvoice.raisedAt) <= yearEarlier[0]);
  const bookNow = perMonth[12].retainerBook;
  const book3Ago = perMonth[9].retainerBook;
  return {
    perMonth,
    invoicedLast12: sum(last12, invoicedBy),
    invoicedYearBefore: reachesBack ? sum(yearEarlier, invoicedBy) : null,
    collectedLast12: sum(last12, collectedBy),
    retainerBookNow: bookNow,
    retainerBookChange3m: round(bookNow - book3Ago),
  };
}

// ── 2. Sales pipeline ────────────────────────────────────────────────────────

export const OPEN_STAGES = ['PROSPECT', 'PROPOSAL_SENT', 'IN_NEGOTIATION', 'PROFORMA_ISSUED', 'VERBAL_YES'] as const;

/** The middle of a list of numbers; null for none. */
export const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

/** The top lost reasons: trimmed, compared ignoring case, empty as "No reason given". */
export function topLostReasons(reasons: (string | null)[], n = 5): { reason: string; count: number }[] {
  const counts = new Map<string, { reason: string; count: number }>();
  for (const raw of reasons) {
    const reason = raw?.trim() || 'No reason given';
    const key = reason.toLowerCase();
    const hit = counts.get(key);
    if (hit) hit.count++;
    else counts.set(key, { reason, count: 1 });
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)).slice(0, n);
}

export async function pipelineSection(ctx: Ctx) {
  const { orgId, months } = ctx;
  const last6 = months.slice(7);
  const before6 = months.slice(1, 7);
  const [open, closed, lostLog] = await Promise.all([
    prisma.proposal.findMany({
      where: { organizationId: orgId, deletedAt: null, outcome: null, stage: { in: [...OPEN_STAGES] } },
      select: { stage: true, versions: { orderBy: { n: 'desc' }, take: 1, select: { value: true } } },
    }),
    prisma.proposal.findMany({
      where: { organizationId: orgId, deletedAt: null, outcome: { not: null } },
      select: {
        id: true,
        kind: true,
        outcome: true,
        wonAt: true,
        lostReason: true,
        createdAt: true,
        updatedAt: true,
        lastTouchedAt: true,
        versions: { orderBy: { n: 'desc' }, take: 1, select: { value: true } },
      },
    }),
    prisma.activity.findMany({
      where: { organizationId: orgId, entityType: 'Proposal', verb: 'proposal_lost' },
      orderBy: { at: 'desc' },
      select: { entityId: true, at: true },
    }),
  ]);

  const byStage = OPEN_STAGES.map((stage) => {
    const rows = open.filter((p) => p.stage === stage);
    return {
      stage,
      count: rows.length,
      // A prospect has no price yet: counted, not valued.
      value: stage === 'PROSPECT' ? null : round(rows.reduce((s, p) => s + num(p.versions[0]?.value), 0)),
    };
  });

  // When a deal closed: won on wonAt; lost when "lost" was logged (else its last touch); expired on its last update.
  const lostAt = new Map<string, Date>();
  for (const a of lostLog) if (!lostAt.has(a.entityId)) lostAt.set(a.entityId, a.at);
  const closedMonth = (p: (typeof closed)[number]) => {
    const at = p.outcome === 'WON' ? p.wonAt : p.outcome === 'LOST' ? (lostAt.get(p.id) ?? p.lastTouchedAt ?? p.updatedAt) : p.updatedAt;
    return at ? monthOfMoment(ctx, at) : null;
  };
  const rate = (window: string[]) => {
    const inWindow = closed.filter((p) => window.includes(closedMonth(p) ?? ''));
    const won = inWindow.filter((p) => p.outcome === 'WON').length;
    return { won, closed: inWindow.length, percent: inWindow.length ? Math.round((won / inWindow.length) * 100) : null };
  };
  const wonLast6 = closed.filter((p) => p.outcome === 'WON' && last6.includes(closedMonth(p) ?? ''));
  const avg = (kind: 'RETAINER' | 'PROJECT') => {
    const rows = wonLast6.filter((p) => p.kind === kind);
    return { count: rows.length, average: rows.length ? round(rows.reduce((s, p) => s + num(p.versions[0]?.value), 0) / rows.length) : null };
  };
  const days = wonLast6.filter((p) => p.wonAt).map((p) => Math.max(0, Math.round((p.wonAt!.getTime() - p.createdAt.getTime()) / 86_400_000)));
  const lostLast6 = closed.filter((p) => p.outcome === 'LOST' && last6.includes(closedMonth(p) ?? ''));

  return {
    byStage,
    winRate: { last6: rate(last6), before6: rate(before6) },
    averageWon: { retainer: avg('RETAINER'), project: avg('PROJECT') },
    medianDaysToClose: median(days),
    lostReasons: topLostReasons(lostLast6.map((p) => p.lostReason)),
  };
}

// ── 3. Client value ─────────────────────────────────────────────────────────

/** Top-3 dependence: amber from 50%, red from 70%. */
export const dependenceLevel = (percent: number | null): 'ok' | 'amber' | 'red' =>
  percent == null ? 'ok' : percent >= 70 ? 'red' : percent >= 50 ? 'amber' : 'ok';

export async function clientsSection(ctx: Ctx) {
  const { orgId, months } = ctx;
  const last12 = months.slice(0, 12);
  const window = daysOf(last12[0], last12[11]);
  const recent6 = months.slice(7);
  const [invoices, payments, cards, projects, retainers] = await Promise.all([
    prisma.invoice.findMany({ where: invoicedWhere(orgId, window), select: { companyId: true, amount: true } }),
    prisma.payment.findMany({ where: collectedWhere(orgId, window), select: { amount: true, invoice: { select: { companyId: true } } } }),
    prisma.monthCard.findMany({
      where: { month: { in: last12 }, retainer: { organizationId: orgId } },
      select: {
        revenue: true,
        retainer: { select: { companyId: true } },
        costs: { where: { deletedAt: null }, select: { amount: true } },
        allocations: { select: { percent: true, user: { select: { monthlyCost: true } } } },
      },
    }),
    // Finished projects whose end date falls in the window.
    prisma.project.findMany({
      where: { organizationId: orgId, deletedAt: null, isSample: false, status: 'DELIVERED', endDate: window },
      select: {
        companyId: true,
        quotedValue: true,
        costs: { where: { deletedAt: null }, select: { amount: true } },
        allocations: { select: { percent: true, user: { select: { monthlyCost: true } } } },
      },
    }),
    prisma.retainer.findMany({
      where: { organizationId: orgId, status: 'ACTIVE' },
      select: {
        id: true,
        company: { select: { id: true, name: true } },
        monthCards: { where: { month: { in: recent6 } }, select: { month: true, health: true, healthNote: true } },
      },
    }),
  ]);

  const invoicedBy = new Map<string, number>();
  for (const i of invoices) invoicedBy.set(i.companyId, (invoicedBy.get(i.companyId) ?? 0) + num(i.amount));
  const collectedBy = new Map<string, number>();
  for (const p of payments) collectedBy.set(p.invoice.companyId, (collectedBy.get(p.invoice.companyId) ?? 0) + num(p.amount));

  // Profit per client: what is known, and whether any part is not.
  const profit = new Map<string, { known: number; unknownParts: number; knownParts: number }>();
  const part = (companyId: string) => {
    let p = profit.get(companyId);
    if (!p) profit.set(companyId, (p = { known: 0, unknownParts: 0, knownParts: 0 }));
    return p;
  };
  for (const c of cards) {
    const mp = monthCardProfit(c);
    if (mp.revenue <= 0) continue;
    const p = part(c.retainer.companyId);
    if (mp.costed) {
      p.known += mp.profit;
      p.knownParts++;
    } else p.unknownParts++;
  }
  for (const pr of projects) {
    const jp = jobProfit({
      quotedValue: num(pr.quotedValue),
      directCost: pr.costs.reduce((s, c) => s + num(c.amount), 0),
      peopleCost: allocationCost(pr.allocations),
      costEntries: pr.costs.length + pr.allocations.length,
    });
    const p = part(pr.companyId);
    if (jp.costBasis === 'recorded') {
      p.known += jp.profit;
      p.knownParts++;
    } else p.unknownParts++;
  }

  const companyIds = [...invoicedBy.keys()];
  const names = new Map(
    (await prisma.company.findMany({ where: { organizationId: orgId, id: { in: companyIds } }, select: { id: true, name: true } })).map((c) => [c.id, c.name]),
  );
  const ranked = companyIds
    .map((id) => {
      const p = profit.get(id);
      return {
        companyId: id,
        name: names.get(id) ?? 'Client',
        invoiced: round(invoicedBy.get(id) ?? 0),
        collected: round(collectedBy.get(id) ?? 0),
        profit: {
          // Never the fee as profit: an uncosted month or project leaves it "part known".
          known: p && p.knownParts > 0 ? round(p.known) : null,
          state: !p || (p.knownParts === 0 && p.unknownParts === 0) ? ('none' as const) : p.unknownParts > 0 ? ('part' as const) : ('known' as const),
        },
      };
    })
    .sort((a, b) => b.invoiced - a.invoiced);
  const total = ranked.reduce((s, c) => s + c.invoiced, 0);
  const top3 = ranked.slice(0, 3).reduce((s, c) => s + c.invoiced, 0);
  const top3Percent = total > 0 ? Math.round((top3 / total) * 100) : null;

  const healthGrid = retainers
    .map((r) => {
      const dots = recent6.map((m) => r.monthCards.find((c) => c.month === m)?.health ?? null);
      return {
        retainerId: r.id,
        companyName: r.company.name,
        months: recent6.map((m, i) => ({ month: m, health: dots[i], note: r.monthCards.find((c) => c.month === m)?.healthNote ?? null })),
        red: dots.filter((d) => d === 'RED').length,
        amber: dots.filter((d) => d === 'AMBER').length,
      };
    })
    // The most red first, then amber, then by name.
    .sort((a, b) => b.red - a.red || b.amber - a.amber || a.companyName.localeCompare(b.companyName));

  return {
    top: ranked.slice(0, 10),
    totalInvoiced: round(total),
    dependence: { top3Percent, level: dependenceLevel(top3Percent) },
    healthMonths: recent6,
    healthGrid,
  };
}

// ── 4. Team capacity ────────────────────────────────────────────────────────

export async function teamSection(ctx: Ctx) {
  const { orgId, months } = ctx;
  const last6 = months.slice(7);
  const last3 = months.slice(10);
  const since = new Date(`${last6[0]}-01T00:00:00Z`);
  const [departments, done, open, people, over, notUsing] = await Promise.all([
    prisma.department.findMany({
      where: { organizationId: orgId, archivedAt: null },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true },
    }),
    // By the TASK's department (Departments Plan 5): a person in two departments counts under each task's own.
    prisma.task.findMany({
      where: { organizationId: orgId, deletedAt: null, status: 'DONE', completedAt: { gte: new Date(since.getTime() - 86_400_000) } },
      select: { departmentId: true, completedAt: true, dueDate: true },
    }),
    prisma.task.groupBy({
      by: ['departmentId'],
      where: { organizationId: orgId, deletedAt: null, status: { in: ['TODO', 'IN_PROGRESS', 'ON_HOLD'] } },
      _count: { _all: true },
    }),
    prisma.user.findMany({ where: { organizationId: orgId, active: true }, select: { id: true, ...DEPARTMENT_IDS_SELECT } }),
    prisma.alert.findMany({
      where: { organizationId: orgId, rule: 'MEMBER_OVERALLOCATED', resolvedAt: null, entityType: 'User' },
      select: { entityId: true },
    }),
    notUsingLastWeek(orgId, ctx.now),
  ]);
  const overIds = new Set(over.map((a) => a.entityId));

  const rows = [...departments.map((d) => ({ id: d.id as string | null, name: d.name })), { id: null, name: 'No department' }].map((d) => {
    const mine = done.filter((t) => (t.departmentId ?? null) === d.id && t.completedAt);
    const monthOf = (t: (typeof mine)[number]) => monthOfMoment(ctx, t.completedAt!);
    const recent = mine.filter((t) => last3.includes(monthOf(t)));
    const onTime = recent.filter((t) => localDayAndTime(t.completedAt!, ctx.tz).date <= t.dueDate.toISOString().slice(0, 10)).length;
    const openCount = open.find((o) => (o.departmentId ?? null) === d.id)?._count._all ?? 0;
    const inDept = d.id ? people.filter((p) => departmentIdsOf(p).includes(d.id!)) : people.filter((p) => departmentIdsOf(p).length === 0);
    return {
      departmentId: d.id,
      name: d.name,
      donePerMonth: last6.map((m) => ({ month: m, count: mine.filter((t) => monthOf(t) === m).length })),
      onTimePercent: recent.length ? Math.round((onTime / recent.length) * 100) : null,
      openTasks: openCount,
      people: inDept.length,
      openPerPerson: inDept.length ? Math.round((openCount / inDept.length) * 10) / 10 : null,
      overAllocated: inDept.filter((p) => overIds.has(p.id)).length,
    };
  });

  return {
    months: last6,
    // "No department" only when it has something to say.
    departments: rows.filter((r) => r.departmentId || r.openTasks > 0 || r.donePerMonth.some((m) => m.count > 0)),
    notUsing: { from: notUsing.from, to: notUsing.to, people: notUsing.people.map((p) => ({ id: p.id, name: p.name, lastActive: p.lastActive })), line: notUsing.line },
  };
}

// ── Everything ───────────────────────────────────────────────────────────────

export async function founderStats(orgId: string, now = new Date()) {
  const { timezone } = await moneyClock(orgId);
  const today = orgToday(timezone, now);
  const ctx: Ctx = { orgId, tz: timezone, today, months: founderMonths(today), now };
  const [health, pipeline, clients, team] = await Promise.all([healthSection(ctx), pipelineSection(ctx), clientsSection(ctx), teamSection(ctx)]);
  return { months: ctx.months, thisMonth: ctx.months[12], health, pipeline, clients, team, computedAt: now.toISOString() };
}

export type FounderStats = Awaited<ReturnType<typeof founderStats>>;
