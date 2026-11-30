import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { ROLE_PRESET_PERMISSIONS } from '@flowzen/shared';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { forgetFounderCache } from './founder.js';
import { dependenceLevel, founderMonths, founderStats, median, topLostReasons } from '../services/founderStats.js';

/**
 * The Founder page (founder page plan), against a hand-counted year.
 *
 * "Now" is 30 November 2026, 19:00 UTC — already 00:30 on Tuesday 1 December
 * in Chennai. So the studio's "this month" is December 2026 and the window is
 * December 2025 to December 2026. A server that cut months in UTC would still
 * be in November. Several rows sit a few minutes either side of an IST month
 * end that is a different month in UTC.
 *
 * Every table also holds a row from another organisation (org-2); the mocks
 * answer only rows whose organisation matches what was asked for exactly, so
 * a query that forgets to ask leaks nothing in and loses org-1's own rows.
 */

vi.mock('../services/usageSummary.js', async (orig) => ({
  ...(await orig<object>()),
  notUsingLastWeek: vi.fn(async () => ({
    from: '2026-11-23',
    to: '2026-11-29',
    people: [{ id: 'u-4', name: 'Sneha', lastActiveAt: null, lastActive: null }],
    line: 'Sneha (never)',
  })),
}));

const NOW = new Date('2026-11-30T19:00:00Z'); // Tue 1 Dec, 00:30 IST
const ist = (local: string) => new Date(new Date(`${local}:00Z`).getTime() - 330 * 60_000);
const day = (d: string) => new Date(`${d}T00:00:00Z`);

type Range = { gte?: Date; lt?: Date; lte?: Date };
const within = (d: Date | null | undefined, r?: Range) =>
  Boolean(d) && (!r?.gte || d! >= r.gte) && (!r?.lt || d! < r.lt) && (!r?.lte || d! <= r.lte);

/* ─── The year ────────────────────────────────────────────────────────── */

const COMPANIES = [
  { id: 'c-a', name: 'Acme', org: 'org-1' },
  { id: 'c-b', name: 'Beta', org: 'org-1' },
  { id: 'c-c', name: 'Gamma', org: 'org-1' },
  { id: 'c-x', name: 'Elsewhere', org: 'org-2' },
];

const INVOICES = [
  { id: 'i1', org: 'org-1', companyId: 'c-a', amount: 100000, raisedAt: day('2026-11-30'), status: 'RAISED' },
  { id: 'i2', org: 'org-1', companyId: 'c-b', amount: 50000, raisedAt: day('2026-12-01'), status: 'RAISED' }, // this month
  { id: 'i3', org: 'org-1', companyId: 'c-a', amount: 80000, raisedAt: day('2025-12-01'), status: 'PAID' }, // the window's first day
  { id: 'i4', org: 'org-1', companyId: 'c-a', amount: 30000, raisedAt: day('2025-11-30'), status: 'PAID' }, // a year earlier
  { id: 'i5', org: 'org-1', companyId: 'c-a', amount: 999999, raisedAt: day('2026-06-10'), status: 'CANCELLED' }, // never billed
  { id: 'i6', org: 'org-1', companyId: 'c-c', amount: 40000, raisedAt: day('2026-03-15'), status: 'PAID' },
  { id: 'i7', org: 'org-1', companyId: 'c-a', amount: 10000, raisedAt: day('2024-11-20'), status: 'PAID' }, // so the data reaches back
  { id: 'ix', org: 'org-2', companyId: 'c-x', amount: 777777, raisedAt: day('2026-11-10'), status: 'RAISED' },
];
const invoiceOf = (id: string) => INVOICES.find((i) => i.id === id)!;

const PAYMENTS = [
  { amount: 60000, receivedAt: day('2026-11-15'), invoiceId: 'i1' },
  { amount: 20000, receivedAt: day('2026-12-01'), invoiceId: 'i2' },
  { amount: 80000, receivedAt: day('2025-12-05'), invoiceId: 'i3' },
  { amount: 30000, receivedAt: day('2025-11-30'), invoiceId: 'i4' }, // before the window
  { amount: 5000, receivedAt: day('2026-11-01'), invoiceId: 'ix' },
];

const RETAINERS = [
  {
    id: 'r1', org: 'org-1', companyId: 'c-a', monthlyValue: 50000, startDate: day('2025-06-01'), status: 'ACTIVE', stoppedAt: null as Date | null,
    monthCards: [
      { month: '2026-10', health: 'GREEN', healthNote: null },
      { month: '2026-11', health: 'RED', healthNote: 'Late posts' },
    ],
  },
  { id: 'r2', org: 'org-1', companyId: 'c-b', monthlyValue: 30000, startDate: day('2026-10-15'), status: 'ACTIVE', stoppedAt: null, monthCards: [{ month: '2026-11', health: 'AMBER', healthNote: null }] },
  // Stopped at 00:30 on 1 September in Chennai — still 31 August in UTC.
  { id: 'r3', org: 'org-1', companyId: 'c-c', monthlyValue: 20000, startDate: day('2025-01-01'), status: 'STOPPED', stoppedAt: ist('2026-09-01T00:30'), monthCards: [] },
  { id: 'rx', org: 'org-2', companyId: 'c-x', monthlyValue: 99999, startDate: day('2025-01-01'), status: 'ACTIVE', stoppedAt: null, monthCards: [] },
];

const FIRST_WINS = [
  { org: 'org-1', companyId: 'c-a', _min: { wonAt: ist('2026-12-01T00:15') } }, // December in Chennai, November in UTC
  { org: 'org-1', companyId: 'c-b', _min: { wonAt: new Date('2026-10-10T06:00:00Z') } },
  { org: 'org-2', companyId: 'c-x', _min: { wonAt: new Date('2026-11-10T06:00:00Z') } },
];

const v = (value: number) => [{ value }];
const PROPOSALS = [
  // Open
  { id: 'o1', org: 'org-1', stage: 'PROSPECT', outcome: null, deletedAt: null, versions: [] as { value: number }[] },
  { id: 'o2', org: 'org-1', stage: 'PROPOSAL_SENT', outcome: null, deletedAt: null, versions: v(100000) },
  { id: 'o3', org: 'org-1', stage: 'PROPOSAL_SENT', outcome: null, deletedAt: null, versions: v(50000) },
  { id: 'o4', org: 'org-1', stage: 'VERBAL_YES', outcome: null, deletedAt: null, versions: v(200000) },
  { id: 'o5', org: 'org-1', stage: 'PROPOSAL_SENT', outcome: null, deletedAt: day('2026-11-01'), versions: v(999) }, // deleted
  { id: 'ox', org: 'org-2', stage: 'PROPOSAL_SENT', outcome: null, deletedAt: null, versions: v(888) },
  // Closed in the last 6 months (July–December)
  { id: 'w1', org: 'org-1', kind: 'RETAINER', outcome: 'WON', wonAt: ist('2026-12-01T00:15'), createdAt: ist('2026-11-21T00:15'), versions: v(60000) }, // 10 days
  { id: 'w2', org: 'org-1', kind: 'PROJECT', outcome: 'WON', wonAt: new Date('2026-10-10T06:00:00Z'), createdAt: new Date('2026-09-10T06:00:00Z'), versions: v(240000) }, // 30 days
  { id: 'w3', org: 'org-1', kind: 'RETAINER', outcome: 'WON', wonAt: new Date('2026-08-05T06:00:00Z'), createdAt: new Date('2026-08-01T06:00:00Z'), versions: v(40000) }, // 4 days
  // Logged lost in September, though last touched in March: the log wins.
  { id: 'l1', org: 'org-1', kind: 'PROJECT', outcome: 'LOST', lostReason: ' Price too high ', lastTouchedAt: day('2026-03-01'), updatedAt: day('2026-11-01') },
  { id: 'l2', org: 'org-1', kind: 'PROJECT', outcome: 'LOST', lostReason: 'price too high', lastTouchedAt: day('2026-07-20'), updatedAt: day('2026-11-01') },
  { id: 'l3', org: 'org-1', kind: 'PROJECT', outcome: 'LOST', lostReason: null, lastTouchedAt: null, updatedAt: day('2026-11-02') },
  // Closed in the 6 months before (January–June)
  { id: 'l4', org: 'org-1', kind: 'PROJECT', outcome: 'LOST', lostReason: 'Went quiet', lastTouchedAt: day('2026-11-01'), updatedAt: day('2026-11-01') },
  { id: 'w4', org: 'org-1', kind: 'PROJECT', outcome: 'WON', wonAt: day('2026-02-01'), createdAt: day('2026-01-01'), versions: v(10000) },
  { id: 'e1', org: 'org-1', kind: 'PROJECT', outcome: 'EXPIRED', lastTouchedAt: null, updatedAt: day('2026-05-05') },
  { id: 'wx', org: 'org-2', kind: 'RETAINER', outcome: 'WON', wonAt: day('2026-11-05'), createdAt: day('2026-11-01'), versions: v(1) },
].map((p) => ({ kind: 'PROJECT', wonAt: null, lostReason: null, createdAt: day('2026-01-01'), updatedAt: day('2026-01-01'), lastTouchedAt: null, deletedAt: null, stage: 'WON', versions: [], ...p }));

const LOST_LOG = [
  { org: 'org-1', entityId: 'l1', at: day('2026-09-01') },
  { org: 'org-1', entityId: 'l4', at: day('2026-04-10') },
  { org: 'org-2', entityId: 'l2', at: day('2026-01-01') }, // another organisation's log never moves ours
];

const MONTH_CARDS = [
  // October: fee 50,000 − costs 5,000 − half of a 40,000 person = 25,000.
  { org: 'org-1', month: '2026-10', revenue: 50000, retainer: { companyId: 'c-a' }, costs: [{ amount: 5000 }], allocations: [{ percent: 50, user: { monthlyCost: 40000 } }] },
  // November: nothing costed — profit unknown, not 50,000.
  { org: 'org-1', month: '2026-11', revenue: 50000, retainer: { companyId: 'c-a' }, costs: [], allocations: [] },
  { org: 'org-1', month: '2026-12', revenue: 50000, retainer: { companyId: 'c-a' }, costs: [{ amount: 1 }], allocations: [] }, // this month: outside
  { org: 'org-2', month: '2026-10', revenue: 9, retainer: { companyId: 'c-a' }, costs: [{ amount: 1 }], allocations: [] },
];

const PROJECTS = [
  { org: 'org-1', companyId: 'c-c', isSample: false, status: 'DELIVERED', deletedAt: null, endDate: day('2026-05-20'), quotedValue: 40000, costs: [{ amount: 10000 }], allocations: [] },
  { org: 'org-1', companyId: 'c-c', isSample: true, status: 'DELIVERED', deletedAt: null, endDate: day('2026-05-20'), quotedValue: 99999, costs: [{ amount: 1 }], allocations: [] },
  { org: 'org-2', companyId: 'c-c', isSample: false, status: 'DELIVERED', deletedAt: null, endDate: day('2026-05-20'), quotedValue: 99999, costs: [{ amount: 1 }], allocations: [] },
];

const DEPARTMENTS = [
  { id: 'd1', name: 'Design', org: 'org-1' },
  { id: 'd2', name: 'Video', org: 'org-1' },
  { id: 'dx', name: 'Elsewhere', org: 'org-2' },
];
const DONE = [
  // 00:10 on 1 December in Chennai, due that day: December, and on time.
  { org: 'org-1', departmentId: 'd1', completedAt: ist('2026-12-01T00:10'), dueDate: day('2026-12-01') },
  { org: 'org-1', departmentId: 'd1', completedAt: new Date('2026-11-10T06:00:00Z'), dueDate: day('2026-11-05') }, // late
  { org: 'org-1', departmentId: 'd1', completedAt: new Date('2026-10-02T06:00:00Z'), dueDate: day('2026-10-05') },
  { org: 'org-1', departmentId: 'd2', completedAt: new Date('2026-08-15T06:00:00Z'), dueDate: day('2026-08-20') },
  { org: 'org-1', departmentId: null, completedAt: new Date('2026-11-20T06:00:00Z'), dueDate: day('2026-11-25') },
  { org: 'org-2', departmentId: 'd1', completedAt: new Date('2026-11-20T06:00:00Z'), dueDate: day('2026-11-25') },
];
const OPEN_BY_DEPT = [
  { org: 'org-1', departmentId: 'd1', _count: { _all: 6 } },
  { org: 'org-1', departmentId: null, _count: { _all: 2 } },
  { org: 'org-2', departmentId: 'd2', _count: { _all: 50 } },
];
const PEOPLE = [
  { id: 'u-1', org: 'org-1', departmentId: 'd1', extraDepartments: [] },
  { id: 'u-2', org: 'org-1', departmentId: 'd1', extraDepartments: [{ departmentId: 'd2' }] },
  { id: 'u-3', org: 'org-1', departmentId: 'd2', extraDepartments: [] },
  { id: 'u-4', org: 'org-1', departmentId: null, extraDepartments: [] },
  { id: 'u-x', org: 'org-2', departmentId: 'd1', extraDepartments: [] },
];
const OVER = [
  { org: 'org-1', entityId: 'u-2' },
  { org: 'org-2', entityId: 'u-1' },
];

/* ─── The mocks: org-1's rows only when org-1 is asked for ────────────── */

const strip = <T extends { org?: string }>(rows: T[]) => rows.map(({ org: _o, ...r }) => r);

function seedYear() {
  const p = prisma as any;
  p.organization.findUnique.mockResolvedValue({ timezone: 'Asia/Kolkata', financialYearStart: 4 });
  p.invoice.findMany.mockImplementation(async ({ where }: any) =>
    strip(INVOICES.filter((i) => i.org === where.organizationId && i.status !== 'CANCELLED' && within(i.raisedAt, where.raisedAt))),
  );
  p.invoice.findFirst.mockImplementation(async ({ where }: any) => {
    const rows = INVOICES.filter((i) => i.org === where.organizationId && i.status !== 'CANCELLED').sort((a, b) => +a.raisedAt - +b.raisedAt);
    return rows[0] ? { raisedAt: rows[0].raisedAt } : null;
  });
  p.payment.findMany.mockImplementation(async ({ where }: any) =>
    PAYMENTS.filter((x) => invoiceOf(x.invoiceId).org === where.invoice.organizationId && within(x.receivedAt, where.receivedAt)).map((x) => ({
      amount: x.amount,
      receivedAt: x.receivedAt,
      invoice: { companyId: invoiceOf(x.invoiceId).companyId },
    })),
  );
  p.retainer.findMany.mockImplementation(async ({ where }: any) =>
    RETAINERS.filter((r) => r.org === where.organizationId && (!where.status || r.status === where.status)).map((r) => ({
      ...r,
      company: { id: r.companyId, name: COMPANIES.find((c) => c.id === r.companyId)!.name },
    })),
  );
  p.proposal.groupBy.mockImplementation(async ({ where }: any) => strip(FIRST_WINS.filter((w) => w.org === where.organizationId)));
  p.proposal.findMany.mockImplementation(async ({ where }: any) =>
    strip(
      PROPOSALS.filter((x) => x.org === where.organizationId && x.deletedAt === null).filter((x) =>
        where.outcome === null ? x.outcome === null && where.stage.in.includes(x.stage) : x.outcome !== null,
      ),
    ),
  );
  p.activity.findMany.mockImplementation(async ({ where }: any) =>
    strip(LOST_LOG.filter((a) => a.org === where.organizationId && where.verb === 'proposal_lost')).sort((a, b) => +b.at - +a.at),
  );
  p.monthCard.findMany.mockImplementation(async ({ where }: any) =>
    strip(MONTH_CARDS.filter((c) => c.org === where.retainer.organizationId && where.month.in.includes(c.month))),
  );
  p.project.findMany.mockImplementation(async ({ where }: any) =>
    strip(PROJECTS.filter((x) => x.org === where.organizationId && x.isSample === where.isSample && x.status === where.status && within(x.endDate, where.endDate))),
  );
  p.company.findMany.mockImplementation(async ({ where }: any) =>
    COMPANIES.filter((c) => c.org === where.organizationId && where.id.in.includes(c.id)).map(({ id, name }) => ({ id, name })),
  );
  p.department.findMany.mockImplementation(async ({ where }: any) => strip(DEPARTMENTS.filter((d) => d.org === where.organizationId)));
  p.task.findMany.mockImplementation(async ({ where }: any) =>
    strip(DONE.filter((t) => t.org === where.organizationId && t.completedAt >= where.completedAt.gte)),
  );
  p.task.groupBy.mockImplementation(async ({ where }: any) => strip(OPEN_BY_DEPT.filter((o) => o.org === where.organizationId)));
  p.user.findMany.mockImplementation(async ({ where }: any) => strip(PEOPLE.filter((u) => u.org === where.organizationId)));
  p.alert.findMany.mockImplementation(async ({ where }: any) =>
    strip(OVER.filter((a) => a.org === where.organizationId && where.rule === 'MEMBER_OVERALLOCATED')),
  );
}

beforeEach(() => {
  forgetFounderCache();
  seedYear();
});

/* ─── The numbers ─────────────────────────────────────────────────────── */

describe('founderStats — the window', () => {
  it('is the last 12 complete months and this one, in the studio’s timezone', async () => {
    expect(founderMonths('2026-12-01')).toEqual([
      '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06',
      '2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12',
    ]);
    const s = await founderStats('org-1', NOW);
    // 19:00 UTC on 30 November is already December in Chennai.
    expect(s.thisMonth).toBe('2026-12');
    expect(s.months[0]).toBe('2025-12');
    expect(s.months).toHaveLength(13);
  });
});

describe('founderStats — business health', () => {
  it('counts invoiced and collected per month as Money does, and a year earlier only when the data reaches back', async () => {
    const { health } = await founderStats('org-1', NOW);
    const at = (m: string) => health.perMonth.find((r) => r.month === m)!;
    expect(health.invoicedLast12).toBe(220000); // 80,000 + 40,000 + 100,000 — not the cancelled one, not this month's
    expect(health.invoicedYearBefore).toBe(30000);
    expect(health.collectedLast12).toBe(140000);
    expect(at('2025-12')).toMatchObject({ invoiced: 80000, collected: 80000 });
    expect(at('2026-11')).toMatchObject({ invoiced: 100000, collected: 60000 });
    expect(at('2026-12')).toMatchObject({ invoiced: 50000, collected: 20000 }); // so far
    expect(at('2026-06').invoiced).toBe(0); // the cancelled invoice was never billed
  });

  it('says "—" for a year earlier when the data does not reach back that far', async () => {
    const without = INVOICES.filter((i) => i.id !== 'i7');
    (prisma.invoice.findFirst as any).mockImplementation(async () => ({ raisedAt: without.filter((i) => i.org === 'org-1' && i.status !== 'CANCELLED').sort((a, b) => +a.raisedAt - +b.raisedAt)[0].raisedAt }));
    const { health } = await founderStats('org-1', NOW);
    expect(health.invoicedYearBefore).toBeNull();
  });

  it('draws the retainer book at each month end, and counts first wins and stops by the studio’s month', async () => {
    const { health } = await founderStats('org-1', NOW);
    const at = (m: string) => health.perMonth.find((r) => r.month === m)!;
    expect(at('2026-07').retainerBook).toBe(70000); // Acme + Gamma
    expect(at('2026-08').retainerBook).toBe(70000); // Gamma stopped 00:30 on 1 Sep in Chennai: still running at August's end
    expect(at('2026-09').retainerBook).toBe(50000);
    expect(at('2026-10').retainerBook).toBe(80000); // Beta from 15 October
    expect(health.retainerBookNow).toBe(80000);
    expect(health.retainerBookChange3m).toBe(30000); // against September
    expect(at('2026-09').retainersStopped).toBe(1);
    expect(at('2026-08').retainersStopped).toBe(0);
    expect(at('2026-12').clientsWon).toBe(1); // Acme's first win: December in Chennai
    expect(at('2026-11').clientsWon).toBe(0);
    expect(at('2026-10').clientsWon).toBe(1);
  });
});

describe('founderStats — sales pipeline', () => {
  it('counts the open pipeline by stage, prospects without a value, deleted deals left out', async () => {
    const { pipeline } = await founderStats('org-1', NOW);
    const stage = (s: string) => pipeline.byStage.find((r) => r.stage === s)!;
    expect(stage('PROSPECT')).toEqual({ stage: 'PROSPECT', count: 1, value: null });
    expect(stage('PROPOSAL_SENT')).toEqual({ stage: 'PROPOSAL_SENT', count: 2, value: 150000 });
    expect(stage('VERBAL_YES')).toEqual({ stage: 'VERBAL_YES', count: 1, value: 200000 });
    expect(stage('IN_NEGOTIATION').count).toBe(0);
  });

  it('works out the win rate by close month, against the 6 months before', async () => {
    const { pipeline } = await founderStats('org-1', NOW);
    expect(pipeline.winRate.last6).toEqual({ won: 3, closed: 6, percent: 50 });
    expect(pipeline.winRate.before6).toEqual({ won: 1, closed: 3, percent: 33 });
  });

  it('averages won deals by kind, takes the median days to close, and groups lost reasons', async () => {
    const { pipeline } = await founderStats('org-1', NOW);
    expect(pipeline.averageWon.retainer).toEqual({ count: 2, average: 50000 });
    expect(pipeline.averageWon.project).toEqual({ count: 1, average: 240000 });
    expect(pipeline.medianDaysToClose).toBe(10);
    expect(pipeline.lostReasons).toEqual([
      { reason: 'Price too high', count: 2 },
      { reason: 'No reason given', count: 1 },
    ]);
  });

  it('keeps the small rules straight', () => {
    expect(median([])).toBeNull();
    expect(median([4, 30, 10, 2])).toBe(7);
    expect(topLostReasons(['  ', 'A', 'a ', 'B'], 2)).toEqual([
      { reason: 'A', count: 2 },
      { reason: 'B', count: 1 },
    ]);
    expect(dependenceLevel(49)).toBe('ok');
    expect(dependenceLevel(50)).toBe('amber');
    expect(dependenceLevel(54)).toBe('amber');
    expect(dependenceLevel(70)).toBe('red');
    expect(dependenceLevel(null)).toBe('ok');
  });
});

describe('founderStats — client value', () => {
  it('ranks clients by invoicing with collected, and never takes a fee as profit', async () => {
    const { clients } = await founderStats('org-1', NOW);
    expect(clients.top.map((c) => c.name)).toEqual(['Acme', 'Gamma']);
    const acme = clients.top[0];
    const gamma = clients.top[1];
    expect(acme).toMatchObject({ invoiced: 180000, collected: 140000 });
    // October known (25,000); November has no costs at all — part known, not 75,000.
    expect(acme.profit).toEqual({ known: 25000, state: 'part' });
    // The delivered project: 40,000 − 10,000. The sample project is left out.
    expect(gamma).toMatchObject({ invoiced: 40000, collected: 0 });
    expect(gamma.profit).toEqual({ known: 30000, state: 'known' });
    expect(clients.totalInvoiced).toBe(220000);
    expect(clients.dependence).toEqual({ top3Percent: 100, level: 'red' });
  });

  it('shows no profit at all when nothing was costed', async () => {
    (prisma.monthCard.findMany as any).mockResolvedValue([{ month: '2026-11', revenue: 50000, retainer: { companyId: 'c-a' }, costs: [], allocations: [] }]);
    const { clients } = await founderStats('org-1', NOW);
    expect(clients.top[0].profit).toEqual({ known: null, state: 'part' });
  });

  it('lists every active retainer with the last 6 months of health, the most red first', async () => {
    const { clients } = await founderStats('org-1', NOW);
    expect(clients.healthMonths).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(clients.healthGrid.map((r) => r.companyName)).toEqual(['Acme', 'Beta']);
    expect(clients.healthGrid[0].months.map((m) => m.health)).toEqual([null, null, null, 'GREEN', 'RED', null]);
    expect(clients.healthGrid[0].months[4].note).toBe('Late posts');
  });

  it('never sends a salary or a monthly cost', async () => {
    const s = await founderStats('org-1', NOW);
    expect(JSON.stringify(s)).not.toMatch(/monthlyCost|salary/);
  });
});

describe('founderStats — team capacity', () => {
  it('counts done tasks by the task’s department per studio month, on time over 3 months, and load now', async () => {
    const { team } = await founderStats('org-1', NOW);
    const design = team.departments.find((d) => d.name === 'Design')!;
    const video = team.departments.find((d) => d.name === 'Video')!;
    const none = team.departments.find((d) => d.departmentId === null)!;
    expect(design.donePerMonth.map((m) => m.count)).toEqual([0, 0, 0, 1, 1, 1]); // the 00:10 IST one is December
    expect(design.onTimePercent).toBe(67);
    expect(design).toMatchObject({ openTasks: 6, people: 2, openPerPerson: 3, overAllocated: 1 });
    // Somebody whose second department is Video counts there too.
    expect(video).toMatchObject({ openTasks: 0, people: 2, openPerPerson: 0, overAllocated: 1, onTimePercent: null });
    expect(video.donePerMonth.map((m) => m.count)).toEqual([0, 1, 0, 0, 0, 0]);
    expect(none).toMatchObject({ name: 'No department', openTasks: 2, people: 1, openPerPerson: 2 });
    expect(team.notUsing.line).toBe('Sneha (never)');
  });
});

describe('founderStats — organisations', () => {
  it('reads nothing of another organisation', async () => {
    const s = await founderStats('org-1', NOW);
    const text = JSON.stringify(s);
    expect(text).not.toMatch(/Elsewhere|777777|99999|888/);
    expect(s.health.collectedLast12).toBe(140000);
    expect(s.team.departments.find((d) => d.name === 'Video')!.openTasks).toBe(0);
  });
});

/* ─── Who may open it ─────────────────────────────────────────────────── */

const as = (preset: RolePreset, extra: string[] = []) => {
  (prisma.user.findUnique as any).mockResolvedValue({
    id: 'u-me', organizationId: 'org-1', name: 'Reader', email: 'r@x', preset, permissions: extra, active: true, sessionsValidFrom: null,
  });
  return ['Authorization', `Bearer ${signJwt({ userId: 'u-me', organizationId: 'org-1', email: 'r@x', preset, permissions: extra })}`] as const;
};

describe('GET /api/founder', () => {
  it('opens for Management with the switch ticked', async () => {
    const res = await request(app).get('/api/founder').set(...as(RolePreset.MANAGEMENT, ['founder.view']));
    expect(res.status).toBe(200);
    expect(res.body.thisMonth).toBeTruthy();
    expect(res.body.health.perMonth).toHaveLength(13);
  });

  it('is closed to Management without the switch — the Management bypass does not open it', async () => {
    const res = await request(app).get('/api/founder').set(...as(RolePreset.MANAGEMENT, [...ROLE_PRESET_PERMISSIONS.MANAGEMENT]));
    expect(res.status).toBe(403);
  });

  it('is closed to anyone outside Management, even with the switch or Setup', async () => {
    const res = await request(app).get('/api/founder').set(...as(RolePreset.HEAD, ['founder.view', 'setup.admin']));
    expect(res.status).toBe(403);
  });

  it('serves from cache, and refreshes at most once a minute', async () => {
    const h = as(RolePreset.MANAGEMENT, ['founder.view']);
    await request(app).get('/api/founder').set(...h);
    const calls = () => (prisma.invoice.findMany as any).mock.calls.length;
    const first = calls();
    await request(app).get('/api/founder').set(...h);
    expect(calls()).toBe(first); // cached
    const r1 = await request(app).get('/api/founder?refresh=1').set(...h);
    expect(r1.body.refreshed).toBe(true);
    const second = calls();
    expect(second).toBeGreaterThan(first);
    const r2 = await request(app).get('/api/founder?refresh=1').set(...h);
    expect(r2.body.refreshed).toBe(false); // within the minute
    expect(calls()).toBe(second);
  });
});

describe('PATCH /api/users/:id — the Founder page switch', () => {
  const person = (preset: RolePreset, permissions: string[] = []) => {
    (prisma.user.findFirst as any).mockResolvedValue({
      id: 'u-other', organizationId: 'org-1', name: 'Other', email: 'o@x', preset, permissions, active: true, departmentId: null, department: null, extraDepartments: [],
    });
    (prisma.user.update as any).mockImplementation(async ({ data }: any) => ({ id: 'u-other', name: 'Other', email: 'o@x', preset, permissions, ...data, department: null }));
    (prisma.userDepartment.findMany as any).mockResolvedValue([]);
  };
  const sent = () => (prisma.user.update as any).mock.calls[0]?.[0]?.data;

  it('lets Management tick it for a Management person', async () => {
    person(RolePreset.MANAGEMENT);
    const res = await request(app).patch('/api/users/u-other').set(...as(RolePreset.MANAGEMENT)).send({ permissions: ['founder.view'] });
    expect(res.status).toBe(200);
    expect(sent().permissions).toEqual(['founder.view']);
  });

  it('refuses it for anyone outside Management', async () => {
    person(RolePreset.HEAD);
    const res = await request(app).patch('/api/users/u-other').set(...as(RolePreset.MANAGEMENT)).send({ permissions: ['founder.view'] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Management only/);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('lets only Management give it, not someone with Setup', async () => {
    person(RolePreset.MANAGEMENT);
    const res = await request(app).patch('/api/users/u-other').set(...as(RolePreset.HEAD, ['setup.admin'])).send({ permissions: ['founder.view'] });
    expect(res.status).toBe(403);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('takes it away when the person moves off Management', async () => {
    person(RolePreset.MANAGEMENT, ['founder.view', 'asset.manage']);
    const res = await request(app).patch('/api/users/u-other').set(...as(RolePreset.MANAGEMENT)).send({ preset: 'HEAD' });
    expect(res.status).toBe(200);
    expect(sent().permissions).toEqual(['asset.manage']);
  });
});
