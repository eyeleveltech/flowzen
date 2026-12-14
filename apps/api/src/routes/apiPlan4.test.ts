import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';
import { resolvePermissions } from '../middleware/auth.js';
import { generateKey, type ApiScope } from '../services/apiKeys.js';
import { resetRateLimits } from '../middleware/apiKey.js';
import { dispatchOk } from '../services/publicApi/dispatch.js';
import { storeFile, UploadRefused } from '../services/files.js';
import { TOOLS, toolsFor } from '../services/publicApi/mcpTools.js';
import { invoicesRouter } from './invoices.js';
import { proformasRouter } from './proformas.js';
import { usageRouter } from './usage.js';
import { founderRouter } from './founder.js';
import { subscriptionsRouter } from './subscriptions.js';
import { assetsRouter } from './assets.js';

/**
 * API Plan 4: the API is Management's, with more powers — deletes to Trash,
 * proformas, invoices and payments, usage, the Founder page, subscriptions
 * and putting kit on the register.
 *
 * Every new power goes through the app's own route (dispatch.ts). So what is
 * checked here is the lock, that each call reaches the right route with the
 * right body, and that a refusal comes back in the app's own words — not the
 * routes' own rules again, which their own tests cover.
 */

vi.mock('../workers/scanner.cron.js', async (orig) => ({ ...(await orig<object>()), runScannerTick: vi.fn(async () => 'ran') }));
// The real dispatch, watched; a test may answer for one route instead.
const held = vi.hoisted(() => ({ realDispatch: null as unknown as typeof import('../services/publicApi/dispatch.js').dispatchOk }));
vi.mock('../services/publicApi/dispatch.js', async (orig) => {
  const real = await orig<typeof import('../services/publicApi/dispatch.js')>();
  held.realDispatch = real.dispatchOk;
  return { ...real, dispatchOk: vi.fn(real.dispatchOk) };
});
// Stores nothing on disk here.
vi.mock('../services/files.js', async (orig) => {
  const real = await orig<typeof import('../services/files.js')>();
  return { ...real, storeFile: vi.fn(async () => ({ id: 'file-1' })) };
});

const p = prisma as any;
const ORG = 'org-1';
const watched = vi.mocked(dispatchOk);
const realDispatch: typeof dispatchOk = (...args) => held.realDispatch(...args);

type Who = 'admin' | 'head' | 'accounts';
const PEOPLE: Record<Who, { id: string; name: string; preset: RolePreset }> = {
  admin: { id: 'usr-admin', name: 'Harish', preset: RolePreset.MANAGEMENT },
  head: { id: 'usr-head', name: 'Dilshad', preset: RolePreset.HEAD },
  accounts: { id: 'usr-acc', name: 'Anu', preset: RolePreset.ACCOUNTS },
};

const KEY = generateKey();
const bearer = ['Authorization', `Bearer ${KEY.key}`] as const;
const v1 = (path: string) => `/api/v1${path}`;

function useKey(opts: { scopes: ApiScope[]; creator?: Who; permissions?: string[] }) {
  const who = PEOPLE[opts.creator ?? 'admin'];
  p.apiKey.findUnique.mockImplementation(async ({ where }: any) =>
    where.keyHash === KEY.keyHash
      ? {
          id: 'key-1',
          organizationId: ORG,
          name: 'Claude desktop',
          prefix: KEY.prefix,
          keyHash: KEY.keyHash,
          scopes: opts.scopes,
          createdById: who.id,
          createdAt: new Date('2026-12-01T00:00:00Z'),
          lastUsedAt: null,
          lastUsedIp: null,
          expiresAt: null,
          revokedAt: null,
          revokedById: null,
          organization: { apiEnabled: true },
          createdBy: {
            id: who.id,
            organizationId: ORG,
            email: `${who.id}@x`,
            name: who.name,
            preset: who.preset,
            permissions: opts.permissions ?? [],
            active: true,
          },
        }
      : null,
  );
}

const session = (who: Who) => {
  const u = PEOPLE[who];
  p.user.findUnique.mockResolvedValue({ id: u.id, organizationId: ORG, name: u.name, email: `${u.id}@x`, preset: u.preset, permissions: [], active: true, sessionsValidFrom: null });
  return ['Authorization', `Bearer ${signJwt({ userId: u.id, organizationId: ORG, email: `${u.id}@x`, preset: u.preset, permissions: resolvePermissions(u.preset) })}`] as const;
};

/** Answer for one app route; every other dispatch runs for real. */
function answer(router: unknown, fn: (call: { method: string; url: string; body?: any; query?: any }) => unknown) {
  watched.mockImplementation(async (r: any, req: any, call: any) => (r === router ? fn(call) : realDispatch(r, req, call)));
}
const callsTo = (router: unknown) => watched.mock.calls.filter((c) => c[0] === router).map((c) => c[2]);

const INVOICE_ROW = {
  id: 'inv-9',
  number: 'INV/26-27/0150',
  status: 'RAISED',
  raisedAt: new Date('2026-12-01'),
  dueAt: new Date('2026-12-15'),
  paidAt: null,
  amount: 59000,
  gstAmount: 9000,
  createdAt: new Date('2026-12-01'),
  updatedAt: new Date('2026-12-01'),
  company: { id: 'co-1', name: 'Carlton' },
  payments: [],
};

beforeEach(() => {
  resetRateLimits();
  watched.mockImplementation(realDispatch);
  watched.mockClear();
  vi.mocked(storeFile).mockClear();
  p.organization.findUnique.mockResolvedValue({ id: ORG, name: 'EyeLevel', timezone: 'Asia/Kolkata', financialYearStart: 4, apiEnabled: true, assetCheckMonths: 0 });
  p.activity.create.mockResolvedValue({ id: 'act-1' });
  p.$transaction.mockImplementation(async (fn: any) => (typeof fn === 'function' ? fn(p) : Promise.all(fn)));
});

// ── The lock ─────────────────────────────────────────────────────────────────

describe('the API is Management’s', () => {
  it('a key made by anybody else does not work, whatever it was given', async () => {
    for (const creator of ['head', 'accounts'] as const) {
      useKey({ scopes: ['invoices:write', 'money:read'], creator });
      const res = await request(app).get(v1('/invoices')).set(...bearer);
      expect([creator, res.status, res.body.error.code]).toEqual([creator, 403, 'management_only']);
    }
    expect(p.invoice.findMany).not.toHaveBeenCalled();
  });

  it('only Management may open the key screen', async () => {
    const res = await request(app).get('/api/api-keys').set(...session('head'));
    expect(res.status).toBe(403);
    expect(res.body.detail).toMatch(/API is for Management only/);
  });

  it('each new power needs its own box', async () => {
    useKey({ scopes: ['tasks:write', 'leads:write', 'money:read', 'assets:write'] });
    for (const [method, path, box] of [
      ['delete', '/tasks/t-1', 'tasks:delete'],
      ['delete', '/leads/l-1', 'leads:delete'],
      ['post', '/invoices', 'invoices:write'],
      ['post', '/proformas', 'proformas:write'],
      ['get', '/usage', 'usage:read'],
      ['get', '/founder', 'founder:read'],
      ['get', '/subscriptions', 'subscriptions:read'],
      ['post', '/subscriptions/invoices', 'subscriptions:write'],
      ['post', '/assets', 'assets:manage'],
    ] as const) {
      resetRateLimits();
      const res = await (request(app) as any)[method](v1(path)).set(...bearer).send({});
      expect([path, res.status, res.body.error?.details?.required]).toEqual([path, 403, [box]]);
    }
    expect(watched).not.toHaveBeenCalled();
  });
});

// ── Deletes ──────────────────────────────────────────────────────────────────

describe('deletes go to Trash, through the app’s own route', () => {
  it('a task', async () => {
    useKey({ scopes: ['tasks:delete'] });
    p.task.findFirst.mockResolvedValue({ id: 't-1', title: 'Old draft', status: 'TODO', completedAt: null, createdById: 'usr-admin', assignees: [] });
    p.task.update.mockResolvedValue({ id: 't-1' });
    const res = await request(app).delete(v1('/tasks/t-1')).set(...bearer).expect(200);
    expect(res.body.data).toEqual({ id: 't-1', deleted: true, inTrash: true });
    expect(p.task.update.mock.calls[0][0]).toMatchObject({ where: { id: 't-1' }, data: { deletedAt: expect.any(Date) } });
    expect(p.task.delete).not.toHaveBeenCalled();
  });

  it('a finished task is refused in the app’s words', async () => {
    useKey({ scopes: ['tasks:delete'] });
    p.task.findFirst.mockResolvedValue({ id: 't-1', title: 'Shipped', status: 'DONE', completedAt: new Date(), createdById: 'usr-admin', assignees: [] });
    const res = await request(app).delete(v1('/tasks/t-1')).set(...bearer);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/has been finished/);
    expect(p.task.update).not.toHaveBeenCalled();
  });

  it('an outreach lead; a promoted one is refused', async () => {
    useKey({ scopes: ['leads:delete'] });
    p.outreachEntry.findFirst.mockResolvedValue({ id: 'l-1', name: 'Radar Clinic', status: 'NOT_CONTACTED', deletedAt: null, promotedCompanyId: null });
    p.outreachEntry.update.mockResolvedValue({ id: 'l-1' });
    const res = await request(app).delete(v1('/leads/l-1')).set(...bearer).expect(200);
    expect(res.body.data).toEqual({ id: 'l-1', deleted: true, inTrash: true });
    expect(p.outreachEntry.update.mock.calls[0][0].data).toEqual({ deletedAt: expect.any(Date) });

    p.outreachEntry.findFirst.mockResolvedValue({ id: 'l-2', name: 'Carlton', status: 'CONVERTED', deletedAt: null, promotedCompanyId: 'co-1' });
    const promoted = await request(app).delete(v1('/leads/l-2')).set(...bearer);
    expect(promoted.status).toBe(400);
    expect(promoted.body.error.message).toMatch(/promoted to a company/);
  });

  it('an id that cannot be one is not found, before any route runs', async () => {
    useKey({ scopes: ['tasks:delete'] });
    const res = await request(app).delete(v1('/tasks/a%20b')).set(...bearer);
    expect(res.status).toBe(404);
    expect(watched).not.toHaveBeenCalled();
  });
});

// ── Money ────────────────────────────────────────────────────────────────────

describe('proformas, invoices and payments through Money’s own routes', () => {
  beforeEach(() => p.invoice.findMany.mockResolvedValue([INVOICE_ROW]));

  it('an invoice is recorded by the New invoice route and read back', async () => {
    useKey({ scopes: ['invoices:write'] });
    answer(invoicesRouter, () => ({ success: true, data: { id: 'inv-9' } }));
    const body = { companyId: 'co-1', amount: 59000, gstAmount: 9000, raisedAt: '2026-12-01' };
    const res = await request(app).post(v1('/invoices')).set(...bearer).send(body).expect(201);
    expect(callsTo(invoicesRouter)).toEqual([{ method: 'POST', url: '/', body }]);
    expect(res.body.data).toMatchObject({ id: 'inv-9', number: 'INV/26-27/0150', amount: 59000 });
  });

  it('a payment goes to the invoice’s payments; a correction to that payment', async () => {
    useKey({ scopes: ['invoices:write'] });
    answer(invoicesRouter, () => ({ success: true }));
    await request(app).post(v1('/invoices/inv-9/payments')).set(...bearer).send({ amount: 59000, mode: 'UPI', reference: 'UTR1' }).expect(201);
    await request(app).patch(v1('/invoices/inv-9/payments/pay-1')).set(...bearer).send({ reference: 'UTR2' }).expect(200);
    expect(callsTo(invoicesRouter)).toEqual([
      { method: 'POST', url: '/inv-9/payments', body: { amount: 59000, mode: 'UPI', reference: 'UTR1' } },
      { method: 'PATCH', url: '/inv-9/payments/pay-1', body: { reference: 'UTR2' } },
    ]);
  });

  it('the app’s refusal comes back in its own words', async () => {
    useKey({ scopes: ['invoices:write'] });
    p.invoice.findFirst.mockResolvedValue(null);
    p.company.findFirst.mockResolvedValue(null);
    const res = await request(app).post(v1('/invoices')).set(...bearer).send({ companyId: 'co-missing', amount: 1000 });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(res.body.error.message).toBeTruthy();
    expect(p.invoice.create).not.toHaveBeenCalled();
  });

  it('a proforma is raised by the Raise proforma route and read back', async () => {
    useKey({ scopes: ['proformas:write'] });
    answer(proformasRouter, () => ({ success: true, proforma: { id: 'pf-3' } }));
    p.proforma.findMany.mockResolvedValue([
      {
        id: 'pf-3',
        number: 'PF/26-27/0031',
        status: 'SENT',
        sourceType: 'PROPOSAL',
        raisedAt: new Date('2026-12-05'),
        validTill: new Date('2026-12-20'),
        invoiceId: null,
        amount: 50000,
        createdAt: new Date('2026-12-05'),
        updatedAt: new Date('2026-12-05'),
        company: { id: 'co-1', name: 'Carlton' },
      },
    ]);
    const res = await request(app)
      .post(v1('/proformas'))
      .set(...bearer)
      .send({ companyId: 'co-1', sourceType: 'PROPOSAL', sourceId: 'deal-1', amount: 50000, billingName: 'Carlton Pvt Ltd' })
      .expect(201);
    expect(callsTo(proformasRouter)[0]).toMatchObject({ method: 'POST', url: '/', body: { companyId: 'co-1', sourceId: 'deal-1', amount: 50000 } });
    expect(res.body.data).toMatchObject({ id: 'pf-3', number: 'PF/26-27/0031', amount: 50000 });
  });

  it('nothing cancels, deletes a payment or changes a proforma’s status', () => {
    const mcp = TOOLS.map((t) => t.name).join(' ');
    expect(mcp).not.toMatch(/cancel|delete_payment|delete_proforma|delete_invoice|empty_trash|retire|dispose/);
  });
});

// ── Management reads ─────────────────────────────────────────────────────────

describe('usage and the Founder page', () => {
  it('usage reads the People view, never Screens (which closes the monthly bell)', async () => {
    useKey({ scopes: ['usage:read'] });
    answer(usageRouter, () => ({ success: true, days: 30, people: [] }));
    const res = await request(app).get(v1('/usage?days=30')).set(...bearer).expect(200);
    expect(callsTo(usageRouter)).toEqual([{ method: 'GET', url: '/summary', query: { days: '30' } }]);
    expect(res.body.data).toEqual({ days: 30, people: [] });
  });

  it('the Founder page needs the person’s own switch, as in the app', async () => {
    useKey({ scopes: ['founder:read'] });
    const off = await request(app).get(v1('/founder')).set(...bearer);
    expect(off.status).toBe(403);
    expect(off.body.error.message).toMatch(/has not been turned on for you/);

    useKey({ scopes: ['founder:read'], permissions: ['founder.view'] });
    answer(founderRouter, () => ({ success: true, months: [], refreshed: false }));
    const on = await request(app).get(v1('/founder')).set(...bearer).expect(200);
    expect(on.body.data).toEqual({ months: [], refreshed: false });
  });
});

// ── Subscriptions ────────────────────────────────────────────────────────────

describe('subscriptions', () => {
  const FILE = { name: 'adobe-2026-11.pdf', contentType: 'application/pdf', base64: Buffer.from('%PDF-1.4 test').toString('base64') };
  const fields = { platformName: 'Adobe', invoiceNumber: 'ADB-1101', invoiceDate: '2026-11-03', currency: 'usd', total: 54.99 };

  it('an invoice is stored with its file, then saved by the app’s route with the file’s id', async () => {
    useKey({ scopes: ['subscriptions:write'] });
    answer(subscriptionsRouter, () => ({ success: true, invoice: { id: 'si-1' } }));
    const res = await request(app).post(v1('/subscriptions/invoices')).set(...bearer).send({ ...fields, file: FILE }).expect(201);
    expect(vi.mocked(storeFile).mock.calls[0][0]).toMatchObject({
      organizationId: ORG,
      userId: 'usr-admin',
      kind: 'SUBSCRIPTION_INVOICE',
      mime: 'application/pdf',
      originalName: 'adobe-2026-11.pdf',
    });
    const [call] = callsTo(subscriptionsRouter);
    expect(call).toMatchObject({ method: 'POST', url: '/invoices', body: { platformName: 'Adobe', currency: 'USD', fileId: 'file-1' } });
    expect(JSON.stringify(call.body)).not.toContain(FILE.base64);
    expect(res.body.data).toEqual({ invoice: { id: 'si-1' } });
  });

  it('a file the store refuses comes back as file_refused; no invoice is saved', async () => {
    useKey({ scopes: ['subscriptions:write'] });
    vi.mocked(storeFile).mockRejectedValueOnce(new UploadRefused(413, 'That file is too large.'));
    const res = await request(app).post(v1('/subscriptions/invoices')).set(...bearer).send({ ...fields, file: FILE });
    expect([res.status, res.body.error.code, res.body.error.message]).toEqual([413, 'file_refused', 'That file is too large.']);
    expect(callsTo(subscriptionsRouter)).toEqual([]);
  });

  it('says which platform it is: an id or a name', async () => {
    useKey({ scopes: ['subscriptions:write'] });
    const { platformName: _n, ...noPlatform } = fields;
    const res = await request(app).post(v1('/subscriptions/invoices')).set(...bearer).send({ ...noPlatform, file: FILE });
    expect([res.status, res.body.error.code]).toEqual([400, 'invalid_request']);
    expect(storeFile).not.toHaveBeenCalled();
  });

  it('a platform’s edit goes to the platform; an invoice’s to the invoice', async () => {
    useKey({ scopes: ['subscriptions:write'] });
    answer(subscriptionsRouter, () => ({ success: true }));
    await request(app).patch(v1('/subscriptions/plat-1')).set(...bearer).send({ status: 'CANCELLED' }).expect(200);
    await request(app).patch(v1('/subscriptions/invoices/si-1')).set(...bearer).send({ total: 60 }).expect(200);
    expect(callsTo(subscriptionsRouter).map((c) => [c.method, c.url])).toEqual([
      ['PATCH', '/plat-1'],
      ['GET', '/plat-1'],
      ['PATCH', '/invoices/si-1'],
    ]);
  });
});

// ── Assets ───────────────────────────────────────────────────────────────────

describe('putting kit on the register', () => {
  it('goes through Enter kit, hands it to somebody, and passes a duplicate-serial warning on', async () => {
    useKey({ scopes: ['assets:manage'] });
    answer(assetsRouter, (call) =>
      call.method === 'POST'
        ? { success: true, data: { id: 'ast-9' }, warnings: ['Another item already has serial SN-1.'] }
        : {
            success: true,
            access: { canSeeFigures: true },
            data: {
              id: 'ast-9',
              tag: 'EL/CAM/009',
              name: 'Sony A7 IV',
              category: 'CAMERA_BODY',
              status: 'ASSIGNED',
              condition: 'GOOD',
              purchasePrice: 0,
              currentHolder: { id: 'usr-head', name: 'Dilshad', active: true },
              reservations: [],
            },
          },
    );
    const res = await request(app)
      .post(v1('/assets'))
      .set(...bearer)
      .send({ name: 'Sony A7 IV', category: 'CAMERA_BODY', serialNumber: 'SN-1', heldById: 'usr-head' })
      .expect(201);
    const [create] = callsTo(assetsRouter);
    expect(create).toMatchObject({ method: 'POST', url: '/', body: { name: 'Sony A7 IV', category: 'CAMERA_BODY', heldById: 'usr-head' } });
    expect(res.body.warnings).toEqual(['Another item already has serial SN-1.']);
    expect(res.body.data).toMatchObject({ id: 'ast-9', tag: 'EL/CAM/009' });
  });

  it('assets:write alone (check in and out) cannot add kit', async () => {
    useKey({ scopes: ['assets:write', 'assets:read'] });
    const res = await request(app).post(v1('/assets')).set(...bearer).send({ name: 'Tripod', category: 'TRIPOD' });
    expect([res.status, res.body.error.details.required]).toEqual([403, ['assets:manage']]);
  });
});

// ── MCP ──────────────────────────────────────────────────────────────────────

describe('the MCP server', () => {
  it('offers the new tools only with their boxes, and says it is 1.2.0', async () => {
    expect(toolsFor(['tasks:read']).map((t) => t.name)).not.toContain('delete_task');
    expect(toolsFor(['tasks:delete']).map((t) => t.name)).toContain('delete_task');
    expect(toolsFor(['invoices:write']).map((t) => t.name)).toEqual(
      expect.arrayContaining(['create_invoice', 'update_invoice', 'record_payment', 'update_payment']),
    );

    useKey({ scopes: ['tasks:delete', 'usage:read'] });
    const init = await request(app)
      .post('/api/mcp')
      .set(...bearer)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
      .expect(200);
    expect(init.body.result.serverInfo).toMatchObject({ name: 'flowzen', version: '1.2.0' });

    const list = await request(app)
      .post('/api/mcp')
      .set(...bearer)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      .expect(200);
    const del = list.body.result.tools.find((t: any) => t.name === 'delete_task');
    expect(del.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(list.body.result.tools.find((t: any) => t.name === 'get_usage').annotations.readOnlyHint).toBe(true);
  });
});
