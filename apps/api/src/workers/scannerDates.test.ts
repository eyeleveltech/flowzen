import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { evaluateAgencyHealthRules } from './scanner.cron.js';

/**
 * The bell reads days the way every screen does: the studio's day.
 *
 * `dueAt` and `renewalDate` are stored days (UTC midnight). The overdue rule
 * compared them with the instant `now`, so an invoice was "overdue" from 05:30
 * IST on the day it was due — while its own badge still said Raised — and the
 * renewal rule had no lower bound, so a retainer past its renewal date read
 * "renewing in -30 days".
 */
const p = prisma as any;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Thu 15 Oct 2026, 10:00 IST.
  vi.setSystemTime(new Date('2026-10-15T04:30:00Z'));
  // Everything empty unless the test says otherwise.
  for (const model of [
    'proposal', 'proforma', 'retainer', 'task', 'invoice', 'project', 'user', 'company', 'monthCard',
    'asset', 'assetMovement', 'assetMaintenance',
  ]) {
    p[model].findMany.mockResolvedValue([]);
  }
  p.peopleAllocation.groupBy.mockResolvedValue([]);
  p.peopleAllocation.count.mockResolvedValue(0);
  p.task.groupBy.mockResolvedValue([]);
  p.task.findFirst.mockResolvedValue(null);
  p.organization.findUnique.mockResolvedValue({ timezone: 'Asia/Kolkata', financialYearStart: 4 });
});
afterEach(() => vi.useRealTimers());

const invoice = (dueAt: string) => ({
  id: `inv-${dueAt}`,
  number: `INV-${dueAt}`,
  companyId: 'co-1',
  status: 'RAISED',
  dueAt: new Date(`${dueAt}T00:00:00Z`),
  company: { name: 'Suvai' },
});

describe('INVOICE_OVERDUE', () => {
  it('asks for invoices due before today, not before this instant', async () => {
    await evaluateAgencyHealthRules('org-1');
    const overdueQuery = p.invoice.findMany.mock.calls.map((c: any[]) => c[0].where).find((w: any) => w.dueAt);
    expect(overdueQuery.dueAt).toEqual({ lt: new Date('2026-10-15T00:00:00Z') });
  });

  it('counts the days overdue on the calendar, and 60 means 60 of them', async () => {
    p.invoice.findMany.mockImplementation(async ({ where }: any) =>
      where.dueAt ? [invoice('2026-10-14'), invoice('2026-08-15'), invoice('2026-08-16')] : [],
    );
    const alerts = await evaluateAgencyHealthRules('org-1');
    const byId = Object.fromEntries(alerts.filter((a) => a.entityType === 'Invoice').map((a) => [a.entityId, a.rule]));
    expect(byId['inv-2026-10-14']).toBe('INVOICE_OVERDUE');
    expect(byId['inv-2026-08-15']).toBe('INVOICE_AGING_60'); // 61 days
    expect(byId['inv-2026-08-16']).toBe('INVOICE_OVERDUE'); // 60 days
  });
});

describe('RETAINER_EXPIRING', () => {
  const retainer = (renewal: string) => ({
    id: `ret-${renewal}`,
    renewalDate: new Date(`${renewal}T00:00:00Z`),
    company: { name: 'Carlton' },
  });
  const messages = async () => {
    const alerts = await evaluateAgencyHealthRules('org-1');
    return Object.fromEntries(alerts.filter((a) => a.rule === 'RETAINER_EXPIRING').map((a) => [a.entityId, a.message]));
  };

  it('says a renewal date that has gone by as gone by, not as "in -30 days"', async () => {
    p.retainer.findMany.mockImplementation(async ({ where }: any) => (where.renewalDate ? [retainer('2026-09-15')] : []));
    expect((await messages())['ret-2026-09-15']).toBe('Retainer for Carlton passed its renewal date 30 days ago. Renew it or stop it.');
  });

  it('counts whole days on the studio calendar', async () => {
    p.retainer.findMany.mockImplementation(async ({ where }: any) =>
      where.renewalDate ? [retainer('2026-10-15'), retainer('2026-10-16'), retainer('2026-10-25')] : [],
    );
    const m = await messages();
    expect(m['ret-2026-10-15']).toBe('Retainer for Carlton renews today.');
    expect(m['ret-2026-10-16']).toBe('Retainer for Carlton renewing in 1 day.');
    expect(m['ret-2026-10-25']).toBe('Retainer for Carlton renewing in 10 days.');
  });
});

/*
 * An unordered cap (30 overdue, 20 on hold, 200 open) with "resolve whatever
 * this run did not produce" made alerts past the cap flicker between resolved
 * and raised from hour to hour.
 */
describe('every overdue, held and open task is looked at', () => {
  it('no task query is capped', async () => {
    await evaluateAgencyHealthRules('org-1');
    for (const [args] of p.task.findMany.mock.calls) expect(args.take).toBeUndefined();
  });

  it('flags the 31st overdue task too', async () => {
    const overdue = Array.from({ length: 40 }, (_, i) => ({
      id: `t-${i}`,
      title: `Task ${i}`,
      dueDate: new Date('2026-10-01T00:00:00Z'),
      assignee: { name: 'Dave' },
    }));
    p.task.findMany.mockImplementation(async ({ where }: any) => (where.dueDate ? overdue : []));
    const alerts = await evaluateAgencyHealthRules('org-1');
    expect(alerts.filter((a) => a.rule === 'TASK_OVERDUE')).toHaveLength(40);
  });
});

/* Sample work is given away: no fee, so every rupee on it projected as a loss. */
describe('PROJECT_OVER_ESTIMATE', () => {
  const project = (isSample: boolean) => ({
    id: isSample ? 'proj-sample' : 'proj-paid',
    name: isSample ? 'Pilot reel' : 'Website',
    isSample,
    quotedValue: isSample ? 0 : 10000,
    startDate: new Date('2026-09-01'),
    endDate: new Date('2026-10-31'),
    company: { name: 'Suvai' },
    costs: [{ amount: 50000 }],
    tasks: [],
    milestones: [],
    allocations: [],
  });

  it('is not raised for sample work, and still is for a paid job losing money', async () => {
    p.project.findMany.mockImplementation(async ({ where }: any) => (where.status === 'LIVE' ? [project(true), project(false)] : []));
    const alerts = await evaluateAgencyHealthRules('org-1');
    const flagged = alerts.filter((a) => a.rule === 'PROJECT_OVER_ESTIMATE').map((a) => a.entityId);
    expect(flagged).toEqual(['proj-paid']);
  });
});
