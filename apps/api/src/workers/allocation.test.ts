import { describe, it, expect, beforeEach } from 'vitest';
import { prisma } from '../lib/prisma.js';
import { computeProposedAllocations } from './allocation.cron.js';

/**
 * A time split a Head has saved is not undone by the hourly proposal job.
 *
 * Saving writes the rows unconfirmed, and the job (hourly from the 25th) reset
 * every unconfirmed `percent` to its own proposal and re-created every row the
 * Head had removed — so the split each job's people cost is worked out from
 * went back to the job's guess within the hour.
 */
const p = prisma as any;

const doneTask = (workId: string) => ({
  organizationId: 'org-1',
  workType: 'MONTH_CARD',
  monthCardId: workId,
  projectId: null,
  monthCard: { status: 'OPEN' },
  assignees: [{ userId: 'usr-asha' }],
});

beforeEach(() => {
  // Three tasks on card A, one on card B → proposal 75 / 25.
  p.task.findMany.mockResolvedValue([doneTask('mc-a'), doneTask('mc-a'), doneTask('mc-a'), doneTask('mc-b')]);
  p.peopleAllocation.create.mockResolvedValue({});
  p.peopleAllocation.update.mockResolvedValue({});
});

describe('the proposal job and a split nobody has touched', () => {
  beforeEach(() => p.activity.findMany.mockResolvedValue([]));

  it('creates the rows with the proposal as the percent', async () => {
    p.peopleAllocation.findUnique.mockResolvedValue(null);
    await computeProposedAllocations('2026-10');
    const made = p.peopleAllocation.create.mock.calls.map((c: any) => [c[0].data.workId, c[0].data.percent]);
    expect(made).toEqual([
      ['mc-a', 75],
      ['mc-b', 25],
    ]);
  });

  it('keeps an untouched unconfirmed row in step with the proposal', async () => {
    p.peopleAllocation.findUnique.mockImplementation(async ({ where }: any) => ({
      id: `row-${where.userId_month_workId.workId}`,
      percent: 50,
      confirmedAt: null,
    }));
    await computeProposedAllocations('2026-10');
    expect(p.peopleAllocation.update.mock.calls[0][0].data).toEqual({ proposedPercent: 75, percent: 75 });
  });
});

describe('a split somebody saved by hand', () => {
  beforeEach(() => p.activity.findMany.mockResolvedValue([{ entityId: 'usr-asha' }]));

  it('refreshes only the proposal, never the percent they chose', async () => {
    p.peopleAllocation.findUnique.mockImplementation(async ({ where }: any) => ({
      id: `row-${where.userId_month_workId.workId}`,
      percent: where.userId_month_workId.workId === 'mc-a' ? 40 : 60,
      confirmedAt: null,
    }));
    await computeProposedAllocations('2026-10');
    for (const [call] of p.peopleAllocation.update.mock.calls) expect(Object.keys(call.data)).toEqual(['proposedPercent']);
  });

  it('does not bring back a row they took out', async () => {
    // They kept card A at 100% and removed card B.
    p.peopleAllocation.findUnique.mockImplementation(async ({ where }: any) =>
      where.userId_month_workId.workId === 'mc-a' ? { id: 'row-a', percent: 100, confirmedAt: null } : null,
    );
    await computeProposedAllocations('2026-10');
    expect(p.peopleAllocation.create).not.toHaveBeenCalled();
  });

  it('asks only about this month', async () => {
    p.peopleAllocation.findUnique.mockResolvedValue(null);
    await computeProposedAllocations('2026-10');
    expect(p.activity.findMany.mock.calls[0][0].where).toMatchObject({
      verb: 'allocations_updated',
      payload: { path: ['month'], equals: '2026-10' },
    });
  });
});

describe('saving a split keeps what was confirmed and not changed', async () => {
  const request = (await import('supertest')).default;
  const { app } = await import('../index.js');
  const { signJwt } = await import('../utils/jwt.js');
  const { ROLE_PRESET_PERMISSIONS } = await import('@flowzen/shared');
  const token = signJwt({
    userId: 'usr-acc',
    organizationId: 'org-1',
    email: 'acc@studio.test',
    preset: 'MANAGEMENT',
    permissions: [...ROLE_PRESET_PERMISSIONS.MANAGEMENT],
  } as never);
  const confirmedAt = new Date('2026-10-26T06:00:00Z');

  it('re-creates an unchanged confirmed row confirmed, and a changed one unconfirmed', async () => {
    p.user.findUnique.mockResolvedValue({ id: 'usr-acc', organizationId: 'org-1', preset: 'MANAGEMENT', permissions: [], active: true, sessionsValidFrom: null });
    p.user.findFirst.mockResolvedValue({ id: 'usr-asha', organizationId: 'org-1' });
    p.monthCard.count.mockImplementation(async ({ where }: any) => where.id.in.length);
    p.project.count.mockResolvedValue(0);
    p.monthCard.findMany.mockResolvedValue([]);
    p.peopleAllocation.findMany.mockResolvedValue([
      { id: 'r-a', workType: 'MONTH_CARD', workId: 'mc-a', monthCardId: 'mc-a', percent: 60, proposedPercent: 75, confirmedAt, confirmedById: 'usr-head' },
      { id: 'r-b', workType: 'MONTH_CARD', workId: 'mc-b', monthCardId: 'mc-b', percent: 40, proposedPercent: 25, confirmedAt, confirmedById: 'usr-head' },
    ]);
    const created: any[] = [];
    p.$transaction.mockImplementation(async (fn: any) =>
      fn({ peopleAllocation: { deleteMany: async () => ({}), create: async ({ data }: any) => created.push(data) } }),
    );
    p.activity.create.mockResolvedValue({});

    const res = await request(app)
      .post('/api/allocations/bulk')
      .set('Authorization', `Bearer ${token}`)
      .send({
        userId: 'usr-asha',
        month: '2026-10',
        allocations: [
          { workType: 'MONTH_CARD', workId: 'mc-a', monthCardId: 'mc-a', percent: 60, proposedPercent: 75 },
          { workType: 'MONTH_CARD', workId: 'mc-b', monthCardId: 'mc-b', percent: 30, proposedPercent: 25 },
          { workType: 'MONTH_CARD', workId: 'mc-c', monthCardId: 'mc-c', percent: 10, proposedPercent: 0 },
        ],
      });
    expect(res.status).toBe(201);
    const byWork = Object.fromEntries(created.map((d) => [d.workId, d]));
    expect(byWork['mc-a']).toMatchObject({ percent: 60, confirmedAt, confirmedById: 'usr-head' });
    expect(byWork['mc-b'].confirmedAt).toBeUndefined();
    expect(byWork['mc-c'].confirmedAt).toBeUndefined();
  });
});

describe('the split runs on the studio’s calendar', () => {
  beforeEach(() => {
    p.activity.findMany.mockResolvedValue([]);
    p.peopleAllocation.findUnique.mockResolvedValue(null);
  });

  it('starts on the 25th where the studio is, and counts its month from the studio’s midnight', async () => {
    const { proposeForEveryOrganisation } = await import('./allocation.cron.js');
    p.organization.findMany.mockResolvedValue([{ id: 'org-1', timezone: 'Asia/Kolkata' }]);
    // 24 Oct 20:00 UTC is 25 Oct 01:30 IST.
    await proposeForEveryOrganisation(new Date('2026-10-24T20:00:00Z'));
    const where = p.task.findMany.mock.calls[0][0].where;
    expect(where.organizationId).toBe('org-1');
    // 1 Oct 00:00 IST = 30 Sep 18:30 UTC; 1 Nov 00:00 IST = 31 Oct 18:30 UTC.
    expect(where.completedAt).toEqual({ gte: new Date('2026-09-30T18:30:00Z'), lt: new Date('2026-10-31T18:30:00Z') });
  });

  it('does nothing before the 25th', async () => {
    const { proposeForEveryOrganisation } = await import('./allocation.cron.js');
    p.organization.findMany.mockResolvedValue([{ id: 'org-1', timezone: 'Asia/Kolkata' }]);
    await proposeForEveryOrganisation(new Date('2026-10-24T10:00:00Z'));
    expect(p.task.findMany).not.toHaveBeenCalled();
  });
});
