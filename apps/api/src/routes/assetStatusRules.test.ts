import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';

/**
 * Kit moves only between states that make sense.
 *
 *  · In for repair could be assigned or checked out, so it was "with somebody"
 *    while its repair was open — and closing the repair put it "in stock".
 *  · A retired, sold or lost item could be sent for repair, which moved it
 *    back to In repair, and closing that put it back in stock.
 *  · A repair could be closed twice, the second time moving the item to In
 *    stock from wherever it had got to since.
 */
const p = prisma as any;
const ME = { id: 'usr-ops', organizationId: 'org-1', name: 'Ops', email: 'ops@x', preset: RolePreset.MANAGEMENT, permissions: [], active: true, sessionsValidFrom: null };
const auth = ['Authorization', `Bearer ${signJwt({ userId: ME.id, organizationId: 'org-1', email: ME.email, preset: ME.preset, permissions: ['asset.manage'] } as never)}`] as const;
const asset = (status: string) => ({ id: 'as-1', organizationId: 'org-1', tag: 'CAM-01', name: 'Camera', status, deletedAt: null, currentHolderId: null });

beforeEach(() => {
  p.user.findUnique.mockResolvedValue(ME);
  p.user.findFirst.mockResolvedValue({ id: 'usr-ravi', organizationId: 'org-1', active: true });
  p.$transaction.mockImplementation(async (fn: any) => fn(p));
  p.$queryRaw.mockResolvedValue([]);
  p.assetMovement.findFirst.mockResolvedValue(null);
  p.activity.create.mockResolvedValue({});
});

describe('in for repair', () => {
  it.each(['assign', 'checkout'])('cannot be handed out (%s)', async (action) => {
    p.asset.findFirst.mockResolvedValue(asset('IN_REPAIR'));
    const res = await request(app)
      .post(`/api/assets/as-1/${action}`)
      .set(...auth)
      .send({ userId: 'usr-ravi', dueAt: '2026-11-20' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/in for repair/);
    expect(p.assetMovement.create).not.toHaveBeenCalled();
  });
});

describe('sending for repair', () => {
  it.each(['RETIRED', 'SOLD', 'LOST'])('is refused for a %s item', async (status) => {
    p.asset.findFirst.mockResolvedValue(asset(status));
    const res = await request(app).post('/api/assets/as-1/maintenance').set(...auth).send({ kind: 'REPAIR' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/Reinstate it first/);
    expect(p.assetMaintenance.create).not.toHaveBeenCalled();
  });
});

describe('back from repair', () => {
  const record = (over: Record<string, unknown> = {}) => ({
    id: 'm-1',
    assetId: 'as-1',
    returnedAt: null,
    amount: null,
    notes: null,
    asset: { tag: 'CAM-01', status: 'IN_REPAIR' },
    ...over,
  });
  const close = () => request(app).patch('/api/assets/as-1/maintenance/m-1').set(...auth).send({ condition: 'GOOD' });

  beforeEach(() => {
    p.assetMaintenance.update.mockResolvedValue({ id: 'm-1' });
    p.asset.update.mockResolvedValue({});
  });

  it('puts it back in stock once its last open repair is closed', async () => {
    p.assetMaintenance.findFirst.mockResolvedValue(record());
    p.assetMaintenance.count.mockResolvedValue(0);
    expect((await close()).status).toBe(200);
    expect(p.asset.update.mock.calls[0][0].data).toEqual({ condition: 'GOOD', status: 'IN_STOCK' });
  });

  it('is refused the second time', async () => {
    p.assetMaintenance.findFirst.mockResolvedValue(record({ returnedAt: new Date() }));
    const res = await close();
    expect(res.status).toBe(409);
    expect(p.asset.update).not.toHaveBeenCalled();
  });

  it('leaves a retired item retired', async () => {
    p.assetMaintenance.findFirst.mockResolvedValue(record({ asset: { tag: 'CAM-01', status: 'RETIRED' } }));
    p.assetMaintenance.count.mockResolvedValue(0);
    await close();
    expect(p.asset.update.mock.calls[0][0].data).toEqual({ condition: 'GOOD' });
  });

  it('stays in repair while another repair on it is open', async () => {
    p.assetMaintenance.findFirst.mockResolvedValue(record());
    p.assetMaintenance.count.mockResolvedValue(1);
    await close();
    expect(p.asset.update.mock.calls[0][0].data).toEqual({ condition: 'GOOD' });
  });
});
