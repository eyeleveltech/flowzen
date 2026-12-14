import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import { RolePreset } from '@prisma/client';
import { app } from '../index.js';
import { prisma } from '../lib/prisma.js';
import { signJwt } from '../utils/jwt.js';

/**
 * What a proforma may be raised against, and what may be done to one by hand.
 *
 *  · A lost or lapsed deal is not asking for money.
 *  · A PROJECT proforma named any id at all — another organisation's project
 *    included — and a milestone from a different project than the one named.
 *  · The status route set any status on anything: an unpaid proforma could be
 *    marked Paid, a cancelled one brought back, an invoiced one cancelled.
 */
const p = prisma as any;
const ACCOUNTS = {
  id: 'usr-acc',
  organizationId: 'org-1',
  name: 'Accounts',
  email: 'acc@x',
  preset: RolePreset.ACCOUNTS,
  permissions: ['money.figures'],
  active: true,
  sessionsValidFrom: null,
};
const auth = ['Authorization', `Bearer ${signJwt({ userId: ACCOUNTS.id, organizationId: 'org-1', email: ACCOUNTS.email, preset: ACCOUNTS.preset, permissions: ACCOUNTS.permissions } as never)}`] as const;

beforeEach(() => {
  p.user.findUnique.mockResolvedValue(ACCOUNTS);
  p.activity.create.mockResolvedValue({});
});

const raise = (body: Record<string, unknown>) =>
  request(app)
    .post('/api/proformas')
    .set(...auth)
    .send({ companyId: 'co-1', billingName: 'Client Pvt Ltd', amount: 50000, ...body });

describe('raising one', () => {
  it.each([
    ['LOST', /marked lost/],
    ['EXPIRED', /marked expired/],
  ])('refuses a deal marked %s', async (outcome, message) => {
    p.proposal.findFirst.mockResolvedValue({ id: 'prop-1', outcome, nextStep: null, nextStepDate: null });
    const res = await raise({ sourceType: 'PROPOSAL', sourceId: 'prop-1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(p.proforma.create).not.toHaveBeenCalled();
  });

  it('looks for the deal on this client only', async () => {
    p.proposal.findFirst.mockResolvedValue(null);
    const res = await raise({ sourceType: 'PROPOSAL', sourceId: 'prop-other-client' });
    expect(res.status).toBe(404);
    expect(p.proposal.findFirst.mock.calls[0][0].where).toMatchObject({ companyId: 'co-1', organizationId: 'org-1' });
  });

  it('refuses a project that is not this client’s, in this organisation', async () => {
    p.project.findFirst.mockResolvedValue(null);
    const res = await raise({ sourceType: 'PROJECT', sourceId: 'proj-elsewhere' });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('Project not found for this company');
    expect(p.project.findFirst.mock.calls[0][0].where).toEqual({ id: 'proj-elsewhere', organizationId: 'org-1', companyId: 'co-1' });
  });

  it('refuses sample work', async () => {
    p.project.findFirst.mockResolvedValue({ id: 'proj-1', name: 'Pilot reel', isSample: true });
    const res = await raise({ sourceType: 'PROJECT', sourceId: 'proj-1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/sample work/);
  });

  it('refuses a milestone from a different project than the one named', async () => {
    p.milestone.findFirst.mockResolvedValue({ id: 'ms-1', projectId: 'proj-2', status: 'PENDING', project: { isSample: false, name: 'Other' } });
    p.invoice.count.mockResolvedValue(0);
    p.project.findFirst.mockResolvedValue({ id: 'proj-1', name: 'Website', isSample: false });
    const res = await raise({ sourceType: 'PROJECT', sourceId: 'proj-1', milestoneId: 'ms-1' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('That milestone is on a different project.');
  });
});

describe('changing its status by hand', () => {
  const proforma = (over: Record<string, unknown> = {}) => ({
    id: 'pf-1',
    organizationId: 'org-1',
    number: 'PI/26-27/0042',
    status: 'UNPAID',
    invoiceId: null,
    milestoneId: null,
    ...over,
  });
  const setStatus = (status: string) => request(app).patch('/api/proformas/pf-1/status').set(...auth).send({ status });

  it.each(['PAID', 'UNPAID', 'EXPIRED'])('refuses to set %s — it follows the record', async (status) => {
    p.proforma.findFirst.mockResolvedValue(proforma({ status: status === 'UNPAID' ? 'EXPIRED' : 'UNPAID' }));
    const res = await setStatus(status);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/only cancelled by hand/);
    expect(p.proforma.update).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: 'CANCELLED' }, /already cancelled/],
    [{ status: 'PAID' }, /is paid/],
    [{ invoiceId: 'inv-1' }, /Cancel the invoice first/],
  ])('refuses to cancel %o', async (over, message) => {
    p.proforma.findFirst.mockResolvedValue(proforma(over));
    const res = await setStatus('CANCELLED');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(p.proforma.update).not.toHaveBeenCalled();
  });

  it.each(['UNPAID', 'EXPIRED'])('cancels one that is %s with no invoice', async (status) => {
    p.proforma.findFirst.mockResolvedValue(proforma({ status }));
    p.proforma.update.mockResolvedValue(proforma({ status: 'CANCELLED' }));
    const res = await setStatus('CANCELLED');
    expect(res.status).toBe(200);
    expect(p.proforma.update.mock.calls[0][0].data).toEqual({ status: 'CANCELLED' });
  });
});
