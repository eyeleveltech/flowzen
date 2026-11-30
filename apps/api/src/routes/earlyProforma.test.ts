import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { earlyMonth } from './invoices.js';

/**
 * Next month's proforma, early (2026-11-30): from the 25th, a retainer billed
 * in advance can have next month's proforma raised before the 1st. Raising it
 * opens next month's card — the same card the 1st-of-month roll would open,
 * and which the roll then finds and leaves alone.
 */

const p = prisma as any;
const BOSS = { id: 'usr-boss', preset: RolePreset.MANAGEMENT };
const auth = `Bearer ${signJwt({ userId: BOSS.id, organizationId: 'org-1', email: 'boss@x', preset: BOSS.preset, permissions: [] } as never)}`;
const RETAINER = {
  id: 'ret-1',
  ownerId: 'usr-boss',
  status: 'ACTIVE',
  billing: 'IN_ADVANCE',
  startDate: new Date('2026-06-01'),
  monthlyValue: 125000,
  gstPercent: 18,
  company: { id: 'co-1', name: 'Carlton' },
};

/** 10:00 IST on that day. */
const at = (day: string) => vi.setSystemTime(new Date(`${day}T04:30:00Z`));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at('2026-11-30');
  p.user.findUnique.mockResolvedValue({ ...BOSS, organizationId: 'org-1', name: 'Akmal', email: 'boss@x', permissions: [], active: true, sessionsValidFrom: null });
  p.organization.findUnique.mockResolvedValue({ timezone: 'Asia/Kolkata', fyStartMonth: 4 });
  p.proforma.findMany.mockResolvedValue([]);
  p.monthCard.findMany.mockResolvedValue([]);
  p.retainer.findFirst.mockResolvedValue(RETAINER);
  p.retainer.findMany.mockResolvedValue([RETAINER]);
  p.monthCard.findUnique.mockResolvedValue(null);
  p.monthCard.create.mockResolvedValue({ id: 'mc-dec' });
  p.activity.create.mockResolvedValue({});
  // The default project the roll gives every new month.
  p.retainerProject.findFirst.mockResolvedValue({ id: 'rp-default' });
});
afterEach(() => vi.useRealTimers());

const open = () => request(app).post('/api/invoices/retainer-billing/early').set('Authorization', auth).send({ retainerId: 'ret-1' });

describe('earlyMonth', () => {
  it('is next month from the 25th, nothing before', () => {
    expect(earlyMonth('2026-11-24')).toBeNull();
    expect(earlyMonth('2026-11-25')).toBe('2026-12');
    expect(earlyMonth('2026-11-30')).toBe('2026-12');
    // December rolls into January of the next year.
    expect(earlyMonth('2026-12-28')).toBe('2027-01');
  });
});

describe('opening next month early', () => {
  it('opens next month’s card, with its fee, and says who did', async () => {
    const res = await open();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ monthCardId: 'mc-dec', month: '2026-12' });
    expect(p.monthCard.create.mock.calls[0][0].data).toEqual({ retainerId: 'ret-1', month: '2026-12', revenue: 125000, status: 'OPEN' });
    expect(p.activity.create.mock.calls[0][0].data).toMatchObject({ verb: 'month_card_opened_early', actorId: 'usr-boss', entityId: 'mc-dec' });
  });

  it('asked twice, returns the card already there', async () => {
    p.monthCard.findUnique.mockResolvedValue({ id: 'mc-dec-already' });
    const res = await open();
    expect(res.body.monthCardId).toBe('mc-dec-already');
    expect(p.monthCard.create).not.toHaveBeenCalled();
  });

  it('not before the 25th', async () => {
    at('2026-11-24');
    const res = await open();
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/from the 25th/);
    expect(p.monthCard.create).not.toHaveBeenCalled();
  });

  it('only for a running retainer billed in advance, with a fee, started by then', async () => {
    for (const over of [
      { status: 'STOPPED' },
      { billing: 'IN_ARREARS' },
      { monthlyValue: 0 },
      { startDate: new Date('2027-01-01') },
    ]) {
      p.retainer.findFirst.mockResolvedValueOnce({ ...RETAINER, ...over });
      expect((await open()).status).toBe(400);
    }
    expect(p.monthCard.create).not.toHaveBeenCalled();
  });

  it('needs money figures, like the rest of billing', async () => {
    const bd = `Bearer ${signJwt({ userId: 'usr-bd', organizationId: 'org-1', email: 'bd@x', preset: RolePreset.EMPLOYEE, permissions: ['work.own'] } as never)}`;
    p.user.findUnique.mockResolvedValue({ id: 'usr-bd', organizationId: 'org-1', preset: RolePreset.EMPLOYEE, permissions: ['work.own'], active: true, sessionsValidFrom: null });
    const res = await request(app).post('/api/invoices/retainer-billing/early').set('Authorization', bd).send({ retainerId: 'ret-1' });
    expect(res.status).toBe(403);
  });
});

describe('the billing board', () => {
  it('from the 25th offers next month for in-advance retainers with no card yet, and lists the ones opened', async () => {
    const res = await request(app).get('/api/invoices/retainer-billing').set('Authorization', auth);
    expect(res.status).toBe(200);
    expect(res.body.canRaiseEarly).toEqual([
      { retainerId: 'ret-1', month: '2026-12', companyId: 'co-1', companyName: 'Carlton', fee: 125000, gstPercent: 18 },
    ]);
    expect(p.retainer.findMany.mock.calls[0][0].where).toMatchObject({
      status: 'ACTIVE',
      billing: 'IN_ADVANCE',
      monthCards: { none: { month: '2026-12' } },
    });
    // A December card already opened early is on November's board.
    expect(p.monthCard.findMany.mock.calls[0][0].where.OR).toContainEqual({ month: '2026-12', retainer: { billing: 'IN_ADVANCE' } });
  });

  it('a month opened early shows as ahead, its proforma still to raise', async () => {
    p.monthCard.findMany.mockResolvedValue([
      {
        id: 'mc-dec',
        month: '2026-12',
        status: 'OPEN',
        revenue: 125000,
        invoiceId: null,
        invoice: null,
        retainer: { id: 'ret-1', billing: 'IN_ADVANCE', gstPercent: 18, status: 'ACTIVE', company: { id: 'co-1', name: 'Carlton' } },
      },
    ]);
    p.retainer.findMany.mockResolvedValue([]);
    const res = await request(app).get('/api/invoices/retainer-billing').set('Authorization', auth);
    expect(res.body.rows[0]).toMatchObject({ monthCardId: 'mc-dec', ahead: true, earlier: false, step: 'PROFORMA' });
  });

  it('before the 25th offers nothing early', async () => {
    at('2026-11-20');
    const res = await request(app).get('/api/invoices/retainer-billing').set('Authorization', auth);
    expect(res.body.canRaiseEarly).toEqual([]);
    expect(p.retainer.findMany).not.toHaveBeenCalled();
    expect(JSON.stringify(p.monthCard.findMany.mock.calls[0][0].where)).not.toContain('2026-12');
  });
});
