import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { EXTERNAL_RULES } from '../services/alertRules.js';
import { RULE_PERMISSION } from './notifications.js';
import { evaluateAgencyHealthRules } from '../workers/scanner.cron.js';
import { lowStockAlerts, takeStock } from '../services/stockItems.js';

/**
 * Small items, counted not stickered (small items and scan plan).
 *
 * Prisma is the shared deep mock; `$transaction` runs its callback on the same
 * mock, so each test can see exactly which conditional updates were asked for.
 */

const p = prisma as any;
const ORG = 'org-1';

const as = (id: string, preset: RolePreset, permissions: string[] = []) => {
  p.user.findUnique.mockResolvedValue({ id, organizationId: ORG, name: id, email: `${id}@x`, preset, permissions, active: true, sessionsValidFrom: null });
  return ['Authorization', `Bearer ${signJwt({ userId: id, organizationId: ORG, email: `${id}@x`, preset, permissions })}`] as const;
};
const employee = () => as('u-emp', RolePreset.EMPLOYEE);
const manager = () => as('u-mgr', RolePreset.HEAD, ['asset.manage']);

const ITEM = (over: Record<string, unknown> = {}) => ({
  id: 's-1',
  organizationId: ORG,
  name: 'SD card 64GB',
  category: 'STORAGE',
  kind: 'RETURNS',
  location: 'Cupboard B',
  photoUrl: null,
  notes: null,
  onHand: 14,
  warnBelow: 5,
  archivedAt: null,
  holdings: [],
  ...over,
});

beforeEach(() => {
  p.$transaction.mockImplementation(async (fn: any) => fn(p));
  p.stockItem.findFirst.mockResolvedValue(ITEM());
  p.stockItem.updateMany.mockResolvedValue({ count: 1 });
  p.stockItem.update.mockResolvedValue(ITEM());
  p.stockHolding.updateMany.mockResolvedValue({ count: 1 });
  p.stockHolding.deleteMany.mockResolvedValue({ count: 0 });
  p.stockMove.create.mockResolvedValue({ id: 'mv-1' });
  p.activity.create.mockResolvedValue({ id: 'act-1' });
});

const moves = () => p.stockMove.create.mock.calls.map((c: any) => c[0].data);

/* ─── Taking and putting back ───────────────────────────────────────── */

describe('I took / I put back', () => {
  it('takes 2 of a "comes back" type: out of the cupboard, now theirs, logged', async () => {
    const res = await request(app).post('/api/assets/small/s-1/take').set(...employee()).send({ qty: 2 });
    expect(res.status).toBe(200);
    // The guard is in the UPDATE itself, not a read before it.
    expect(p.stockItem.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 's-1', organizationId: ORG, onHand: { gte: 2 } },
      data: { onHand: { decrement: 2 } },
    });
    expect(p.stockHolding.upsert.mock.calls[0][0]).toMatchObject({
      where: { stockItemId_userId: { stockItemId: 's-1', userId: 'u-emp' } },
      create: { qty: 2 },
      update: { qty: { increment: 2 } },
    });
    expect(moves()).toEqual([expect.objectContaining({ kind: 'TAKE', qty: 2, userId: 'u-emp', byId: 'u-emp', organizationId: ORG })]);
  });

  it('refuses to take more than is in the cupboard, and changes nothing', async () => {
    p.stockItem.updateMany.mockResolvedValue({ count: 0 });
    p.stockItem.findUnique.mockResolvedValue({ onHand: 12 });
    const res = await request(app).post('/api/assets/small/s-1/take').set(...employee()).send({ qty: 13 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Only 12 in the cupboard');
    expect(p.stockHolding.upsert).not.toHaveBeenCalled();
    expect(p.stockMove.create).not.toHaveBeenCalled();
  });

  it('"gets used up": taking lowers the count, nobody holds it, and there is no putting back', async () => {
    p.stockItem.findFirst.mockResolvedValue(ITEM({ name: 'Gaffer tape', kind: 'USED_UP' }));
    expect((await request(app).post('/api/assets/small/s-1/take').set(...employee()).send({ qty: 1 })).status).toBe(200);
    expect(p.stockHolding.upsert).not.toHaveBeenCalled();
    expect(moves()[0]).toMatchObject({ kind: 'USED', qty: 1, userId: 'u-emp' });

    const back = await request(app).post('/api/assets/small/s-1/put-back').set(...employee()).send({ qty: 1 });
    expect(back.status).toBe(409);
    expect(back.body.code).toBe('USED_UP');
  });

  it('puts back what they hold: their count down, the cupboard up, an empty holding dropped', async () => {
    const res = await request(app).post('/api/assets/small/s-1/put-back').set(...employee()).send({ qty: 2 });
    expect(res.status).toBe(200);
    expect(p.stockHolding.updateMany.mock.calls[0][0]).toEqual({
      where: { stockItemId: 's-1', userId: 'u-emp', qty: { gte: 2 } },
      data: { qty: { decrement: 2 } },
    });
    expect(p.stockHolding.deleteMany.mock.calls[0][0]).toEqual({ where: { stockItemId: 's-1', userId: 'u-emp', qty: { lte: 0 } } });
    expect(p.stockItem.update.mock.calls[0][0]).toMatchObject({ where: { id: 's-1' }, data: { onHand: { increment: 2 } } });
    expect(moves()[0]).toMatchObject({ kind: 'PUT_BACK', qty: 2, userId: 'u-emp' });
  });

  it('refuses to put back more than they hold', async () => {
    p.stockHolding.updateMany.mockResolvedValue({ count: 0 });
    p.stockHolding.findUnique.mockResolvedValue({ qty: 2 });
    const res = await request(app).post('/api/assets/small/s-1/put-back').set(...employee()).send({ qty: 3 });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('You have only 2');
    expect(p.stockItem.update).not.toHaveBeenCalled();
    expect(p.stockMove.create).not.toHaveBeenCalled();
  });

  it('takes 1 to 50 at a time', async () => {
    for (const qty of [0, 51, 1.5, -1]) {
      expect((await request(app).post('/api/assets/small/s-1/take').set(...employee()).send({ qty })).status).toBe(400);
    }
    await expect(takeStock({ organizationId: ORG, byId: 'u-emp' }, 's-1', 'u-emp', 51)).rejects.toMatchObject({ status: 400 });
    expect(p.stockItem.updateMany).not.toHaveBeenCalled();
  });

  it('two "take the last one" at once: one works, one is refused', async () => {
    p.stockItem.findFirst.mockResolvedValue(ITEM({ onHand: 1 }));
    // What Postgres does with the second UPDATE once the first commits: the WHERE no longer matches.
    p.stockItem.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    p.stockItem.findUnique.mockResolvedValue({ onHand: 0 });
    const ctx = { organizationId: ORG, byId: 'u-emp' };
    const results = await Promise.allSettled([takeStock(ctx, 's-1', 'u-emp', 1), takeStock(ctx, 's-1', 'u-two', 1)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ status: 409, message: 'None left in the cupboard' });
    expect(moves()).toHaveLength(1);
  });

  it('an archived or other studio’s item is not found', async () => {
    p.stockItem.findFirst.mockResolvedValue(null);
    const res = await request(app).post('/api/assets/small/s-other/take').set(...employee()).send({ qty: 1 });
    expect(res.status).toBe(404);
    expect(p.stockItem.findFirst.mock.calls[0][0].where).toEqual({ id: 's-other', organizationId: ORG, archivedAt: null });
  });
});

/* ─── The asset managers' side ──────────────────────────────────────── */

describe('asset.manage only', () => {
  it('an employee cannot add stock, fix the count, create, edit or record for somebody else', async () => {
    const h = employee();
    expect((await request(app).post('/api/assets/small').set(...h).send({ name: 'X', category: 'STORAGE', kind: 'RETURNS' })).status).toBe(403);
    expect((await request(app).patch('/api/assets/small/s-1').set(...h).send({ name: 'Y' })).status).toBe(403);
    expect((await request(app).post('/api/assets/small/s-1/add').set(...h).send({ qty: 10 })).status).toBe(403);
    expect((await request(app).post('/api/assets/small/s-1/count').set(...h).send({ onHand: 12, note: 'Counted' })).status).toBe(403);
    expect((await request(app).post('/api/assets/small/s-1/record').set(...h).send({ userId: 'u-ravi', kind: 'TAKE', qty: 2 })).status).toBe(403);
    expect(p.stockMove.create).not.toHaveBeenCalled();
  });

  it('creates a type with a starting count, logged as bought', async () => {
    p.stockItem.create.mockResolvedValue(ITEM({ onHand: 0 }));
    const res = await request(app)
      .post('/api/assets/small')
      .set(...manager())
      .send({ name: 'SD card 64GB', category: 'STORAGE', kind: 'RETURNS', warnBelow: 5, onHand: 14 });
    expect(res.status).toBe(201);
    expect(p.stockItem.create.mock.calls[0][0].data).toMatchObject({ organizationId: ORG, name: 'SD card 64GB', kind: 'RETURNS', warnBelow: 5 });
    expect(moves()[0]).toMatchObject({ kind: 'ADD', qty: 14, byId: 'u-mgr', userId: null });
  });

  it('"Bought 10" adds to the cupboard', async () => {
    expect((await request(app).post('/api/assets/small/s-1/add').set(...manager()).send({ qty: 10 })).status).toBe(200);
    expect(p.stockItem.update.mock.calls[0][0]).toMatchObject({ data: { onHand: { increment: 10 } } });
    expect(moves()[0]).toMatchObject({ kind: 'ADD', qty: 10 });
  });

  it('fixing the count needs a reason, and keeps what it was', async () => {
    expect((await request(app).post('/api/assets/small/s-1/count').set(...manager()).send({ onHand: 12, note: '' })).status).toBe(400);
    expect((await request(app).post('/api/assets/small/s-1/count').set(...manager()).send({ onHand: -1, note: 'x' })).status).toBe(400);
    const res = await request(app).post('/api/assets/small/s-1/count').set(...manager()).send({ onHand: 12, note: 'Counted the cupboard' });
    expect(res.status).toBe(200);
    expect(p.stockItem.update.mock.calls[0][0]).toMatchObject({ data: { onHand: 12 } });
    expect(moves()[0]).toMatchObject({ kind: 'COUNT_FIX', qty: 12, note: 'Was 14. Counted the cupboard' });
  });

  it('records for somebody else: "Ravi lost 1" lowers what he holds and not the cupboard', async () => {
    p.user.findFirst.mockResolvedValue({ id: 'u-ravi' });
    const res = await request(app).post('/api/assets/small/s-1/record').set(...manager()).send({ userId: 'u-ravi', kind: 'LOST', qty: 1, note: 'Left at the venue' });
    expect(res.status).toBe(200);
    expect(p.stockHolding.updateMany.mock.calls[0][0].where).toMatchObject({ userId: 'u-ravi', qty: { gte: 1 } });
    expect(p.stockItem.update).not.toHaveBeenCalled();
    expect(moves()[0]).toMatchObject({ kind: 'LOST', qty: 1, userId: 'u-ravi', byId: 'u-mgr' });
  });

  it('records only for people in this studio; taking needs them active', async () => {
    p.user.findFirst.mockResolvedValue(null);
    const res = await request(app).post('/api/assets/small/s-1/record').set(...manager()).send({ userId: 'u-elsewhere', kind: 'TAKE', qty: 1 });
    expect(res.status).toBe(404);
    expect(p.user.findFirst.mock.calls[0][0].where).toEqual({ id: 'u-elsewhere', organizationId: ORG, active: true });
  });

  it('will not archive a type somebody still holds', async () => {
    p.stockItem.findFirst.mockResolvedValue(ITEM({ holdings: [{ qty: 2, user: { id: 'u-ravi', name: 'Ravi' } }] }));
    const res = await request(app).patch('/api/assets/small/s-1').set(...manager()).send({ archived: true });
    expect(res.status).toBe(409);
    expect(res.body.error).toContain('Ravi 2');
    expect(p.stockItem.update).not.toHaveBeenCalled();
  });
});

/* ─── Reading ───────────────────────────────────────────────────────── */

describe('reading', () => {
  it('anyone sees the counts and who holds how many; an archived one is gone for them', async () => {
    p.stockItem.findMany.mockResolvedValue([ITEM({ onHand: 4, holdings: [{ qty: 2, user: { id: 'u-ravi', name: 'Ravi' } }] })]);
    const list = await request(app).get('/api/assets/small').set(...employee());
    expect(list.status).toBe(200);
    expect(list.body.data[0]).toMatchObject({ onHand: 4, held: 2, low: true, holders: [{ name: 'Ravi', qty: 2 }] });
    expect(p.stockItem.findMany.mock.calls[0][0].where).toEqual({ organizationId: ORG, archivedAt: null });

    p.stockItem.findFirst.mockResolvedValue(ITEM({ archivedAt: new Date() }));
    const one = await request(app).get('/api/assets/small/s-1').set(...employee());
    expect(one.status).toBe(404);
    expect(one.body.error).toBe('This sticker isn’t in Flowzen any more');
  });

  it('My kit lists the small items I hold', async () => {
    p.organization.findUnique.mockResolvedValue({ assetCheckMonths: 0, timezone: 'Asia/Kolkata' });
    p.asset.findMany.mockResolvedValue([]);
    p.assetRequest.findMany.mockResolvedValue([]);
    p.stockHolding.findMany.mockResolvedValue([{ qty: 2, stockItem: { id: 's-1', name: 'SD card 64GB', kind: 'RETURNS', category: 'STORAGE', location: null } }]);
    const res = await request(app).get('/api/assets/mine').set(...employee());
    expect(res.status).toBe(200);
    expect(res.body.smallItems).toEqual([expect.objectContaining({ id: 's-1', name: 'SD card 64GB', qty: 2 })]);
    expect(p.stockHolding.findMany.mock.calls[0][0].where).toMatchObject({ userId: 'u-emp', stockItem: { organizationId: ORG } });
  });
});

/* ─── Offboarding ───────────────────────────────────────────────────── */

describe('switching somebody off', () => {
  it('is refused while they hold small items, and names them', async () => {
    const h = as('u-admin', RolePreset.MANAGEMENT);
    p.user.findFirst.mockResolvedValue({ id: 'u-ravi', organizationId: ORG, name: 'Ravi', active: true, preset: 'EMPLOYEE', permissions: [], departmentId: null, extraDepartments: [] });
    p.userDepartment.findMany.mockResolvedValue([]);
    p.asset.findMany.mockResolvedValue([]);
    p.stockHolding.findMany.mockResolvedValue([{ qty: 2, stockItem: { id: 's-1', name: 'SD card 64GB', kind: 'RETURNS', category: 'STORAGE', location: null } }]);
    const res = await request(app).patch('/api/users/u-ravi').set(...h).send({ active: false });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ASSETS_STILL_HELD');
    expect(res.body.data.smallItems).toEqual([{ id: 's-1', name: 'SD card 64GB', qty: 2 }]);
  });
});

/* ─── The low-stock bell ────────────────────────────────────────────── */

describe('the low-stock bell', () => {
  it('is the asset managers’, and the scanner’s to close', () => {
    expect(RULE_PERMISSION.SMALL_ITEMS_LOW).toBe('asset.manage');
    expect(EXTERNAL_RULES).not.toContain('SMALL_ITEMS_LOW');
  });

  it('one bell per studio naming what is low; nothing once stock is added', async () => {
    p.stockItem.findMany.mockResolvedValue([
      { name: 'AA cells', onHand: 4, warnBelow: 6 },
      { name: 'HDMI cable', onHand: 9, warnBelow: 2 },
      { name: 'SD card 64GB', onHand: 3, warnBelow: 5 },
    ]);
    expect(await lowStockAlerts(ORG)).toEqual([
      expect.objectContaining({
        rule: 'SMALL_ITEMS_LOW',
        severity: 'LOW',
        entityType: 'StockItems',
        entityId: ORG,
        message: '2 small items running low: AA cells (4 left), SD card 64GB (3 left)',
      }),
    ]);
    expect(p.stockItem.findMany.mock.calls[0][0].where).toEqual({ organizationId: ORG, archivedAt: null, warnBelow: { not: null } });

    p.stockItem.findMany.mockResolvedValue([{ name: 'SD card 64GB', onHand: 13, warnBelow: 5 }]);
    expect(await lowStockAlerts(ORG)).toEqual([]);
  });

  it('is evaluated by the scanner, so its resolve pass closes it', async () => {
    for (const m of ['proposal', 'proforma', 'retainer', 'task', 'invoice', 'project', 'user', 'company', 'monthCard', 'asset', 'assetMaintenance', 'assetMovement'])
      p[m].findMany.mockResolvedValue([]);
    p.task.findFirst.mockResolvedValue(null);
    p.task.groupBy.mockResolvedValue([]);
    p.peopleAllocation.groupBy.mockResolvedValue([]);
    p.peopleAllocation.count.mockResolvedValue(0);
    p.organization.findUnique.mockResolvedValue({ timezone: 'Asia/Kolkata', assetCheckMonths: 0 });
    p.stockItem.findMany.mockResolvedValue([{ name: 'SD card 64GB', onHand: 4, warnBelow: 5 }]);
    const low = await evaluateAgencyHealthRules(ORG);
    expect(low.filter((a) => a.rule === 'SMALL_ITEMS_LOW')).toHaveLength(1);

    p.stockItem.findMany.mockResolvedValue([{ name: 'SD card 64GB', onHand: 14, warnBelow: 5 }]);
    expect((await evaluateAgencyHealthRules(ORG)).some((a) => a.rule === 'SMALL_ITEMS_LOW')).toBe(false);
  });
});
