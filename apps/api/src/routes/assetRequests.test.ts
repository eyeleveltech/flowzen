import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { EXTERNAL_RULES } from '../services/alertRules.js';
import { RULE_PERMISSION, alertClausesFor } from './notifications.js';
import { firstWorkingDay, stockCheckAlerts, stockCheckStart } from '../services/assetRequests.js';
import { DEFAULT_WORK_CALENDAR } from '../utils/workCalendar.js';
import * as actions from '../services/assetActions.js';

/**
 * People report the company kit they hold (assets self-service plan).
 *
 * The shared asset actions are spied on, not replaced in spirit: every answer
 * must run through the register's own create / assign / transfer / return /
 * repair, so the custody rules live in one place.
 */

vi.mock('../services/assetActions.js', async (orig) => {
  const real = await orig<typeof import('../services/assetActions.js')>();
  return {
    ...real,
    createAsset: vi.fn(async () => ({ created: { id: 'a-new', tag: 'EL/LAP/009' }, warnings: [] })),
    assignAsset: vi.fn(async () => ({ asset: { id: 'a-1' }, movement: {} })),
    transferAsset: vi.fn(async () => ({ asset: { id: 'a-1' }, movement: {} })),
    returnAssetIn: vi.fn(async () => ({ asset: { id: 'a-1', status: 'IN_STOCK' }, movement: {} })),
    openMaintenance: vi.fn(async () => ({ id: 'm-1' })),
  };
});
vi.mock('../workers/scanner.cron.js', async (orig) => ({ ...(await orig<object>()), runScannerTick: vi.fn(async () => 'ran') }));

const p = prisma as any;
const ORG = 'org-1';

const as = (id: string, preset: RolePreset, permissions: string[] = []) => {
  p.user.findUnique.mockResolvedValue({ id, organizationId: ORG, name: id, email: `${id}@x`, preset, permissions, active: true, sessionsValidFrom: null });
  return ['Authorization', `Bearer ${signJwt({ userId: id, organizationId: ORG, email: `${id}@x`, preset, permissions })}`] as const;
};
const employee = () => as('u-emp', RolePreset.EMPLOYEE);
const manager = () => as('u-mgr', RolePreset.HEAD, ['asset.manage']);

const REQUEST = (over: Record<string, unknown> = {}) => ({
  id: 'r-1',
  organizationId: ORG,
  kind: 'NEW_KIT',
  status: 'OPEN',
  userId: 'u-emp',
  assetId: null,
  name: 'MacBook Pro 14',
  category: 'LAPTOP',
  make: 'Apple',
  model: 'MacBook Pro 14',
  serialNumber: 'C02XYZ',
  condition: null,
  photoUrl: null,
  problem: null,
  note: null,
  reply: null,
  handledById: null,
  handledAt: null,
  createdAt: new Date('2026-12-01T05:00:00Z'),
  user: { id: 'u-emp', name: 'Ramya' },
  handledBy: null,
  asset: null,
  ...over,
});

beforeEach(() => {
  vi.mocked(actions.createAsset).mockClear();
  vi.mocked(actions.assignAsset).mockClear();
  vi.mocked(actions.transferAsset).mockClear();
  vi.mocked(actions.returnAssetIn).mockClear();
  vi.mocked(actions.openMaintenance).mockClear();
  // Stock checks off unless a test turns them on.
  p.organization.findUnique.mockResolvedValue({ assetCheckMonths: 0, timezone: 'Asia/Kolkata', financialYearStart: 4 });
  p.assetRequest.count.mockResolvedValue(0);
  p.alert.findFirst.mockResolvedValue(null);
  p.assetRequest.update.mockImplementation(async ({ data }: any) => ({ ...REQUEST(), ...data }));
  p.assetRequest.create.mockImplementation(async ({ data }: any) => ({ ...REQUEST(), ...data, id: 'r-new' }));
});

/* ─── Reporting ──────────────────────────────────────────────────────── */

describe('POST /api/assets/requests', () => {
  it('takes a new-kit report with the basics, off the register, and tells the managers', async () => {
    p.assetRequest.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1); // mine, then the org's open
    const res = await request(app)
      .post('/api/assets/requests')
      .set(...employee())
      .send({ kind: 'NEW_KIT', name: 'MacBook Pro 14', category: 'LAPTOP', serialNumber: 'C02XYZ' });
    expect(res.status).toBe(201);
    expect(p.assetRequest.create.mock.calls[0][0].data).toMatchObject({ organizationId: ORG, userId: 'u-emp', kind: 'NEW_KIT', name: 'MacBook Pro 14', serialNumber: 'C02XYZ', assetId: null });
    expect(p.asset.create).not.toHaveBeenCalled();
    expect(p.alert.create.mock.calls[0][0].data).toMatchObject({ rule: 'ASSET_REQUESTS_OPEN', message: '1 asset request waiting', entityId: ORG });
  });

  it('needs a name and a category, and takes no money fields', async () => {
    const res = await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'NEW_KIT', name: 'Laptop' });
    expect(res.status).toBe(400);
    await request(app)
      .post('/api/assets/requests')
      .set(...employee())
      .send({ kind: 'NEW_KIT', name: 'Laptop', category: 'LAPTOP', purchasePrice: 90000 });
    expect(p.assetRequest.create.mock.calls[0][0].data.purchasePrice).toBeUndefined();
  });

  it('caps names and notes', async () => {
    const res = await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'NEW_KIT', name: 'x'.repeat(121), category: 'LAPTOP' });
    expect(res.status).toBe(400);
  });

  it('refuses a 21st open request', async () => {
    p.assetRequest.count.mockResolvedValueOnce(20);
    const res = await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'NEW_KIT', name: 'Mouse', category: 'OTHER' });
    expect(res.status).toBe(429);
    expect(p.assetRequest.create).not.toHaveBeenCalled();
  });

  it('only lets a person report on kit they hold now', async () => {
    p.asset.findFirst.mockResolvedValue(null); // held by somebody else, or another organisation's
    const res = await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'PROBLEM', assetId: 'a-theirs', problem: 'DAMAGED', note: 'Cracked' });
    expect(res.status).toBe(403);
    expect(p.asset.findFirst.mock.calls[0][0].where).toMatchObject({ id: 'a-theirs', organizationId: ORG, currentHolderId: 'u-emp' });
    expect(p.assetRequest.create).not.toHaveBeenCalled();
  });

  it('takes a problem on their own kit, with a note, and logs it on the asset', async () => {
    p.asset.findFirst.mockResolvedValue({ id: 'a-1', tag: 'EL/LAP/004', name: 'MacBook Pro' });
    p.assetRequest.findFirst.mockResolvedValue(null);
    const noNote = await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'PROBLEM', assetId: 'a-1', problem: 'DAMAGED', note: '' });
    expect(noNote.status).toBe(400);
    const res = await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'PROBLEM', assetId: 'a-1', problem: 'NOT_WORKING', note: 'Will not boot' });
    expect(res.status).toBe(201);
    expect(p.activity.create.mock.calls.at(-1)[0].data).toMatchObject({ entityType: 'Asset', entityId: 'a-1', verb: 'asset.problem_reported' });
  });
});

/* ─── Who may answer ─────────────────────────────────────────────────── */

describe('the manager endpoints', () => {
  it('are closed to an employee', async () => {
    const h = employee();
    expect((await request(app).get('/api/assets/requests').set(...h)).status).toBe(403);
    expect((await request(app).post('/api/assets/requests/r-1/accept').set(...h).send({ linkAssetId: 'a-1' })).status).toBe(403);
    expect((await request(app).post('/api/assets/requests/r-1/refuse').set(...h).send({ reply: 'No' })).status).toBe(403);
    expect((await request(app).post('/api/assets/requests/r-1/done').set(...h).send({})).status).toBe(403);
    expect((await request(app).patch('/api/assets/check-settings').set(...h).send({ months: 0 })).status).toBe(403);
  });

  it('show an employee only their own requests', async () => {
    p.asset.findMany.mockResolvedValue([]);
    p.assetRequest.findMany.mockResolvedValue([]);
    const res = await request(app).get('/api/assets/mine').set(...employee());
    expect(res.status).toBe(200);
    expect(p.assetRequest.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: ORG, userId: 'u-emp' });
    expect(p.asset.findMany.mock.calls[0][0].where).toMatchObject({ organizationId: ORG, currentHolderId: 'u-emp' });
  });

  it('never answer another organisation’s request', async () => {
    p.assetRequest.findFirst.mockResolvedValue(null);
    const res = await request(app).post('/api/assets/requests/r-elsewhere/refuse').set(...manager()).send({ reply: 'Not ours' });
    expect(res.status).toBe(404);
    expect(p.assetRequest.findFirst.mock.calls[0][0].where).toEqual({ id: 'r-elsewhere', organizationId: ORG });
  });
});

/* ─── Accepting a new-kit report ─────────────────────────────────────── */

describe('POST /api/assets/requests/:id/accept', () => {
  it('lists the register match by serial first', async () => {
    p.assetRequest.findMany.mockResolvedValue([REQUEST()]);
    p.asset.findMany.mockResolvedValueOnce([{ id: 'a-4', tag: 'EL/LAP/004', name: 'MacBook Pro', serialNumber: 'C02XYZ', currentHolder: null }]).mockResolvedValue([]);
    const res = await request(app).get('/api/assets/requests').set(...manager());
    expect(res.status).toBe(200);
    expect(res.body.data[0].matches[0]).toMatchObject({ reason: 'serial', asset: { tag: 'EL/LAP/004' } });
  });

  it('links to an asset in the cupboard: assigned to the person through the normal hand-over, and the bell settles', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    p.asset.findFirst.mockResolvedValue({ id: 'a-4', tag: 'EL/LAP/004', currentHolderId: null });
    p.assetMovement.findFirst.mockResolvedValue(null);
    p.assetRequest.count.mockResolvedValue(0);
    p.alert.findFirst.mockResolvedValue({ id: 'al-1', message: '1 asset request waiting' });
    const res = await request(app).post('/api/assets/requests/r-1/accept').set(...manager()).send({ linkAssetId: 'a-4' });
    expect(res.status).toBe(200);
    expect(actions.assignAsset).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG, actorId: 'u-mgr', assetId: 'a-4', userId: 'u-emp' }));
    expect(actions.transferAsset).not.toHaveBeenCalled();
    expect(p.assetRequest.update.mock.calls[0][0].data).toMatchObject({ status: 'DONE', assetId: 'a-4', handledById: 'u-mgr' });
    // None open now: the managers' bell resolves.
    expect(p.alert.updateMany.mock.calls[0][0]).toMatchObject({ where: { rule: 'ASSET_REQUESTS_OPEN', resolvedAt: null }, data: { resolvedAt: expect.any(Date) } });
  });

  it('links to an asset out with somebody else: handed across through the transfer', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    p.asset.findFirst.mockResolvedValue({ id: 'a-4', tag: 'EL/LAP/004', currentHolderId: 'u-other' });
    p.assetMovement.findFirst.mockResolvedValue({ id: 'mv-1', userId: 'u-other' });
    await request(app).post('/api/assets/requests/r-1/accept').set(...manager()).send({ linkAssetId: 'a-4' });
    expect(actions.transferAsset).toHaveBeenCalledWith(expect.objectContaining({ assetId: 'a-4', userId: 'u-emp' }));
    expect(actions.assignAsset).not.toHaveBeenCalled();
  });

  it('links to an asset already with them: nothing moves', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    p.asset.findFirst.mockResolvedValue({ id: 'a-4', tag: 'EL/LAP/004', currentHolderId: 'u-emp' });
    await request(app).post('/api/assets/requests/r-1/accept').set(...manager()).send({ linkAssetId: 'a-4' });
    expect(actions.assignAsset).not.toHaveBeenCalled();
    expect(actions.transferAsset).not.toHaveBeenCalled();
  });

  it('adds it as new with the register’s create, then assigns it to the person', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    const create = { name: 'MacBook Pro 14', category: 'LAPTOP', purchasePrice: 180000, purchasedAt: '2026-06-01', serialNumber: 'C02XYZ' };
    const res = await request(app).post('/api/assets/requests/r-1/accept').set(...manager()).send({ create });
    expect(res.status).toBe(200);
    expect(actions.createAsset).toHaveBeenCalledWith(ORG, 'u-mgr', expect.objectContaining({ name: 'MacBook Pro 14', purchasePrice: 180000 }));
    expect(actions.assignAsset).toHaveBeenCalledWith(expect.objectContaining({ assetId: 'a-new', userId: 'u-emp' }));
  });

  it('adds one without a price or date: ₹0, and the date is left to the create (today)', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    const res = await request(app).post('/api/assets/requests/r-1/accept').set(...manager()).send({ create: { name: 'X', category: 'LAPTOP' } });
    expect(res.status).toBe(200);
    expect(actions.createAsset).toHaveBeenCalledWith(ORG, 'u-mgr', expect.objectContaining({ name: 'X', purchasePrice: 0 }));
  });

  it('still refuses one without a name (the normal create rules)', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    const res = await request(app).post('/api/assets/requests/r-1/accept').set(...manager()).send({ create: { name: '', category: 'LAPTOP' } });
    expect(res.status).toBe(400);
    expect(actions.createAsset).not.toHaveBeenCalled();
  });
});

/* ─── Refusing ───────────────────────────────────────────────────────── */

describe('POST /api/assets/requests/:id/refuse', () => {
  it('gives the person one bell with the reason, and logs it on them', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    const res = await request(app).post('/api/assets/requests/r-1/refuse').set(...manager()).send({ reply: "That's your own laptop" });
    expect(res.status).toBe(200);
    const bells = p.alert.create.mock.calls.map((c: any) => c[0].data).filter((d: any) => d.rule === 'ASSET_REQUEST_ANSWERED');
    expect(bells).toHaveLength(1);
    expect(bells[0]).toMatchObject({ entityType: 'AssetRequestReply', entityId: 'u-emp' });
    expect(bells[0].message).toContain("That's your own laptop");
    expect(p.activity.create.mock.calls.at(-1)[0].data).toMatchObject({ entityType: 'User', entityId: 'u-emp', verb: 'asset.kit_refused' });
  });

  it('needs a reason, and not twice', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST());
    expect((await request(app).post('/api/assets/requests/r-1/refuse').set(...manager()).send({ reply: '' })).status).toBe(400);
    p.assetRequest.findFirst.mockResolvedValue(REQUEST({ status: 'REFUSED' }));
    expect((await request(app).post('/api/assets/requests/r-1/refuse').set(...manager()).send({ reply: 'Again' })).status).toBe(409);
  });
});

/* ─── Returns and problems through the shared actions ───────────────── */

describe('POST /api/assets/requests/:id/done', () => {
  const asset = { id: 'a-1', tag: 'EL/LAP/004', name: 'MacBook Pro', status: 'ASSIGNED', currentHolder: { id: 'u-emp', name: 'Ramya' } };

  it('a hand-back runs the register’s return with the condition, and tells the person', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST({ kind: 'RETURN', assetId: 'a-1', asset }));
    p.asset.findFirst.mockResolvedValue({ currentHolderId: 'u-emp' });
    const res = await request(app).post('/api/assets/requests/r-1/done').set(...manager()).send({ conditionIn: 'FAIR' });
    expect(res.status).toBe(200);
    expect(actions.returnAssetIn).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG, assetId: 'a-1', conditionIn: 'FAIR' }));
    const bell = p.alert.create.mock.calls.map((c: any) => c[0].data).find((d: any) => d.rule === 'ASSET_REQUEST_ANSWERED');
    expect(bell.message).toContain('is back');
  });

  it('"Not received" leaves it with the person, and tells them', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST({ kind: 'RETURN', assetId: 'a-1', asset }));
    const res = await request(app).post('/api/assets/requests/r-1/refuse').set(...manager()).send({ reply: 'Not in the cupboard' });
    expect(res.status).toBe(200);
    expect(actions.returnAssetIn).not.toHaveBeenCalled();
    const bell = p.alert.create.mock.calls.map((c: any) => c[0].data).find((d: any) => d.rule === 'ASSET_REQUEST_ANSWERED');
    expect(bell.message).toContain('still with you');
  });

  it('a problem sent for repair is checked in first, then the repair opens', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST({ kind: 'PROBLEM', problem: 'DAMAGED', note: 'Cracked hinge', assetId: 'a-1', asset }));
    p.assetMovement.findFirst.mockResolvedValue({ id: 'mv-1' }); // still out with the person
    const res = await request(app).post('/api/assets/requests/r-1/done').set(...manager()).send({ openRepair: true, vendor: 'iFix' });
    expect(res.status).toBe(200);
    expect(actions.returnAssetIn).toHaveBeenCalledWith(expect.objectContaining({ assetId: 'a-1', conditionIn: 'DAMAGED' }));
    expect(actions.openMaintenance).toHaveBeenCalledWith(ORG, 'u-mgr', 'a-1', expect.objectContaining({ kind: 'REPAIR', vendor: 'iFix' }));
    expect(vi.mocked(actions.returnAssetIn).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(actions.openMaintenance).mock.invocationCallOrder[0]);
  });

  it('a problem with no action needed changes nothing on the asset', async () => {
    p.assetRequest.findFirst.mockResolvedValue(REQUEST({ kind: 'PROBLEM', problem: 'NOT_WORKING', assetId: 'a-1', asset }));
    const res = await request(app).post('/api/assets/requests/r-1/done').set(...manager()).send({});
    expect(res.status).toBe(200);
    expect(actions.openMaintenance).not.toHaveBeenCalled();
    expect(actions.returnAssetIn).not.toHaveBeenCalled();
    expect(p.asset.update).not.toHaveBeenCalled();
    expect(p.assetRequest.update.mock.calls[0][0].data.reply).toBe('No action needed');
  });
});

/* ─── The stock check ────────────────────────────────────────────────── */

describe('the stock check', () => {
  const MON_FRI = { ...DEFAULT_WORK_CALENDAR, workingDays: [1, 2, 3, 4, 5] };

  it('runs every N months from the first working day, in the studio’s calendar', () => {
    // 1 Feb 2026 is a Sunday: February's check starts Monday the 2nd.
    expect(firstWorkingDay('2026-02', DEFAULT_WORK_CALENDAR)).toBe('2026-02-02');
    // Every 3 months: January, April, July, October.
    expect(stockCheckStart('2026-12-01', 3, DEFAULT_WORK_CALENDAR)).toBe('2026-10-01');
    expect(stockCheckStart('2026-10-15', 3, DEFAULT_WORK_CALENDAR)).toBe('2026-10-01');
    // 1 Aug 2026 is a Saturday, off for a Mon–Fri studio: until Monday the 3rd, July's check is still the current one.
    expect(stockCheckStart('2026-08-01', 1, MON_FRI)).toBe('2026-07-01');
    expect(stockCheckStart('2026-08-03', 1, MON_FRI)).toBe('2026-08-03');
    // 0 turns it off.
    expect(stockCheckStart('2026-12-01', 0, DEFAULT_WORK_CALENDAR)).toBeNull();
  });

  it('gives each holder with kit to tick one bell, and nobody else', async () => {
    p.organization.findUnique.mockResolvedValue({ assetCheckMonths: 3, timezone: 'Asia/Kolkata', financialYearStart: 4, workingHoursStart: '10:00', workingHoursEnd: '19:00', workingDays: [1, 2, 3, 4, 5, 6], holidays: [] });
    p.asset.findMany.mockResolvedValue([
      { id: 'a-1', currentHolderId: 'u-emp' },
      { id: 'a-2', currentHolderId: 'u-emp' },
      { id: 'a-3', currentHolderId: 'u-other' },
    ]);
    const alerts = await stockCheckAlerts(ORG, new Date('2026-12-01T05:00:00Z'));
    expect(alerts).toEqual([
      expect.objectContaining({ rule: 'ASSET_STOCK_CHECK', entityType: 'AssetCheck', entityId: 'u-emp', message: 'Check the kit you hold — 2 items' }),
      expect.objectContaining({ entityId: 'u-other', message: 'Check the kit you hold — 1 item' }),
    ]);
    // Only kit held since before the check, unticked, and not reported "not with me".
    const where = p.asset.findMany.mock.calls[0][0].where;
    expect(where.organizationId).toBe(ORG);
    expect(where.movements.some).toMatchObject({ returnedAt: null, kind: 'CUSTODY' });
    expect(where.requests).toEqual({ none: { kind: 'NOT_WITH_ME', status: 'OPEN' } });
  });

  it('raises nothing when the check is off', async () => {
    expect(await stockCheckAlerts(ORG)).toEqual([]);
    expect(p.asset.findMany).not.toHaveBeenCalled();
  });

  it('"Still with me": the holder only, while a check is open, and the bell closes when all are ticked', async () => {
    p.asset.findFirst.mockResolvedValue(null);
    expect((await request(app).post('/api/assets/a-theirs/still-with-me').set(...employee())).status).toBe(403);

    p.asset.findFirst.mockResolvedValue({ id: 'a-1', tag: 'EL/LAP/004', name: 'MacBook Pro' });
    expect((await request(app).post('/api/assets/a-1/still-with-me').set(...employee())).status).toBe(409); // checks are off

    p.organization.findUnique.mockResolvedValue({ assetCheckMonths: 3, timezone: 'Asia/Kolkata', financialYearStart: 4, workingDays: [1, 2, 3, 4, 5, 6], holidays: [] });
    p.asset.findMany.mockResolvedValue([]); // nothing left to tick
    const res = await request(app).post('/api/assets/a-1/still-with-me').set(...employee());
    expect(res.status).toBe(200);
    expect(p.asset.update.mock.calls[0][0]).toMatchObject({ where: { id: 'a-1' }, data: { lastConfirmedById: 'u-emp', lastConfirmedAt: expect.any(Date) } });
    expect(p.alert.updateMany.mock.calls.at(-1)[0]).toMatchObject({
      where: { rule: 'ASSET_STOCK_CHECK', entityType: 'AssetCheck', entityId: 'u-emp', resolvedAt: null },
    });
  });

  it('"Not with me" makes a request with a note', async () => {
    p.asset.findFirst.mockResolvedValue({ id: 'a-1', tag: 'EL/LAP/004', name: 'MacBook Pro' });
    p.assetRequest.findFirst.mockResolvedValue(null);
    expect((await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'NOT_WITH_ME', assetId: 'a-1', note: '' })).status).toBe(400);
    const res = await request(app).post('/api/assets/requests').set(...employee()).send({ kind: 'NOT_WITH_ME', assetId: 'a-1', note: 'Gave it to Priya' });
    expect(res.status).toBe(201);
    expect(p.assetRequest.create.mock.calls[0][0].data).toMatchObject({ kind: 'NOT_WITH_ME', assetId: 'a-1' });
  });

  it('0 months turns it off, and only Management or asset.manage may change it', async () => {
    const res = await request(app).patch('/api/assets/check-settings').set(...manager()).send({ months: 0 });
    expect(res.status).toBe(200);
    expect(p.organization.update.mock.calls[0][0]).toMatchObject({ where: { id: ORG }, data: { assetCheckMonths: 0 } });
  });
});

/* ─── The bells' plumbing ────────────────────────────────────────────── */

describe('the bells', () => {
  it('keeps the request bells out of the scanner’s resolve pass, and the stock check in it', () => {
    expect(EXTERNAL_RULES).toEqual(expect.arrayContaining(['ASSET_REQUESTS_OPEN', 'ASSET_REQUEST_ANSWERED']));
    expect(EXTERNAL_RULES).not.toContain('ASSET_STOCK_CHECK');
  });

  it('tells only asset.manage about waiting requests, and each person about their own kit', async () => {
    expect(RULE_PERMISSION.ASSET_REQUESTS_OPEN).toBe('asset.manage');
    expect(RULE_PERMISSION).not.toHaveProperty('ASSET_STOCK_CHECK');
    expect(RULE_PERMISSION).not.toHaveProperty('ASSET_REQUEST_ANSWERED');
    p.internalProject.findMany.mockResolvedValue([]);
    p.retainer.findMany.mockResolvedValue([]);
    p.task.findMany.mockResolvedValue([]);
    const clauses = await alertClausesFor({ userId: 'u-emp', organizationId: ORG, preset: 'EMPLOYEE', permissions: ['work.own'] } as any);
    const text = JSON.stringify(clauses);
    expect(text).not.toContain('ASSET_REQUESTS_OPEN');
    expect(clauses).toContainEqual({
      rule: { in: ['ASSET_STOCK_CHECK', 'ASSET_REQUEST_ANSWERED'] },
      entityType: { in: ['AssetCheck', 'AssetRequestReply'] },
      entityId: 'u-emp',
    });
  });
});
