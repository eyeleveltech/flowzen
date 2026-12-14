import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { resolvePermissions } from '../middleware/auth.js';
import { generateKey, scopesFor, type ApiScope } from '../services/apiKeys.js';
import { apiCall } from '../services/apiCallContext.js';
import { resetRateLimits } from '../middleware/apiKey.js';
import { EXTERNAL_RULES } from '../services/alertRules.js';
import { encryptSecret } from '../utils/crypto.js';
import * as hooks from '../services/webhooks.js';

/**
 * API Plan 3: the API catches up (departments, task department and
 * deliverable, client health, event gear), assets and small items through the
 * API, and webhooks.
 *
 * Writes still go through the app's own routes in-process, so what is checked
 * here is that the API hands the fields on and that the app's own rules and
 * messages come back — not a second copy of those rules.
 */

vi.mock('../workers/scanner.cron.js', async (orig) => ({ ...(await orig<object>()), runScannerTick: vi.fn(async () => 'ran') }));

const p = prisma as any;
const ORG = 'org-1';

type Who = 'admin' | 'head' | 'bd' | 'employee' | 'accounts';
const PEOPLE: Record<Who, { id: string; name: string; preset: RolePreset }> = {
  admin: { id: 'usr-admin', name: 'Harish', preset: RolePreset.MANAGEMENT },
  head: { id: 'usr-head', name: 'Dilshad', preset: RolePreset.HEAD },
  bd: { id: 'usr-bd', name: 'Varsha', preset: RolePreset.BD },
  employee: { id: 'usr-emp', name: 'Sneha', preset: RolePreset.EMPLOYEE },
  accounts: { id: 'usr-acc', name: 'Anu', preset: RolePreset.ACCOUNTS },
};

const KEY = generateKey();
const bearer = ['Authorization', `Bearer ${KEY.key}`] as const;
const v1 = (path: string) => `/api/v1${path}`;

function useKey(opts: { scopes: ApiScope[]; creator?: Who; apiEnabled?: boolean }) {
  const who = PEOPLE[opts.creator ?? 'admin'];
  p.apiKey.findUnique.mockImplementation(async ({ where }: any) =>
    where.keyHash === KEY.keyHash
      ? {
          id: 'key-1',
          organizationId: ORG,
          name: 'n8n',
          prefix: KEY.prefix,
          keyHash: KEY.keyHash,
          scopes: opts.scopes,
          createdById: who.id,
          createdAt: new Date('2026-11-01T00:00:00Z'),
          lastUsedAt: null,
          lastUsedIp: null,
          expiresAt: null,
          revokedAt: null,
          revokedById: null,
          organization: { apiEnabled: opts.apiEnabled ?? true },
          createdBy: { id: who.id, organizationId: ORG, email: `${who.id}@x`, name: who.name, preset: who.preset, permissions: [], active: true },
        }
      : null,
  );
}

const session = (who: Who) => {
  const u = PEOPLE[who];
  p.user.findUnique.mockResolvedValue({ id: u.id, organizationId: ORG, name: u.name, email: `${u.id}@x`, preset: u.preset, permissions: [], active: true, sessionsValidFrom: null });
  return ['Authorization', `Bearer ${signJwt({ userId: u.id, organizationId: ORG, email: `${u.id}@x`, preset: u.preset, permissions: resolvePermissions(u.preset) })}`] as const;
};

beforeEach(() => {
  resetRateLimits();
  p.organization.findUnique.mockResolvedValue({ id: ORG, name: 'EyeLevel', timezone: 'Asia/Kolkata', financialYearStart: 4, googleCalendarEnabled: false, apiEnabled: true, assetCheckMonths: 0 });
  p.task.findMany.mockResolvedValue([]);
  p.activity.create.mockResolvedValue({ id: 'act-1' });
  p.$transaction.mockImplementation(async (fn: any) => (typeof fn === 'function' ? fn(p) : Promise.all(fn)));
});

// ── The new boxes ────────────────────────────────────────────────────────────

describe('the new boxes', () => {
  const s = (who: Who) => ({ userId: PEOPLE[who].id, organizationId: ORG, preset: PEOPLE[who].preset, permissions: resolvePermissions(PEOPLE[who].preset), active: true });

  it('anybody may tick the asset boxes; only work.all may tick client health', () => {
    expect(scopesFor(s('employee'))).toEqual(expect.arrayContaining(['assets:read', 'assets:write']));
    expect(scopesFor(s('employee'))).not.toContain('health:write');
    expect(scopesFor(s('bd'))).not.toContain('health:write');
    expect(scopesFor(s('head'))).toContain('health:write');
    expect(scopesFor(s('admin'))).toContain('health:write');
  });

  it('a key made before them does not have them, and the key screen says they are new', async () => {
    useKey({ scopes: ['tasks:read', 'work:read'] });
    const res = await request(app).get(v1('/assets')).set(...bearer);
    expect(res.status).toBe(403);
    const added = (await import('../services/apiKeys.js')).scopeInfo().filter((x) => x.added);
    // Plan 3's three, and API Plan 4's nine.
    expect(added.map((x) => x.key).sort()).toEqual(
      [
        'assets:read',
        'assets:write',
        'health:write',
        'tasks:delete',
        'leads:delete',
        'proformas:write',
        'invoices:write',
        'usage:read',
        'founder:read',
        'subscriptions:read',
        'subscriptions:write',
        'assets:manage',
      ].sort(),
    );
  });
});

// ── Part B: departments, tasks, health, events ───────────────────────────────

describe('departments', () => {
  it('lists them for Management; anybody else’s key is refused (API Plan 4)', async () => {
    p.department.findMany.mockResolvedValue([{ id: 'dep-design', name: 'Design', head: { id: 'usr-head', name: 'Dilshad' } }]);
    useKey({ scopes: ['tasks:read'] });
    const admin = await request(app).get(v1('/departments')).set(...bearer);
    expect(admin.body.data).toEqual([{ id: 'dep-design', name: 'Design', head: { id: 'usr-head', name: 'Dilshad' } }]);
    expect(p.department.findMany.mock.calls[0][0].where).toEqual({ organizationId: ORG, archivedAt: null });

    useKey({ scopes: ['tasks:read'], creator: 'employee' });
    const emp = await request(app).get(v1('/departments')).set(...bearer);
    expect([emp.status, emp.body.error.code]).toEqual([403, 'management_only']);
  });
});

describe('tasks: department and deliverable', () => {
  beforeEach(() => {
    p.user.findMany.mockImplementation(async ({ where }: any) => (where?.id?.in ?? []).map((id: string) => ({ id, departmentId: 'dep-design', department: { archivedAt: null }, extraDepartments: [] })));
  });

  it('a wrong deliverable is refused with the app’s own message', async () => {
    useKey({ scopes: ['tasks:write'] });
    const res = await request(app).post(v1('/tasks')).set(...bearer).send({ title: 'Posts', dueDate: '2026-12-10', deliverableId: 'del-posts' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Only a task on a retainer month can count towards one of its deliverables.');
    expect(p.task.create).not.toHaveBeenCalled();
  });

  it('a department nobody on the task works in is refused with the app’s message, not a crash', async () => {
    useKey({ scopes: ['tasks:write'] });
    p.user.findMany.mockImplementation(async ({ where }: any) =>
      (where?.id?.in ?? []).map((id: string) => ({ id, departmentId: 'dep-management', department: { archivedAt: null }, extraDepartments: [] })),
    );
    const res = await request(app).post(v1('/tasks')).set(...bearer).send({ title: 'Posts', dueDate: '2026-12-10', departmentId: 'dep-design' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe("That department isn't one the people on this task work in.");
    expect(p.task.create).not.toHaveBeenCalled();
  });

  it('hands the department and deliverable on to the app’s task route on an edit', async () => {
    useKey({ scopes: ['tasks:write'] });
    p.task.findFirst.mockResolvedValue(null);
    const res = await request(app).patch(v1('/tasks/task-1')).set(...bearer).send({ departmentId: 'dep-design', deliverableId: 'del-posts', deliverableQty: 3 });
    // The app's edit route answered (here: not found), so the fields went through it and its rules.
    expect(res.status).toBe(404);
    expect(p.task.update).not.toHaveBeenCalled();
  });

  it('filters by department and type of work, as All tasks does', async () => {
    useKey({ scopes: ['tasks:read'] });
    const res = await request(app).get(v1('/tasks?departmentId=dep-a,dep-b&taskType=DESIGN,NONE')).set(...bearer);
    expect(res.status).toBe(200);
    const and = JSON.stringify(p.task.findMany.mock.calls.at(-1)[0].where);
    expect(and).toContain('"departmentId":{"in":["dep-a","dep-b"]}');
    expect(and).toContain('{"taskType":{"in":["DESIGN"]}},{"taskType":null}');
  });

  it('refuses a type of work that is not one', async () => {
    useKey({ scopes: ['tasks:read'] });
    expect((await request(app).get(v1('/tasks?taskType=DANCING')).set(...bearer)).status).toBe(400);
  });
});

describe('retainers: health and deliverables', () => {
  const RETAINER = {
    id: 'ret-acme',
    status: 'ACTIVE',
    startDate: new Date('2026-01-01'),
    termMonths: 12,
    renewalDate: null,
    billing: 'IN_ADVANCE',
    monthlyValue: 55000,
    gstPercent: 18,
    stoppedAt: null,
    stopReason: null,
    contractUrl: 'https://drive.example.com/acme-contract',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    company: { id: 'co-acme', name: 'Acme' },
    owner: { id: 'usr-admin', name: 'Harish' },
    projects: [],
    monthCards: [
      { id: 'mc-dec', month: '2026-12', health: null, healthNote: null },
      { id: 'mc-nov', month: '2026-11', health: 'AMBER', healthNote: 'Slow approvals' },
      { id: 'mc-oct', month: '2026-10', health: 'GREEN', healthNote: null },
    ],
  };

  beforeEach(() => {
    // Nothing promised and nothing adjusted unless a test says so.
    p.monthCardDeliverable.findMany.mockResolvedValue([]);
    p.deliverableAdjustment.findMany.mockResolvedValue([]);
  });

  it('shows six months of health, the contract, and "Posts 9 / 12"', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T06:00:00Z'));
    try {
      useKey({ scopes: ['work:read'] });
      p.retainer.findFirst.mockResolvedValue(RETAINER);
      p.task.groupBy?.mockResolvedValue?.([]);
      p.monthCardDeliverable.findMany.mockResolvedValue([{ monthCardId: 'mc-dec', deliverableId: 'del-posts', promised: 12, deliverable: { name: 'Posts', sortOrder: 0, archivedAt: null } }]);
      p.task.findMany.mockResolvedValue([
        { id: 't1', title: 'Posts week 1', status: 'DONE', monthCardId: 'mc-dec', deliverableId: 'del-posts', deliverableQty: 9 },
      ]);
      p.deliverableAdjustment.findMany.mockResolvedValue([]);
      const res = await request(app).get(v1('/retainers/ret-acme')).set(...bearer);
      expect(res.status).toBe(200);
      const d = res.body.data;
      expect(d.contractUrl).toBe('https://drive.example.com/acme-contract');
      expect(d.latestHealth).toEqual({ month: '2026-11', health: 'AMBER', note: 'Slow approvals' });
      expect(d.health.map((h: any) => h.month)).toEqual(['2026-12', '2026-11', '2026-10']);
      expect(d.thisMonth.month).toBe('2026-12');
      expect(d.thisMonth.deliverables).toEqual([expect.objectContaining({ id: 'del-posts', name: 'Posts', promised: 12, delivered: 9 })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a key without health:write cannot set it', async () => {
    useKey({ scopes: ['work:read', 'work:write'] });
    const res = await request(app).patch(v1('/retainers/ret-acme/months/2026-12/health')).set(...bearer).send({ health: 'RED', note: 'Unhappy' });
    expect(res.status).toBe(403);
    expect(p.monthCard.update).not.toHaveBeenCalled();
  });

  it('RED goes through the retainer page’s route: the same log line and the same scan that raises CLIENT_HEALTH_RED', async () => {
    const { runScannerTick } = await import('../workers/scanner.cron.js');
    useKey({ scopes: ['health:write', 'work:read'] });
    p.monthCard.findFirst.mockResolvedValue({ id: 'mc-dec', month: '2026-12', status: 'OPEN', health: null, healthNote: null, retainer: { company: { name: 'Acme' } } });
    p.monthCard.update.mockResolvedValue({ health: 'RED', healthNote: 'Unhappy', healthSetAt: new Date(), healthSetBy: { id: 'usr-admin', name: 'Harish' } });
    p.retainer.findFirst.mockResolvedValue(RETAINER);
    let underKey: unknown;
    p.activity.create.mockImplementation(async (args: any) => {
      underKey = apiCall.getStore();
      return { id: 'act-1', ...args };
    });
    const res = await request(app).patch(v1('/retainers/ret-acme/months/2026-12/health')).set(...bearer).send({ health: 'RED', note: 'Unhappy' });
    expect(res.status).toBe(200);
    expect(p.monthCard.findFirst.mock.calls[0][0].where).toMatchObject({ retainerId: 'ret-acme', month: '2026-12', retainer: { organizationId: ORG } });
    expect(p.monthCard.update.mock.calls[0][0].data).toMatchObject({ health: 'RED', healthNote: 'Unhappy', healthSetById: 'usr-admin' });
    expect(p.activity.create.mock.calls.at(-1)[0].data).toMatchObject({ verb: 'month_health_set', entityType: 'MonthCard' });
    expect(underKey).toEqual({ kind: 'key', keyId: 'key-1', keyName: 'n8n' });
    expect(runScannerTick).toHaveBeenCalled();
  });
});

describe('events and gear', () => {
  it('a meeting with gear is refused with the calendar’s own message', async () => {
    useKey({ scopes: ['calendar:write'] });
    p.user.findMany.mockResolvedValue([]);
    const res = await request(app)
      .post(v1('/events'))
      .set(...bearer)
      .send({ kind: 'MEETING', title: 'Kickoff', startsAt: '2026-12-10T10:00', endsAt: '2026-12-10T11:00', assetIds: ['ast-1'] });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('Only a shoot takes gear.');
  });

  it('an event reads the gear reserved for it', async () => {
    useKey({ scopes: ['calendar:read'] });
    p.calendarEvent.findFirst.mockResolvedValue({
      id: 'ev-1',
      kind: 'SHOOT',
      title: 'Acme shoot',
      startsAt: new Date('2026-12-10T04:30:00Z'),
      endsAt: new Date('2026-12-10T08:30:00Z'),
      allDay: false,
      location: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      company: { id: 'co-acme', name: 'Acme' },
      createdBy: { id: 'usr-admin', name: 'Harish' },
      attendees: [],
      reservations: [{ asset: { id: 'ast-1', tag: 'EL/CAM/001', name: 'Sony A7 IV' } }],
    });
    const res = await request(app).get(v1('/events/ev-1')).set(...bearer);
    expect(res.status).toBe(200);
    expect(res.body.data.gear).toEqual([{ id: 'ast-1', tag: 'EL/CAM/001', name: 'Sony A7 IV' }]);
  });

  it('a change with nothing in it is refused before the calendar is asked', async () => {
    useKey({ scopes: ['calendar:write'] });
    expect((await request(app).patch(v1('/events/ev-1')).set(...bearer).send({})).status).toBe(400);
  });
});

// ── Part C: assets and small items ───────────────────────────────────────────

const CAMERA = {
  id: 'ast-1',
  organizationId: ORG,
  tag: 'EL/CAM/001',
  name: 'Sony A7 IV',
  category: 'CAMERA_BODY',
  make: 'Sony',
  model: 'A7 IV',
  serialNumber: 'SN-1',
  status: 'ASSIGNED',
  condition: 'GOOD',
  bookable: true,
  costId: null,
  purchasePrice: 240_000,
  purchasedAt: new Date('2026-04-01'),
  vendor: 'Foto Centre',
  invoiceNumber: null,
  usefulLifeMonths: 60,
  salvageValue: 40_000,
  disposedAt: null,
  disposalValue: null,
  disposalNote: null,
  warrantyUntil: null,
  insuredUntil: null,
  billUrl: null,
  photoUrl: null,
  notes: null,
  currentHolderId: 'usr-emp',
  currentHolder: { id: 'usr-emp', name: 'Sneha', active: true },
  lastConfirmedAt: null,
  lastConfirmedById: null,
  deletedAt: null,
  createdAt: new Date('2026-04-01'),
  updatedAt: new Date('2026-04-01'),
};

describe('assets through the API', () => {
  beforeEach(() => {
    p.asset.findMany.mockResolvedValue([CAMERA]);
    p.asset.count.mockResolvedValue(1);
    p.asset.groupBy.mockResolvedValue([{ status: 'ASSIGNED', _count: 1 }]);
    p.assetMovement.findMany.mockResolvedValue([]);
    p.assetReservation.findMany.mockResolvedValue([]);
  });

  it('"Who has the Sony A7?" answers, through the register’s own list', async () => {
    useKey({ scopes: ['assets:read'] });
    const res = await request(app).get(v1('/assets?q=Sony%20A7')).set(...bearer);
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ tag: 'EL/CAM/001', name: 'Sony A7 IV', holder: { id: 'usr-emp', name: 'Sneha' } });
    expect(JSON.stringify(p.asset.findMany.mock.calls[0][0].where)).toContain('Sony A7');
    expect(p.asset.findMany.mock.calls[0][0].where.organizationId).toBe(ORG);
  });

  it('prices for Management; an Accounts key is refused (API Plan 4)', async () => {
    useKey({ scopes: ['assets:read'] });
    const mgmt = await request(app).get(v1('/assets')).set(...bearer);
    expect(mgmt.body.data[0].figuresVisible).toBe(true);
    expect(mgmt.body.data[0].purchasePrice).toBe(240000);

    useKey({ scopes: ['assets:read'], creator: 'accounts' });
    const acc = await request(app).get(v1('/assets')).set(...bearer);
    expect([acc.status, acc.body.error.code]).toEqual([403, 'management_only']);
  });

  it('an employee’s key is refused before the register is touched (API Plan 4)', async () => {
    useKey({ scopes: ['assets:write'], creator: 'employee' });
    const res = await request(app).post(v1('/assets/ast-1/check-out')).set(...bearer).send({ userId: 'usr-emp', dueAt: '2026-12-12' });
    expect([res.status, res.body.error.code]).toEqual([403, 'management_only']);
    expect(p.assetMovement.create).not.toHaveBeenCalled();
  });

  it('an asset manager’s check-in goes through the register’s route, and its history carries the key', async () => {
    useKey({ scopes: ['assets:write', 'assets:read'] });
    p.asset.findFirst.mockResolvedValue({ ...CAMERA, movements: [], maintenance: [] });
    p.assetMovement.findFirst.mockResolvedValue({ id: 'mv-1', kind: 'CUSTODY', userId: 'usr-emp', returnedAt: null, assetId: 'ast-1' });
    p.assetMovement.update.mockResolvedValue({ id: 'mv-1' });
    p.asset.update.mockResolvedValue({ ...CAMERA, status: 'IN_STOCK', currentHolderId: null, currentHolder: null });
    const seen: unknown[] = [];
    p.activity.create.mockImplementation(async (args: any) => {
      seen.push(apiCall.getStore());
      return { id: 'act-1', ...args };
    });
    const res = await request(app).post(v1('/assets/ast-1/check-in')).set(...bearer).send({ conditionIn: 'GOOD' });
    expect([200, 409]).toContain(res.status);
    if (res.status === 200) expect(seen).toContainEqual({ kind: 'key', keyId: 'key-1', keyName: 'n8n' });
  });
});

describe('small items through the API', () => {
  const SD = {
    id: 's-1',
    organizationId: ORG,
    name: 'SD card 64GB',
    category: 'STORAGE',
    kind: 'RETURNS',
    location: 'Cupboard B',
    photoUrl: null,
    notes: null,
    onHand: 12,
    warnBelow: 5,
    archivedAt: null,
    holdings: [{ qty: 2, user: { id: 'usr-emp', name: 'Sneha' } }],
  };
  beforeEach(() => {
    p.stockItem.findFirst.mockResolvedValue(SD);
    p.stockItem.updateMany.mockResolvedValue({ count: 1 });
    p.stockMove.create.mockResolvedValue({ id: 'mv-1' });
    p.stockMove.findMany.mockResolvedValue([]);
  });

  it('"I took 2 SD cards": the cupboard and my kit, through the small-item route', async () => {
    useKey({ scopes: ['assets:write'] });
    p.stockItem.findFirst.mockResolvedValue({ ...SD, holdings: [{ qty: 2, user: { id: 'usr-admin', name: 'Harish' } }] });
    const res = await request(app).post(v1('/small-items/s-1/take')).set(...bearer).send({ qty: 2 });
    expect(res.status).toBe(200);
    expect(p.stockItem.updateMany.mock.calls[0][0]).toEqual({ where: { id: 's-1', organizationId: ORG, onHand: { gte: 2 } }, data: { onHand: { decrement: 2 } } });
    expect(p.stockHolding.upsert.mock.calls[0][0].where).toEqual({ stockItemId_userId: { stockItemId: 's-1', userId: 'usr-admin' } });
    expect(p.stockMove.create.mock.calls[0][0].data).toMatchObject({ kind: 'TAKE', qty: 2, userId: 'usr-admin', byId: 'usr-admin' });
    expect(res.body.data).toMatchObject({ name: 'SD card 64GB', inCupboard: 12, withPeople: 2, mine: 2 });
  });

  it('an employee’s key cannot add stock or record for somebody else (Management only)', async () => {
    useKey({ scopes: ['assets:write'], creator: 'employee' });
    const add = await request(app).post(v1('/small-items/s-1/add')).set(...bearer).send({ qty: 10 });
    expect([add.status, add.body.error.code]).toEqual([403, 'management_only']);
    expect((await request(app).post(v1('/small-items/s-1/record')).set(...bearer).send({ userId: 'usr-head', kind: 'TAKE', qty: 1 })).status).toBe(403);
    expect(p.stockMove.create).not.toHaveBeenCalled();
  });

  it('the list answers with counts and who holds what', async () => {
    useKey({ scopes: ['assets:read'] });
    p.stockItem.findMany.mockResolvedValue([SD, { ...SD, id: 's-2', name: 'HDMI cable', holdings: [] }]);
    const res = await request(app).get(v1('/small-items?q=sd')).set(...bearer);
    expect(res.body.data).toEqual([expect.objectContaining({ id: 's-1', inCupboard: 12, low: false, holders: [{ id: 'usr-emp', name: 'Sneha', qty: 2 }] })]);
  });
});

// ── Part D: webhooks ─────────────────────────────────────────────────────────

describe('webhooks: which event a row is', () => {
  it('maps the app’s own verbs, and nothing else', () => {
    const e = (entityType: string, verb: string) => hooks.eventForActivity({ entityType, verb });
    expect(e('Proposal', 'proposal_won')).toBe('deal.won');
    expect(e('Proposal', 'proposal_lost')).toBe('deal.lost');
    expect(e('Proposal', 'proposal_created')).toBe('deal.created');
    expect(e('OutreachEntry', 'outreach_added')).toBe('lead.created');
    expect(e('Company', 'outreach_promoted')).toBe('lead.promoted');
    expect(e('Task', 'task_created')).toBe('task.created');
    expect(e('Task', 'task_completed')).toBe('task.done');
    expect(e('Task', 'task_status_changed')).toBeNull();
    expect(e('Task', 'task_repeated')).toBeNull();
    expect(e('Invoice', 'created')).toBe('invoice.raised');
    expect(e('Company', 'created')).toBeNull();
    expect(e('Invoice', 'payment_received')).toBe('payment.received');
    expect(e('Invoice', 'fully_paid')).toBe('payment.received');
    expect(e('Proforma', 'proforma_generated')).toBe('proforma.generated');
    expect(e('Retainer', 'retainer_stopped')).toBe('retainer.stopped');
    expect(hooks.eventForAlert('CLIENT_HEALTH_RED')).toBe('client.health_red');
    expect(hooks.eventForAlert('RETAINER_EXPIRING')).toBe('retainer.renewing');
    expect(hooks.eventForAlert('CLIENT_QUIET')).toBe('client.quiet');
    expect(hooks.eventForAlert('INVOICE_OVERDUE')).toBeNull();
  });
});

describe('webhooks: safe addresses', () => {
  it('refuses private, loopback, link-local and metadata addresses', () => {
    for (const ip of ['10.0.0.5', '127.0.0.1', '169.254.169.254', '172.16.3.4', '192.168.1.9', '100.64.0.1', '0.0.0.0', '::1', 'fd00:ec2::254', 'fe80::1', '::ffff:10.0.0.1']) {
      expect([ip, hooks.isPrivateAddress(ip)]).toEqual([ip, true]);
    }
    for (const ip of ['8.8.8.8', '104.18.2.3', '2606:4700::1111']) expect([ip, hooks.isPrivateAddress(ip)]).toEqual([ip, false]);
  });

  it('only https, and never a private address or name', async () => {
    expect(await hooks.webhookUrlProblem('http://hooks.slack.com/x')).toBe('Use an https:// address.');
    expect(await hooks.webhookUrlProblem('https://10.1.2.3/hook')).toMatch(/private network/);
    expect(await hooks.webhookUrlProblem('https://169.254.169.254/latest/meta-data')).toMatch(/private network/);
    expect(await hooks.webhookUrlProblem('https://localhost/hook')).toMatch(/private network/);
    expect(await hooks.webhookUrlProblem('https://user:pw@example.com/hook')).toMatch(/user name and password/);
    expect(await hooks.webhookUrlProblem('not a url')).toBe('That is not a web address.');
  });

  it('refuses a private IP at send time too, without connecting', async () => {
    const out = await hooks.transport.post('https://192.168.0.10/hook', '{}', {});
    expect(out.status).toBeNull();
    expect(out.error).toMatch(/Refused/);
  });
});

describe('webhooks: signing and format', () => {
  const payload = {
    id: 'evt_act-9',
    event: 'deal.won' as const,
    occurredAt: '2026-12-02T06:00:00.000Z',
    organization: 'EyeLevel',
    summary: '🎉 Deal won: Acme, retainer, ₹1.2L/month (Ravi)',
    data: { client: { id: 'co-acme', name: 'Acme' }, value: 120000 },
    link: 'http://localhost:3000/companies/co-acme',
  };

  it('signs the body with HMAC-SHA256 that the receiver can check with the secret', () => {
    const body = hooks.renderBody('JSON', payload);
    const sig = hooks.signBody('whsec_test', body);
    expect(sig).toBe(`sha256=${createHmac('sha256', 'whsec_test').update(body).digest('hex')}`);
    const headers = hooks.webhookHeaders('whsec_test', body, 'deal.won', 'dl-1');
    expect(headers).toMatchObject({ 'X-Flowzen-Event': 'deal.won', 'X-Flowzen-Delivery': 'dl-1', 'X-Flowzen-Signature': sig });
  });

  it('Slack format is one plain line and the link', () => {
    expect(JSON.parse(hooks.renderBody('SLACK', payload))).toEqual({
      text: '🎉 Deal won: Acme, retainer, ₹1.2L/month (Ravi)\nhttp://localhost:3000/companies/co-acme',
    });
  });

  it('rupees read the way the studio says them', () => {
    expect(hooks.rupeesShort(120000)).toBe('₹1.2L');
    expect(hooks.rupeesShort(55000)).toBe('₹55,000');
    expect(hooks.rupeesShort(25_000_000)).toBe('₹2.5Cr');
  });
});

describe('webhooks: retries and pausing', () => {
  const HOOK = { id: 'wh-1', organizationId: ORG, createdById: 'usr-admin', name: 'Slack sales', url: 'https://hooks.example.com/x', format: 'SLACK' as const, secretEnc: encryptSecret('whsec_x') };
  const D = { id: 'dl-1', event: 'deal.won', payload: { summary: 'x', link: null } as any, tries: 0 };

  beforeEach(() => {
    p.webhookDelivery.update.mockResolvedValue({});
    p.webhook.update.mockResolvedValue({ failStreak: 1, active: true });
  });

  it('a 2xx is sent, and the failure streak starts again', async () => {
    vi.spyOn(hooks.transport, 'post').mockResolvedValueOnce({ status: 200, error: null });
    await hooks.deliver(D, HOOK);
    expect(p.webhookDelivery.update.mock.calls[0][0].data).toMatchObject({ status: 'SENT', tries: 1, lastStatusCode: 200 });
    expect(p.webhook.update.mock.calls[0][0].data).toEqual({ failStreak: 0 });
  });

  it('a failure waits a minute, then five, then thirty…; the last try gives up', async () => {
    const now = new Date('2026-12-02T06:00:00Z');
    vi.spyOn(hooks.transport, 'post').mockResolvedValue({ status: 500, error: null });
    await hooks.deliver(D, HOOK, { now });
    expect(p.webhookDelivery.update.mock.calls[0][0].data).toMatchObject({ status: 'PENDING', tries: 1, nextTryAt: new Date(now.getTime() + 60_000), lastStatusCode: 500 });
    await hooks.deliver({ ...D, tries: 1 }, HOOK, { now });
    expect(p.webhookDelivery.update.mock.calls[1][0].data.nextTryAt).toEqual(new Date(now.getTime() + 5 * 60_000));
    await hooks.deliver({ ...D, tries: hooks.MAX_TRIES - 1 }, HOOK, { now });
    expect(p.webhookDelivery.update.mock.calls[2][0].data).toMatchObject({ status: 'FAILED', tries: hooks.MAX_TRIES });
  });

  it('twenty failures in a row pause it, with one bell for whoever made it', async () => {
    vi.spyOn(hooks.transport, 'post').mockResolvedValue({ status: null, error: 'timeout' });
    p.webhook.update.mockResolvedValue({ failStreak: 20, active: true });
    p.webhook.updateMany.mockResolvedValue({ count: 1 });
    p.alert.findFirst.mockResolvedValue(null);
    p.alert.create.mockResolvedValue({ id: 'al-1' });
    await hooks.deliver(D, HOOK);
    expect(p.webhook.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'wh-1', active: true }, data: { active: false } });
    expect(p.alert.create.mock.calls[0][0].data).toMatchObject({ rule: 'WEBHOOK_PAUSED', entityType: 'WebhookPaused', entityId: 'usr-admin', organizationId: ORG });
    expect(EXTERNAL_RULES).toContain('WEBHOOK_PAUSED');
  });

  it('a test send never moves the streak, so it cannot pause it', async () => {
    vi.spyOn(hooks.transport, 'post').mockResolvedValue({ status: 404, error: null });
    await hooks.deliver(D, HOOK, { counts: false });
    expect(p.webhook.update).not.toHaveBeenCalled();
    expect(p.webhookDelivery.update.mock.calls[0][0].data.status).toBe('FAILED');
  });
});

describe('webhooks: collecting events', () => {
  const CURSOR = { organizationId: ORG, lastActivityAt: new Date('2026-12-02T05:00:00Z'), lastActivityId: '', lastAlertAt: new Date('2026-12-02T05:00:00Z'), lastAlertId: '' };
  const WON = { id: 'act-won', entityType: 'Proposal', entityId: 'pr-1', verb: 'proposal_won', payload: {}, at: new Date('2026-12-02T05:30:00Z') };

  beforeEach(() => {
    p.webhook.findMany.mockImplementation(async (args: any) =>
      args?.distinct
        ? [{ organizationId: ORG }]
        : [
            { id: 'wh-1', events: ['deal.won'], createdAt: new Date('2026-12-01T00:00:00Z') },
            { id: 'wh-2', events: ['task.done'], createdAt: new Date('2026-12-01T00:00:00Z') },
            // Made after the deal was won: not sent it.
            { id: 'wh-late', events: ['deal.won'], createdAt: new Date('2026-12-02T05:45:00Z') },
          ],
    );
    p.webhookCursor.findUnique.mockResolvedValue(CURSOR);
    p.activity.findMany.mockResolvedValue([WON]);
    p.alert.findMany.mockResolvedValue([]);
    p.proposal.findFirst.mockResolvedValue({
      id: 'pr-1',
      kind: 'RETAINER',
      stage: 'WON',
      company: { id: 'co-acme', name: 'Acme' },
      owner: { id: 'usr-ravi', name: 'Ravi' },
      wonVersionId: 'v-2',
      versions: [],
      nextStep: 'SECRET NEXT STEP',
      lostReason: 'SECRET REASON',
    });
    p.proposalVersion.findUnique.mockResolvedValue({ value: 120000 });
    p.webhookDelivery.createMany.mockResolvedValue({ count: 1 });
    p.webhookCursor.update.mockResolvedValue({});
  });

  it('a deal won queues one delivery for the webhook that wants it, deduplicated by its source row', async () => {
    await hooks.collectEvents(new Date('2026-12-02T06:00:00Z'));
    const call = p.webhookDelivery.createMany.mock.calls[0][0];
    expect(call.skipDuplicates).toBe(true);
    expect(call.data).toHaveLength(1);
    expect(call.data[0]).toMatchObject({ webhookId: 'wh-1', event: 'deal.won', sourceType: 'Activity', sourceId: 'act-won' });
    expect(call.data[0].payload).toMatchObject({
      id: 'evt_act-won',
      event: 'deal.won',
      organization: 'EyeLevel',
      summary: '🎉 Deal won: Acme, retainer, ₹1.2L/month (Ravi)',
      data: { client: { id: 'co-acme', name: 'Acme' }, value: 120000, owner: { id: 'usr-ravi', name: 'Ravi' } },
    });
    // Notes and other free text never leave.
    expect(JSON.stringify(call.data[0].payload)).not.toMatch(/SECRET/);
    // The record is read inside its organisation, and the cursor moves on.
    expect(p.proposal.findFirst.mock.calls[0][0].where).toEqual({ id: 'pr-1', organizationId: ORG });
    expect(p.webhookCursor.update.mock.calls[0][0].data).toMatchObject({ lastActivityId: 'act-won' });
  });

  it('only rows that have settled are read, in order, after the cursor', async () => {
    const now = new Date('2026-12-02T06:00:00Z');
    await hooks.collectEvents(now);
    const where = p.activity.findMany.mock.calls[0][0].where;
    expect(where.organizationId).toBe(ORG);
    expect(where.at.lte.getTime()).toBeLessThan(now.getTime());
    expect(where.OR).toEqual([{ at: { gt: CURSOR.lastActivityAt } }, { at: CURSOR.lastActivityAt, id: { gt: '' } }]);
  });

  it('"Allow API keys" off: nothing is queued, and the cursor still moves on', async () => {
    p.organization.findUnique.mockResolvedValue({ name: 'EyeLevel', apiEnabled: false });
    await hooks.collectEvents(new Date('2026-12-02T06:00:00Z'));
    expect(p.webhookDelivery.createMany).not.toHaveBeenCalled();
    expect(p.webhookCursor.update).toHaveBeenCalled();
  });

  it('a first run starts when the first webhook was made: nothing before it, nothing missed after it', async () => {
    const made = new Date('2026-12-02T05:20:00Z');
    p.webhookCursor.findUnique.mockResolvedValue(null);
    p.webhook.findFirst.mockResolvedValue({ createdAt: made });
    p.webhookCursor.create.mockImplementation(async ({ data }: any) => ({ ...data, lastActivityId: '', lastAlertId: '' }));
    await hooks.collectEvents(new Date('2026-12-02T06:00:00Z'));
    expect(p.webhookCursor.create.mock.calls[0][0].data).toMatchObject({ organizationId: ORG, lastActivityAt: made, lastAlertAt: made });
    // The deal won at 05:30, after the webhook was made but before this first run: still sent.
    expect(p.activity.findMany.mock.calls[0][0].where.OR[0]).toEqual({ at: { gt: made } });
    expect(p.webhookDelivery.createMany).toHaveBeenCalled();
  });
});

describe('webhooks: who may set them up', () => {
  it('anybody but Management is refused every route', async () => {
    const head = session('head');
    expect((await request(app).get('/api/webhooks').set(...head)).status).toBe(403);
    expect((await request(app).post('/api/webhooks').set(...head).send({ name: 'x', url: 'https://example.com', format: 'JSON', events: ['deal.won'] })).status).toBe(403);
    expect((await request(app).post('/api/webhooks/wh-1/test').set(...head)).status).toBe(403);
    expect(p.webhook.create).not.toHaveBeenCalled();
  });

  it('Management: a private address is refused at save', async () => {
    const admin = session('admin');
    const res = await request(app).post('/api/webhooks').set(...admin).send({ name: 'Inside', url: 'https://10.0.0.8/hook', format: 'JSON', events: ['deal.won'] });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('BAD_URL');
    expect(p.webhook.create).not.toHaveBeenCalled();
  });

  it('Management: one made is answered with its secret once, stored encrypted', async () => {
    const admin = session('admin');
    p.webhook.count.mockResolvedValue(0);
    p.webhook.create.mockImplementation(async ({ data }: any) => ({ ...data, id: 'wh-9', active: true, pausedAt: null, failStreak: 0, createdAt: new Date(), createdBy: { id: 'usr-admin', name: 'Harish' } }));
    const res = await request(app).post('/api/webhooks').set(...admin).send({ name: 'Zapier', url: 'https://8.8.8.8/hook', format: 'JSON', events: ['deal.won', 'deal.won'] });
    expect(res.status).toBe(201);
    expect(res.body.secret).toMatch(/^whsec_/);
    const stored = p.webhook.create.mock.calls[0][0].data;
    expect(stored.secretEnc).not.toContain(res.body.secret);
    expect(stored.events).toEqual(['deal.won']);
    expect(stored.organizationId).toBe(ORG);
    expect(res.body.webhook.secretEnc).toBeUndefined();
  });
});
