import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { snapshotDeliverables, summarizeDeliverables, type AdjustmentRow, type CountedTask } from './deliverables.js';
import { clientHealthAlerts } from '../workers/scanner.cron.js';
import { RULE_PERMISSION, RETAINER_OWNER_RULES } from '../routes/notifications.js';
import { RISKS } from '../routes/brief.js';
import { EXTERNAL_RULES } from './alertRules.js';

// A health change asks for a scan; the scan itself is tested through clientHealthAlerts.
vi.mock('../workers/scanner.cron.js', async (original) => ({
  ...(await original<typeof import('../workers/scanner.cron.js')>()),
  runScannerTick: vi.fn(async () => 'ran'),
}));

/**
 * Retainers — client health and deliverables (promised vs delivered).
 * Acme promises Posts 12 and Reels 4.
 */

const p = prisma as any;
const POSTS = { deliverableId: 'd-posts', name: 'Posts', sortOrder: 0, archived: false, promised: 12 };
const REELS = { deliverableId: 'd-reels', name: 'Reels', sortOrder: 1, archived: false, promised: 4 };
const task = (over: Partial<CountedTask> = {}): CountedTask => ({ id: 't1', title: 'Week 2 posts', status: 'DONE', deliverableId: 'd-posts', deliverableQty: 3, ...over });
const adj = (delta: number): AdjustmentRow => ({ id: `a${delta}`, deliverableId: 'd-posts', delta, reason: 'Posted from the client’s phone', createdAt: new Date(), createdBy: null });

describe('promised vs delivered', () => {
  it('a fresh month: 0 / 12 and 0 / 4', () => {
    const rows = summarizeDeliverables([POSTS, REELS], [], []);
    expect(rows.map((r) => `${r.name} ${r.delivered}/${r.promised}`)).toEqual(['Posts 0/12', 'Reels 0/4']);
    expect(rows.every((r) => r.short)).toBe(true);
  });

  it('a finished "Posts ×3" task: 3 / 12; a +1 adjustment with a reason: 4 / 12', () => {
    expect(summarizeDeliverables([POSTS, REELS], [task()], [])[0]).toMatchObject({ done: 3, delivered: 3, promised: 12 });
    const withAdj = summarizeDeliverables([POSTS, REELS], [task()], [adj(1)])[0];
    expect(withAdj).toMatchObject({ done: 3, adjusted: 1, delivered: 4 });
    expect(withAdj.tasks).toEqual([{ id: 't1', title: 'Week 2 posts', qty: 3 }]);
    expect(withAdj.adjustments).toHaveLength(1);
  });

  it('counts only once DONE — back to In progress takes it off', () => {
    for (const status of ['TODO', 'IN_PROGRESS', 'ON_HOLD', 'CANCELLED']) {
      expect(summarizeDeliverables([POSTS], [task({ status })], [])[0].delivered).toBe(0);
    }
  });

  it('full delivery is not short; work on something not promised this month still shows', () => {
    const rows = summarizeDeliverables([REELS], [task({ deliverableId: 'd-reels', deliverableQty: 4 }), task({ id: 't2', deliverableId: 'd-extra', deliverableQty: 1 })], [], new Map([['d-extra', { name: 'Blog', sortOrder: 2, archived: false }]]));
    expect(rows[0]).toMatchObject({ name: 'Reels', delivered: 4, short: false });
    expect(rows[1]).toMatchObject({ name: 'Blog', promised: 0, delivered: 1, short: false });
  });

  it('a minus adjustment never takes delivered below 0', () => {
    expect(summarizeDeliverables([POSTS], [], [adj(-5)])[0].delivered).toBe(0);
  });
});

describe('each month keeps its own promise', () => {
  it('a new month copies the retainer’s live deliverables; one already there is kept', async () => {
    p.retainerDeliverable.findMany.mockResolvedValue([{ id: 'd-posts', perMonth: 12 }, { id: 'd-reels', perMonth: 4 }]);
    p.monthCardDeliverable.createMany.mockResolvedValue({ count: 2 });
    await snapshotDeliverables(prisma, 'mc-oct', 'ret-acme');
    expect(p.retainerDeliverable.findMany.mock.calls[0][0].where).toEqual({ retainerId: 'ret-acme', archivedAt: null });
    expect(p.monthCardDeliverable.createMany).toHaveBeenCalledWith({
      data: [
        { monthCardId: 'mc-oct', deliverableId: 'd-posts', promised: 12 },
        { monthCardId: 'mc-oct', deliverableId: 'd-reels', promised: 4 },
      ],
      skipDuplicates: true,
    });
  });
});

// ── Through the routes ──────────────────────────────────────────────────────

const auth = `Bearer ${signJwt({ userId: 'u-akmal', organizationId: 'org-1', email: 'a@x', preset: RolePreset.MANAGEMENT, permissions: [] } as never)}`;
beforeEach(() => {
  p.user.findUnique.mockResolvedValue({ id: 'u-akmal', organizationId: 'org-1', name: 'Akmal', preset: RolePreset.MANAGEMENT, permissions: [], active: true, sessionsValidFrom: null });
  p.organization.findUnique.mockResolvedValue({ timezone: 'Asia/Kolkata', fyStartMonth: 4 });
  p.retainer.findFirst.mockResolvedValue({ id: 'ret-acme', company: { name: 'Acme' } });
  p.activity.create.mockResolvedValue({});
  p.$transaction.mockImplementation(async (arg: any) => (typeof arg === 'function' ? arg(prisma) : Promise.all(arg)));
});

describe('the retainer’s deliverables', () => {
  it('changing Posts to 15 does not touch any month; a new one is promised from this month on', async () => {
    p.retainerDeliverable.findMany.mockResolvedValue([{ id: 'd-posts', name: 'Posts', perMonth: 12, archivedAt: null }]);
    p.retainerDeliverable.create.mockResolvedValue({ id: 'd-reels', perMonth: 4 });
    p.monthCard.findMany.mockResolvedValue([{ id: 'mc-nov' }]);
    p.monthCardDeliverable.createMany.mockResolvedValue({ count: 1 });
    const res = await request(app)
      .put('/api/retainers/ret-acme/deliverables')
      .set('Authorization', auth)
      .send({ deliverables: [{ id: 'd-posts', name: 'Posts', perMonth: 15 }, { name: 'Reels', perMonth: 4 }] });
    expect(res.status).toBe(200);
    expect(p.retainerDeliverable.update).toHaveBeenCalledWith({ where: { id: 'd-posts' }, data: { name: 'Posts', perMonth: 15, sortOrder: 0, archivedAt: null } });
    // The new one only, onto this month's open cards and later — never a rewrite of Posts on any month.
    expect(p.monthCardDeliverable.createMany).toHaveBeenCalledWith({ data: [{ monthCardId: 'mc-nov', deliverableId: 'd-reels', promised: 4 }], skipDuplicates: true });
    expect(p.monthCardDeliverable.updateMany).not.toHaveBeenCalled();
    expect(p.monthCard.findMany.mock.calls[0][0].where).toMatchObject({ retainerId: 'ret-acme', status: 'OPEN' });
    // One left out is archived, not deleted — and the one just made is not among them.
    expect(p.retainerDeliverable.updateMany.mock.calls[0][0]).toMatchObject({ data: { archivedAt: expect.any(Date) } });
    expect(p.retainerDeliverable.updateMany.mock.calls[0][0].where.id.notIn).toEqual(expect.arrayContaining(['d-posts', 'd-reels']));
  });

  it('a month’s own count and a ± adjustment are logged; an adjustment needs a reason', async () => {
    p.monthCard.findFirst.mockResolvedValue({ id: 'mc-oct', month: '2026-10', status: 'OPEN', health: null, healthNote: null, retainer: { company: { name: 'Acme' } } });
    p.retainerDeliverable.findFirst.mockResolvedValue({ id: 'd-posts', name: 'Posts' });
    p.monthCardDeliverable.findUnique.mockResolvedValue({ promised: 12 });
    const promise = await request(app).patch('/api/retainers/ret-acme/month-cards/2026-10/deliverables/d-posts').set('Authorization', auth).send({ promised: 10 });
    expect(promise.status).toBe(200);
    expect(p.activity.create.mock.calls.at(-1)[0].data).toMatchObject({ verb: 'month_deliverable_promise_changed', payload: { from: 12, to: 10 } });

    const noReason = await request(app).post('/api/retainers/ret-acme/month-cards/2026-10/deliverables/d-posts/adjustments').set('Authorization', auth).send({ delta: 1, reason: '' });
    expect(noReason.status).toBe(400);
    p.deliverableAdjustment.create.mockResolvedValue({ id: 'adj-1' });
    const ok = await request(app)
      .post('/api/retainers/ret-acme/month-cards/2026-10/deliverables/d-posts/adjustments')
      .set('Authorization', auth)
      .send({ delta: 1, reason: 'Posted from the client’s phone' });
    expect(ok.status).toBe(201);
    expect(p.deliverableAdjustment.create.mock.calls[0][0].data).toMatchObject({ delta: 1, createdById: 'u-akmal' });
  });
});

describe('client health', () => {
  it('Red raises CLIENT_HEALTH_RED (HIGH, entity Retainer); a later Green month clears it', async () => {
    p.monthCard.findMany.mockResolvedValueOnce([
      { retainerId: 'ret-acme', month: '2026-10', health: 'RED', healthNote: 'Unhappy with reel turnaround', retainer: { company: { name: 'Acme' } } },
    ]);
    const red = await clientHealthAlerts('org-1', '2026-10-20');
    expect(red).toEqual([
      expect.objectContaining({ rule: 'CLIENT_HEALTH_RED', severity: 'HIGH', entityType: 'Retainer', entityId: 'ret-acme', message: 'Acme: client health is Red for October 2026 — Unhappy with reel turnaround' }),
    ]);
    // The latest judged month decides: November Green after October Red — nothing.
    p.monthCard.findMany.mockResolvedValueOnce([
      { retainerId: 'ret-acme', month: '2026-11', health: 'GREEN', healthNote: null, retainer: { company: { name: 'Acme' } } },
      { retainerId: 'ret-acme', month: '2026-10', health: 'RED', healthNote: null, retainer: { company: { name: 'Acme' } } },
    ]);
    expect(await clientHealthAlerts('org-1', '2026-11-10')).toEqual([]);
  });

  it('from the 25th, the owner is nudged about a month not set yet — not before', async () => {
    p.monthCard.findMany.mockResolvedValue([]);
    expect(await clientHealthAlerts('org-1', '2026-10-24')).toEqual([]);
    p.monthCard.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ retainerId: 'ret-acme', retainer: { company: { name: 'Acme' } } }]);
    const nudge = await clientHealthAlerts('org-1', '2026-10-25');
    expect(nudge).toEqual([expect.objectContaining({ rule: 'CLIENT_HEALTH_NOT_SET', severity: 'LOW', entityType: 'Retainer', entityId: 'ret-acme' })]);
    expect(p.monthCard.findMany.mock.calls.at(-1)[0].where).toMatchObject({ month: '2026-10', health: null });
  });

  it('the scanner owns both (not external); Red is work.all and in the brief’s Risks; the nudge reaches the owner', () => {
    expect(EXTERNAL_RULES).not.toContain('CLIENT_HEALTH_RED');
    expect(EXTERNAL_RULES).not.toContain('CLIENT_HEALTH_NOT_SET');
    expect(RULE_PERMISSION.CLIENT_HEALTH_RED).toBe('work.all');
    expect(RISKS.flatMap((g) => [...g.rules])).toContain('CLIENT_HEALTH_RED');
    expect(RETAINER_OWNER_RULES).toContain('CLIENT_HEALTH_NOT_SET');
  });

  it('setting a month records who and when; clearing it clears them', async () => {
    p.monthCard.findFirst.mockResolvedValue({ id: 'mc-oct', month: '2026-10', status: 'OPEN', health: null, healthNote: null, retainer: { company: { name: 'Acme' } } });
    p.monthCard.update.mockImplementation(async ({ data }: any) => ({ ...data, healthSetBy: { id: 'u-akmal', name: 'Akmal' } }));
    const red = await request(app).patch('/api/retainers/ret-acme/month-cards/2026-10/health').set('Authorization', auth).send({ health: 'RED', note: 'Unhappy with reel turnaround' });
    expect(red.status).toBe(200);
    expect(p.monthCard.update.mock.calls[0][0].data).toMatchObject({ health: 'RED', healthNote: 'Unhappy with reel turnaround', healthSetById: 'u-akmal', healthSetAt: expect.any(Date) });
    await request(app).patch('/api/retainers/ret-acme/month-cards/2026-10/health').set('Authorization', auth).send({ health: null });
    expect(p.monthCard.update.mock.calls[1][0].data).toEqual({ health: null, healthNote: null, healthSetById: null, healthSetAt: null });
  });
});

describe('tagging a task', () => {
  it('only with a deliverable of the task’s own retainer, and not an archived one', async () => {
    const auth2 = auth;
    p.task.findFirst.mockResolvedValue({ id: 't1', organizationId: 'org-1', assigneeId: 'u-akmal', monthCardId: 'mc-oct', deliverableId: null, deliverableQty: 1, departmentId: null, title: 'x', dueDate: new Date() });
    p.task.update.mockImplementation(async ({ data }: any) => ({ id: 't1', title: 'x', dueDate: new Date(), deliverableId: null, deliverableQty: 1, ...data }));
    p.retainerDeliverable.findFirst.mockResolvedValueOnce(null);
    expect((await request(app).patch('/api/tasks/t1').set('Authorization', auth2).send({ deliverableId: 'd-other' })).status).toBe(400);
    p.retainerDeliverable.findFirst.mockResolvedValueOnce({ archivedAt: new Date() });
    expect((await request(app).patch('/api/tasks/t1').set('Authorization', auth2).send({ deliverableId: 'd-old' })).status).toBe(400);
    p.retainerDeliverable.findFirst.mockResolvedValueOnce({ archivedAt: null });
    const ok = await request(app).patch('/api/tasks/t1').set('Authorization', auth2).send({ deliverableId: 'd-posts', deliverableQty: 3 });
    expect(ok.status).toBe(200);
    expect(p.task.update.mock.calls.at(-1)[0].data).toMatchObject({ deliverableId: 'd-posts', deliverableQty: 3 });
  });
});
