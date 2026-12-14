import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { RolePreset, RetainerStatus } from '@prisma/client';
import { rollActiveRetainers } from '../workers/monthCard.cron.js';

/**
 * Ending a retainer, and closing the months it ran for.
 *
 * ─── Why there was nothing to end it with ───────────────────────────────────
 *
 * `STOPPED`, `stoppedAt` and `stopReason` were in the schema from the first
 * version and nothing ever wrote them, so a retainer once started ran for
 * ever. Everything downstream keys off `status: 'ACTIVE'` — the 1st-of-month
 * roll, MRR, the forecast, the scanner — which meant a client who had left
 * kept generating tasks on real people's screens and kept counting towards the
 * monthly recurring figure. Nothing was wrong with any of those readers; there
 * was simply no way to tell them the client had gone.
 *
 * ─── And why the months were never closed ───────────────────────────────────
 *
 * `MonthCardStatus.CLOSED` had the same problem with a smaller blast radius:
 * one alert rule, MONTH_CARD_NOT_INVOICED, waits for a card closed five days
 * ago with no invoice — the month's work done and nobody billed for it — and
 * could never fire, because no card was ever closed.
 */

const AUTH = [
  'Authorization',
  `Bearer ${signJwt({
    userId: 'usr-bd',
    organizationId: 'org-1',
    email: 'bd@eyelevel.local',
    preset: RolePreset.BD,
    permissions: ['work.own', 'company.read', 'company.write', 'pipeline.read', 'pipeline.write'],
  })}`,
] as const;

const RETAINER = {
  id: 'ret-1',
  organizationId: 'org-1',
  companyId: 'co-1',
  status: RetainerStatus.ACTIVE,
  monthlyValue: 220000,
  company: { name: 'Carlton Wellness' },
};

/** A month card as the stop route reads it — with what has happened on it. */
const card = (id: string, month: string, over: Partial<{ tasks: number; costs: number; invoiceId: string | null }> = {}) => ({
  id,
  month,
  status: 'OPEN',
  invoiceId: over.invoiceId ?? null,
  _count: { tasks: over.tasks ?? 0, costs: over.costs ?? 0 },
});

beforeEach(() => {
  // No proforma out against any month unless a test says so.
  (prisma.proforma.findMany as any).mockResolvedValue([]);
  (prisma.user.findUnique as any).mockResolvedValue({
    id: 'usr-bd',
    organizationId: 'org-1',
    name: 'Tanuja',
    email: 'bd@eyelevel.local',
    preset: RolePreset.BD,
    permissions: ['work.own', 'company.read', 'company.write', 'pipeline.read', 'pipeline.write'],
    active: true,
    sessionsValidFrom: null,
  });
  (prisma.retainer.findFirst as any).mockResolvedValue(RETAINER);
  (prisma.retainer.update as any).mockImplementation(async ({ data }: any) => ({ ...RETAINER, ...data }));
  (prisma.monthCard.findMany as any).mockResolvedValue([]);
  (prisma.monthCard.deleteMany as any).mockResolvedValue({ count: 0 });
  (prisma.monthCard.updateMany as any).mockResolvedValue({ count: 0 });
  (prisma.activity.create as any).mockResolvedValue({ id: 'act-1' });
  (prisma.$transaction as any).mockImplementation(async (fn: any) => fn(prisma));
});

const stop = (body: Record<string, unknown> = { reason: 'Contract not renewed' }) =>
  request(app).post('/api/retainers/ret-1/stop').set(...AUTH).send(body);

describe('stopping a retainer', () => {
  it('records that it ended, when, and why', async () => {
    const res = await stop({ reason: 'Client moved in-house' });

    expect(res.status).toBe(200);
    const { data } = (prisma.retainer.update as any).mock.calls.at(-1)[0];
    expect(data.status).toBe('STOPPED');
    expect(data.stopReason).toBe('Client moved in-house');
    expect(data.stoppedAt).toBeInstanceOf(Date);
  });

  it('insists on a reason', async () => {
    // The one thing nobody remembers six months later, and the only field that
    // makes a churned client tell you anything.
    const res = await stop({ reason: '' });
    expect(res.status).toBe(400);
    expect(prisma.retainer.update).not.toHaveBeenCalled();
  });

  it('refuses to stop one twice', async () => {
    (prisma.retainer.findFirst as any).mockResolvedValue({ ...RETAINER, status: RetainerStatus.STOPPED });
    const res = await stop();
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/already been stopped/i);
  });

  it('will not reach into another organization', async () => {
    (prisma.retainer.findFirst as any).mockResolvedValue(null);
    const res = await stop();
    expect(res.status).toBe(404);
  });

  it('writes the ending to the trail', async () => {
    await stop({ reason: 'Budget cut' });
    const { data } = (prisma.activity.create as any).mock.calls.at(-1)[0];
    expect(data.verb).toBe('retainer_stopped');
    expect(data.payload.reason).toBe('Budget cut');
  });
});

describe('the month you are part way through', () => {
  it('keeps a month that has been worked, and closes it', async () => {
    // Work happened, so it is owed for. Closing it is also what puts it in
    // front of somebody: MONTH_CARD_NOT_INVOICED reads closed-and-unbilled.
    (prisma.monthCard.findMany as any).mockResolvedValue([card('mc-1', '2026-09', { tasks: 6 })]);

    const res = await stop();

    expect(res.status).toBe(200);
    expect(res.body.closedMonths).toEqual(['2026-09']);
    const { data } = (prisma.monthCard.updateMany as any).mock.calls.at(-1)[0];
    expect(data.status).toBe('CLOSED');
    expect(prisma.monthCard.deleteMany).not.toHaveBeenCalled();
  });

  it('removes a month nothing ever happened on', async () => {
    // The roll opened it on the 1st and the client left on the 2nd. Billing
    // for it would be billing for a month that never took place.
    (prisma.monthCard.findMany as any).mockResolvedValue([card('mc-1', '2026-09')]);

    const res = await stop();

    expect(res.status).toBe(200);
    expect(res.body.removedMonths).toEqual(['2026-09']);
    expect(prisma.monthCard.deleteMany).toHaveBeenCalled();
    expect(prisma.monthCard.updateMany).not.toHaveBeenCalled();
  });

  it('counts a cost as work, not only a task', async () => {
    (prisma.monthCard.findMany as any).mockResolvedValue([card('mc-1', '2026-09', { costs: 1 })]);
    const res = await stop();
    expect(res.body.closedMonths).toEqual(['2026-09']);
  });

  it('never removes one that has already been invoiced', async () => {
    (prisma.monthCard.findMany as any).mockResolvedValue([card('mc-1', '2026-09', { invoiceId: 'inv-1' })]);
    const res = await stop();
    expect(res.body.removedMonths).toEqual([]);
    expect(res.body.closedMonths).toEqual(['2026-09']);
  });

  it('never removes one a proforma has gone out for', async () => {
    // Billed in advance, the proforma goes out on the 1st — before any task or
    // cost. The client holds that document; the month cannot vanish under it.
    (prisma.monthCard.findMany as any).mockResolvedValue([card('mc-1', '2026-09')]);
    (prisma.proforma.findMany as any).mockResolvedValue([{ sourceId: 'mc-1' }]);
    const res = await stop();
    expect(res.body.removedMonths).toEqual([]);
    expect(res.body.closedMonths).toEqual(['2026-09']);
    expect(prisma.monthCard.deleteMany).not.toHaveBeenCalled();
  });
});

describe('the monthly roll closes the month that ended', () => {
  beforeEach(() => {
    (prisma.retainer.findMany as any).mockResolvedValue([]);
    // Nobody has reopened anything unless a test says so.
    (prisma.activity.findMany as any).mockResolvedValue([]);
  });

  // Each card closed on its own, still OPEN at that moment, and logged with
  // what it was (Money Plan 2, decision 14).
  const openCards = () =>
    (prisma.monthCard.findMany as any).mockResolvedValueOnce([
      { id: 'card-sep', month: '2026-09', retainer: { organizationId: 'org-1', company: { name: 'Suvai' } } },
    ]);

  it('closes every open card from a month before the one being opened', async () => {
    openCards();
    (prisma.monthCard.updateMany as any).mockResolvedValue({ count: 1 });
    await rollActiveRetainers('2026-10');

    const find = (prisma.monthCard.findMany as any).mock.calls[0][0];
    expect(find.where).toEqual({ month: { lt: '2026-10' }, status: 'OPEN' });
    const call = (prisma.monthCard.updateMany as any).mock.calls.at(-1)[0];
    expect(call.where).toEqual({ id: 'card-sep', status: 'OPEN' });
    expect(call.data.status).toBe('CLOSED');
    expect(call.data.closedAt).toBeInstanceOf(Date);
    const logged = (prisma.activity.create as any).mock.calls.map((c: any[]) => c[0].data).find((d: any) => d.verb === 'month_auto_closed');
    expect(logged).toMatchObject({ entityType: 'MonthCard', entityId: 'card-sep', payload: { month: '2026-09', statusWas: 'OPEN' } });
  });

  it('closes a departed client’s last month too, not only running ones', async () => {
    // Scoped by month rather than by retainer status: a client who left in
    // March still has a March card, and it still wants invoicing.
    openCards();
    (prisma.monthCard.updateMany as any).mockResolvedValue({ count: 1 });
    await rollActiveRetainers('2026-10');
    const find = (prisma.monthCard.findMany as any).mock.calls[0][0];
    expect(find.where.retainer).toBeUndefined();
  });

  /*
   * The job runs hourly and closed every past month still open — including one
   * an admin had reopened minutes earlier to make a correction, with no way to
   * close it again by hand. A reopened month now gets a week.
   */
  it('leaves a month an admin reopened in the last week alone', async () => {
    openCards();
    (prisma.activity.findMany as any).mockResolvedValue([{ entityId: 'card-sep' }]);
    await rollActiveRetainers('2026-10');
    expect(prisma.monthCard.updateMany).not.toHaveBeenCalled();
    const asked = (prisma.activity.findMany as any).mock.calls[0][0].where;
    expect(asked).toMatchObject({ entityType: 'MonthCard', verb: 'month_card_reopened', entityId: { in: ['card-sep'] } });
    // The week counts back from now.
    const days = (Date.now() - asked.at.gte.getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(7);
  });
});

/*
 * Whose months, and which month.
 *
 * The hourly roll read "this month" off the server's clock — on UTC, the first
 * 5½ hours of the 1st (IST) were still the month before — and the admin's
 * "roll month" button rolled every organisation's retainers, not their own.
 */
describe('the roll runs per organisation, on its own calendar', () => {
  beforeEach(() => {
    (prisma.retainer.findMany as any).mockResolvedValue([]);
    (prisma.monthCard.findMany as any).mockResolvedValue([]);
    (prisma.activity.findMany as any).mockResolvedValue([]);
  });

  it('at 02:00 IST on 1 November the month is November, not the server’s October', async () => {
    const { rollEveryOrganisation } = await import('../workers/monthCard.cron.js');
    (prisma.organization.findMany as any).mockResolvedValue([{ id: 'org-1', timezone: 'Asia/Kolkata' }]);
    await rollEveryOrganisation(new Date('2026-10-31T20:30:00Z'));
    const find = (prisma.monthCard.findMany as any).mock.calls[0][0];
    expect(find.where).toEqual({ month: { lt: '2026-11' }, status: 'OPEN', retainer: { organizationId: 'org-1' } });
    expect((prisma.retainer.findMany as any).mock.calls[0][0].where).toEqual({ status: 'ACTIVE', organizationId: 'org-1' });
  });

  it('the admin button rolls only the admin’s own organisation', async () => {
    const admin = { id: 'usr-boss', organizationId: 'org-1', email: 'boss@x', preset: RolePreset.MANAGEMENT, permissions: ['setup.admin'] };
    (prisma.user.findUnique as any).mockResolvedValue({ ...admin, name: 'Boss', active: true, sessionsValidFrom: null });
    (prisma.organization.findUnique as any).mockResolvedValue({ timezone: 'Asia/Kolkata' });
    const res = await request(app)
      .post('/api/retainers/roll-month')
      .set('Authorization', `Bearer ${signJwt({ userId: admin.id, organizationId: 'org-1', email: admin.email, preset: admin.preset, permissions: admin.permissions } as never)}`)
      .send({ month: '2026-01' });
    expect(res.status).toBe(200);
    expect((prisma.monthCard.findMany as any).mock.calls[0][0].where.retainer).toEqual({ organizationId: 'org-1' });
    expect((prisma.retainer.findMany as any).mock.calls[0][0].where.organizationId).toBe('org-1');
  });
});
